/**
 * Push verification of an untrusted directory against Vocareum's copy (spec
 * "Verification", rules 1–3 and "Known false refusals"). Runs the real zip
 * pipeline against the shared fake Vocareum tree; `downloadContent` is wrapped
 * (never replaced, except in the two rule-only tests) so its arguments can be
 * asserted.
 */
import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as content from '../../src/api/content';
import { newZipPartState, type ZipPartState } from '../../src/api/zip-directory';
import { readRemoteDirectory, verifyDirectory, type VerifyOutcome } from '../../src/core/layout-verification';
import { publishExcludePatterns } from '../../src/core/local-scan';
import { ELITE_LAYOUT_DIRECTORIES, type PartLayout } from '../../src/core/part-layout';
import type { ServiceEvent } from '../../src/core/services/event-sink';
import { CONTAINER_DIRECTORIES, type DirectoryType } from '../../src/types/config';
import { hashFileMap } from '../../src/utils/files';
import { ASSIGNMENT, COURSE, FakeVocareumTree, PART, install } from '../helpers/fake-vocareum-tree';
import { buildZip } from '../helpers/zip-fixture';

vi.mock('../../src/api/content', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api/content')>();
  return { ...actual, downloadContent: vi.fn(actual.downloadContent) };
});

const ELITE_PART: PartLayout = { source: 'part', architecture: 'elite', defaultDirectories: ELITE_LAYOUT_DIRECTORIES };
const CONTAINER_CONFIG: PartLayout = { source: 'config', architecture: 'container', defaultDirectories: CONTAINER_DIRECTORIES };
const EMPTY = hashFileMap({});
const DEFAULT_EXCLUDES = publishExcludePatterns({});

interface VerifyOptions {
  layout?: PartLayout;
  zipState?: ZipPartState;
  pushExcludePatterns?: string[];
  timeoutMs?: number;
  /** Runs after `install`, before the call. */
  setup?: () => void;
}

interface Verified {
  outcome: VerifyOutcome;
  events: readonly ServiceEvent[];
}

/** Run a promise to completion while fake time advances; real I/O (inflate) gets turns too. */
async function drive<T>(p: Promise<T>): Promise<T> {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 400_000 && !done; i++) {
    await vi.advanceTimersByTimeAsync(25);
    if (!done) { await new Promise((r) => setImmediate(r)); }
  }
  return p;
}

async function verify(tree: FakeVocareumTree, dir: string, storedHash: string, o: VerifyOptions = {}): Promise<Verified> {
  const inst = install(tree);
  // verifyDirectory injects no S3 transport: downloadContent creates a bare
  // axios instance, which here is the fake tree's S3.
  vi.spyOn(axios, 'create').mockReturnValue(inst.http);
  o.setup?.();
  const outcome = await drive(verifyDirectory({
    client: inst.client,
    courseId: COURSE,
    assignmentId: ASSIGNMENT,
    partId: PART,
    dir: dir as DirectoryType,
    layout: o.layout ?? (tree.opts.architecture === 'elite' ? ELITE_PART : CONTAINER_CONFIG),
    storedHash,
    zipState: o.zipState ?? newZipPartState(),
    pushExcludePatterns: o.pushExcludePatterns ?? DEFAULT_EXCLUDES,
    timeoutMs: o.timeoutMs ?? 600_000,
    events: inst.client.events,
  }));
  return { outcome, events: inst.events.drain() };
}

/** A `?filename=` answer that points the walk's download at `name`. */
function servedAsFile(name: string): unknown {
  return { status: 'success', files: [{ filename: name, download_url: `https://files.example/${name}` }] };
}

/** Make the walk's signed download return zero bytes for `name`. */
function zeroBytesFor(name: string, tree: FakeVocareumTree): void {
  vi.mocked(axios.get).mockImplementation((async (url: string, config?: { maxContentLength?: number }) => {
    if (url === `https://files.example/${name}`) { return { data: Buffer.alloc(0) }; }
    return tree.download(url, config);
  }) as never);
}

const downloadSpy = vi.mocked(content.downloadContent);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  downloadSpy.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('verifyDirectory: the read', () => {
  it('emits the info line first and reads through the zip with exactly the documented options', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' }).file('/resource/scripts/run.sh', 'echo');
    const state = newZipPartState();
    const r = await verify(tree, 'scripts', hashFileMap({ 'run.sh': 'echo' }), { zipState: state, timeoutMs: 120_000 });

    expect(r.outcome).toMatchObject({ verified: true });
    expect(r.events[0]).toEqual({ level: 'info', message: "Checking Vocareum's copy of scripts before replacing it..." });
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    const args = downloadSpy.mock.calls[0];
    expect(args.slice(1, 7)).toEqual([COURSE, ASSIGNMENT, PART, ['scripts'], 'elite', 'part']);
    const options = args[7]!;
    expect(options.zip).toEqual({ enabled: true, timeoutMs: 120_000 });
    expect(options.zipState).toBe(state);
    expect(options.zipOnly?.notUsed).toBeInstanceOf(Map);
    expect(options.failures).toEqual([]);
    expect(options.managedLinks).toEqual([]);
    expect(options.absentDirectories).toEqual([]);
    expect(options.walkFetchedDirectories).toBeInstanceOf(Set);
    expect(options.hidden).toBe(true);
    expect(options).not.toHaveProperty('strict');
    expect(tree.requests('start')).toHaveLength(1);
    expect(tree.requests('fetch')).toEqual([]);
  });

  it('S53: downloadContent is called without excludePatterns even when push patterns are set', async () => {
    const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a');
    const r = await verify(tree, 'startercode', hashFileMap({ 'a.txt': 'a' }), {
      pushExcludePatterns: publishExcludePatterns({ publish_options: { exclude_patterns: ['*.pyc', 'venv'] } } as never),
    });
    expect(r.outcome).toMatchObject({ verified: true });
    const options = downloadSpy.mock.calls[0][7]!;
    expect(options).not.toHaveProperty('excludePatterns');
    expect(tree.requests('start')).toHaveLength(1);
  });

  it('S38: VOCAREUM_PULL_ZIP=0 in env → verification still starts a zip job', async () => {
    vi.stubEnv('VOCAREUM_PULL_ZIP', '0');
    try {
      const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a');
      const r = await verify(tree, 'startercode', hashFileMap({ 'a.txt': 'a' }));
      expect(r.outcome).toMatchObject({ verified: true });
      expect(tree.requests('start').map((e) => e.path)).toEqual(['/voc/startercode']);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('verifyDirectory: rule 2 (every entry a regular file) and rule 3 (hash)', () => {
  it('S25: lib/publicdata on the remote is ignored → verified', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/lib/x.py', 'x')
      .link('/resource/lib/publicdata');
    const r = await verify(tree, 'lib', hashFileMap({ 'x.py': 'x' }));
    expect(r.outcome).toMatchObject({ verified: true });
  });

  it('S25: asnlib/publicdata on the remote is ignored → verified', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/asnlib/a.txt', 'a')
      .link('/resource/asnlib/publicdata');
    const r = await verify(tree, 'asnlib', hashFileMap({ 'a.txt': 'a' }));
    expect(r.outcome).toMatchObject({ verified: true });
  });

  it('S25: another omitted file (an unreadable link) → not verified (zip, its failure reason)', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/lib/x.py', 'x')
      .link('/resource/lib/other');
    const r = await verify(tree, 'lib', hashFileMap({ 'x.py': 'x' }));
    expect(r.outcome).toEqual({
      verified: false, check: 'zip', reason: 'not downloadable as a file and not listable as a directory',
    });
  });

  it('S25: a remote file matching exclude_patterns, the rest hashing equal → mismatch', async () => {
    const tree = new FakeVocareumTree()
      .file('/voc/startercode/a.py', 'a')
      .file('/voc/startercode/b.pyc', 'compiled');
    const r = await verify(tree, 'startercode', hashFileMap({ 'a.py': 'a' }), {
      pushExcludePatterns: publishExcludePatterns({ publish_options: { exclude_patterns: ['*.pyc'] } } as never),
    });
    expect(r.outcome).toEqual({ verified: false, check: 'mismatch', reason: 'b.pyc matches the push exclude patterns' });
  });

  it('S25: a remote file under an excluded directory (ancestor match) → mismatch', async () => {
    const tree = new FakeVocareumTree()
      .file('/voc/startercode/a.py', 'a')
      .file('/voc/startercode/venv/lib/x.py', 'x');
    const r = await verify(tree, 'startercode', hashFileMap({ 'a.py': 'a' }), {
      pushExcludePatterns: publishExcludePatterns({ publish_options: { exclude_patterns: ['venv'] } } as never),
    });
    expect(r.outcome).toMatchObject({ verified: false, check: 'mismatch' });
  });

  it('S25: a remote .gitkeep (from publishExcludePatterns) with the rest hashing equal → mismatch (rule only: the API hides dot names)', async () => {
    downloadSpy.mockImplementationOnce(async () => ({
      'scripts/run.sh': Buffer.from('echo'),
      'scripts/sub/.gitkeep': Buffer.alloc(0),
    }));
    const tree = new FakeVocareumTree({ architecture: 'elite' });
    const r = await verify(tree, 'scripts', hashFileMap({ 'run.sh': 'echo' }));
    expect(r.outcome).toEqual({ verified: false, check: 'mismatch', reason: 'sub/.gitkeep matches the push exclude patterns' });
  });

  it('S25: a remote symlink stored as a link in the zip (zip_invalid) → zip', async () => {
    const tree = new FakeVocareumTree()
      .file('/voc/startercode/a.txt', 'a')
      .link('/voc/startercode/l', '/voc/startercode/a.txt');
    tree.buildZipFor = (): Buffer => buildZip([
      { name: 'a.txt', data: 'a' },
      { name: 'l', data: 'a.txt', symlink: true },
    ]);
    const r = await verify(tree, 'startercode', hashFileMap({ 'a.txt': 'a', l: 'a' }));
    expect(r.outcome).toEqual({ verified: false, check: 'zip', reason: 'zip_invalid' });
    expect(tree.requests('fetch')).toEqual([]);
  });

  it('a managed link other than lib/publicdata and asnlib/publicdata → mismatch (rule only)', async () => {
    downloadSpy.mockImplementationOnce(async (_c, _a, _b, _p, _d, _arch, _src, options) => {
      options?.managedLinks?.push('course/publicdata');
      return { 'course/x': Buffer.from('x') };
    });
    const tree = new FakeVocareumTree();
    const r = await verify(tree, 'course', hashFileMap({ x: 'x' }));
    expect(r.outcome).toEqual({ verified: false, check: 'mismatch', reason: 'course/publicdata is a link Vocareum manages' });
  });

  it('S36: stored hash of grade.sh as 0 bytes, the zip serves 1120 bytes → mismatch; no ?filename= request', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' }).file('/resource/scripts/grade.sh', Buffer.alloc(1120, 0x61));
    const r = await verify(tree, 'scripts', hashFileMap({ 'grade.sh': Buffer.alloc(0) }));
    expect(r.outcome).toEqual({ verified: false, check: 'mismatch', reason: "Vocareum's copy differs from the stored hash" });
    expect(tree.requests('start')).toHaveLength(1);
    expect(tree.requests('fetch')).toEqual([]);
    expect(tree.requests('download')).toEqual([]);
  });

  it('nested files hash as calculateDirectoryHash does (directory-relative keys) → verified', async () => {
    const tree = new FakeVocareumTree()
      .file('/voc/startercode/a.txt', 'a')
      .file('/voc/startercode/s/t/b.txt', 'b');
    const r = await verify(tree, 'startercode', hashFileMap({ 'a.txt': 'a', 's/t/b.txt': 'b' }));
    expect(r.outcome).toMatchObject({ verified: true });
  });

  it('S58: a managed-link name replaced by a regular file carried in the zip → hashed normally', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/lib/x.py', 'x')
      .file('/resource/lib/publicdata', 'now a file');
    const ok = await verify(tree, 'lib', hashFileMap({ 'x.py': 'x', publicdata: 'now a file' }));
    expect(ok.outcome).toMatchObject({ verified: true });
    expect(tree.requests('fetch')).toEqual([]);
    vi.restoreAllMocks();

    const tree2 = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/lib/x.py', 'x')
      .file('/resource/lib/publicdata', 'now a file');
    const bad = await verify(tree2, 'lib', hashFileMap({ 'x.py': 'x' }));
    expect(bad.outcome).toMatchObject({ verified: false, check: 'mismatch' });
  });
});

describe('verifyDirectory: rule 1 (a complete zip read, no bytes from ?filename=)', () => {
  it('S37: a quarantined state → zip "quarantined"; no start, no ?filename= request', async () => {
    const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a');
    const state = newZipPartState();
    state.quarantined = true;
    const r = await verify(tree, 'startercode', hashFileMap({ 'a.txt': 'a' }), { zipState: state });
    expect(r.outcome).toEqual({ verified: false, check: 'zip', reason: 'quarantined' });
    expect(tree.requests('start')).toEqual([]);
    expect(tree.requests('fetch')).toEqual([]);
  });

  it('S37: a top-level listing over budget → zip "listing_over_budget"; no ?filename= request', async () => {
    const tree = new FakeVocareumTree();
    const files: Record<string, string> = {};
    for (let i = 0; i <= content.DEFAULT_DOWNLOAD_CONTENT_LIMITS.maxFiles; i++) {
      tree.file(`/voc/startercode/f${i}.txt`, 'x');
      files[`f${i}.txt`] = 'x';
    }
    const r = await verify(tree, 'startercode', hashFileMap(files));
    expect(r.outcome).toEqual({ verified: false, check: 'zip', reason: 'listing_over_budget' });
    expect(tree.requests('start')).toEqual([]);
    expect(tree.requests('fetch')).toEqual([]);
  });

  it('S37: a job that times out → zip "deadline"; quarantined; no ?filename= request', async () => {
    const tree = new FakeVocareumTree({ jobMs: 10_000_000 }).file('/voc/startercode/a.txt', 'a');
    const state = newZipPartState();
    const r = await verify(tree, 'startercode', hashFileMap({ 'a.txt': 'a' }), { zipState: state, timeoutMs: 1_000 });
    expect(r.outcome).toEqual({ verified: false, check: 'zip', reason: 'deadline' });
    expect(state.quarantined).toBe(true);
    expect(tree.requests('fetch')).toEqual([]);
  });

  it('S37: a zip name not in the listing → zip "name_mismatch"; no ?filename= request', async () => {
    const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a').file('/voc/startercode/b.txt', 'b');
    tree.onWritten = (): void => { tree.remove('/voc/startercode/b.txt'); };
    const r = await verify(tree, 'startercode', hashFileMap({ 'a.txt': 'a' }));
    expect(r.outcome).toEqual({ verified: false, check: 'zip', reason: 'name_mismatch' });
    expect(tree.requests('fetch')).toEqual([]);
  });

  it('S49: a listing transport error → { verified: false, check: "zip" }, no throw, no start', async () => {
    const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a');
    tree.intercept = (kind) => (kind === 'list' ? new Error('socket hang up') : undefined);
    const r = await verify(tree, 'startercode', hashFileMap({ 'a.txt': 'a' }));
    expect(r.outcome).toMatchObject({ verified: false, check: 'zip' });
    expect(tree.requests('start')).toEqual([]);
    expect(tree.requests('fetch')).toEqual([]);
  });

  it('a throw out of the read (the missing directory\'s re-list fails) → zip with the sanitized message, never rethrown', async () => {
    const tree = new FakeVocareumTree();
    tree.intercept = (kind, path, n) => {
      if (kind === 'list' && path === '/voc/scripts' && n >= 2) {
        return new Error('boom at https://bucket.s3.amazonaws.com/u1.zip?X-Amz-Signature=SIGSECRET');
      }
      return undefined;
    };
    const r = await verify(tree, 'scripts', EMPTY);
    expect(r.outcome).toMatchObject({ verified: false, check: 'zip' });
    const reason = (r.outcome as { reason: string }).reason;
    expect(reason).toContain('boom');
    expect(reason).not.toContain('SIGSECRET');
  });

  it('S44: a handed-off empty subdirectory whose fetch fails and which lists empty → verified on hash match', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/asnlib/a.txt', 'a')
      .dir('/resource/asnlib/sub');
    const r = await verify(tree, 'asnlib', hashFileMap({ 'a.txt': 'a' }));
    expect(r.outcome).toMatchObject({ verified: true });
    expect(tree.requests('fetch').map((e) => e.path)).toEqual(['asnlib/sub']);
  });

  it('S44: the same subdirectory served as a zero-byte file → zip (a walk fetch)', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/asnlib/a.txt', 'a')
      .dir('/resource/asnlib/sub');
    tree.intercept = (kind, path) => (kind === 'fetch' && path === 'asnlib/sub' ? servedAsFile('asnlib/sub') : undefined);
    const r = await verify(tree, 'asnlib', hashFileMap({ 'a.txt': 'a', sub: '' }), {
      setup: () => zeroBytesFor('asnlib/sub', tree),
    });
    expect(r.outcome).toEqual({ verified: false, check: 'zip', reason: 'a file had to be downloaded one at a time' });
  });
});

describe('verifyDirectory: absent and empty directories', () => {
  it('S40: an empty listing in the layout + the empty digest under part L → verified, no zip start', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' }).dir('/resource/scripts');
    const r = await verify(tree, 'scripts', EMPTY);
    expect(r.outcome).toMatchObject({ verified: true });
    expect(tree.requests('start')).toEqual([]);
  });

  it('S40: an empty listing with a non-empty stored hash → mismatch', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' }).dir('/resource/scripts');
    const r = await verify(tree, 'scripts', hashFileMap({ 'run.sh': 'echo' }));
    expect(r.outcome).toMatchObject({ verified: false, check: 'mismatch' });
  });

  it('S40: a name outside the layout that lists empty → verified (it exists)', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' }).dir('/resource/docs');
    const r = await verify(tree, 'docs', EMPTY);
    expect(r.outcome).toMatchObject({ verified: true });
    expect(tree.requests('start')).toEqual([]);
  });

  it('S40: a name outside the layout reported absent → mismatch "absent"', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' }).dir('/resource/scripts');
    const r = await verify(tree, 'docs', EMPTY);
    expect(r.outcome).toEqual({ verified: false, check: 'mismatch', reason: 'absent' });
    expect(tree.requests('start')).toEqual([]);
  });

  it('S40: a layout directory reported absent under part L counts as empty → verified on the empty digest only', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' });
    expect((await verify(tree, 'scripts', EMPTY)).outcome).toMatchObject({ verified: true });
    vi.restoreAllMocks();
    const tree2 = new FakeVocareumTree({ architecture: 'elite' });
    expect((await verify(tree2, 'scripts', hashFileMap({ 'run.sh': 'echo' }))).outcome)
      .toMatchObject({ verified: false, check: 'mismatch' });
  });

  it('S40: a layout directory reported absent under a config layout does not count as empty → mismatch "absent"', async () => {
    const tree = new FakeVocareumTree();
    const r = await verify(tree, 'scripts', EMPTY, { layout: CONTAINER_CONFIG });
    expect(r.outcome).toEqual({ verified: false, check: 'mismatch', reason: 'absent' });
  });
});

describe('verifyDirectory: one ZipPartState per part', () => {
  it('S39: the first call rejects after its job starts → the second returns zip "quarantined" with no start request', async () => {
    const state = newZipPartState();
    const tree = new FakeVocareumTree()
      .file('/voc/startercode/a.txt', 'a').file('/voc/startercode/b.txt', 'b')
      .file('/voc/data/x.csv', '1');
    tree.onWritten = (job): void => { if (job.dir === '/voc/startercode') { tree.remove('/voc/startercode/b.txt'); } };
    const first = await verify(tree, 'startercode', hashFileMap({ 'a.txt': 'a' }), { zipState: state });
    expect(first.outcome).toEqual({ verified: false, check: 'zip', reason: 'name_mismatch' });
    vi.restoreAllMocks();

    const second = await verify(tree, 'data', hashFileMap({ 'x.csv': '1' }), { zipState: state });
    expect(second.outcome).toEqual({ verified: false, check: 'zip', reason: 'quarantined' });
    expect(tree.requests('start').map((e) => e.path)).toEqual(['/voc/startercode']);
    expect(tree.requests('fetch')).toEqual([]);
  });

  it('S45: two directories with byte-identical archives (same ETag) → the second is object_stale → zip', async () => {
    const state = newZipPartState();
    const tree = new FakeVocareumTree()
      .file('/voc/startercode/a.txt', 'a')
      .file('/voc/data/a.txt', 'a');
    const first = await verify(tree, 'startercode', hashFileMap({ 'a.txt': 'a' }), { zipState: state });
    expect(first.outcome).toMatchObject({ verified: true });
    vi.restoreAllMocks();

    const second = await verify(tree, 'data', hashFileMap({ 'a.txt': 'a' }), { zipState: state });
    expect(second.outcome).toEqual({ verified: false, check: 'zip', reason: 'object_stale' });
    expect(state.quarantined).toBe(true);
    expect(tree.requests('fetch')).toEqual([]);
  });
});

describe('verifyDirectory: dot-named files (V1, W1, W4)', () => {
  /** A read that returns the dot entries only when asked for them, as the API does. */
  function hiddenAware(visible: Record<string, string>, dots: Record<string, string>): void {
    downloadSpy.mockImplementationOnce(async (_c, _a, _b, _p, _d, _arch, _src, options) => {
      const out: Record<string, Buffer> = {};
      for (const [k, v] of Object.entries({ ...visible, ...(options?.hidden === true ? dots : {}) })) { out[k] = Buffer.from(v); }
      return out;
    });
  }

  it('H13: untrusted dir, remote .top, stored hash without it → mismatch', async () => {
    hiddenAware({ 'scripts/run.sh': 'echo' }, { 'scripts/.top': 'x' });
    const r = await verify(new FakeVocareumTree({ architecture: 'elite' }), 'scripts', hashFileMap({ 'run.sh': 'echo' }));
    expect(r.outcome).toMatchObject({ verified: false, check: 'mismatch' });
  });

  it('H14: local .env in Git, stored hash including it, remote .env identical → verified, remotePaths has .env', async () => {
    hiddenAware({ 'scripts/run.sh': 'echo' }, { 'scripts/.env': 'K=1' });
    const r = await verify(new FakeVocareumTree({ architecture: 'elite' }), 'scripts', hashFileMap({ 'run.sh': 'echo', '.env': 'K=1' }));
    expect(r.outcome.verified).toBe(true);
    expect((r.outcome as { remotePaths: string[] }).remotePaths.sort()).toEqual(['.env', 'run.sh']);
  });

  it('H14b: a hidden read flows end to end: zip start carries includeHidden and a dot entry survives', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/scripts/run.sh', 'echo')
      .file('/resource/scripts/.env', 'K=1');
    const r = await verify(tree, 'scripts', hashFileMap({ 'run.sh': 'echo', '.env': 'K=1' }));
    expect(tree.startParams).toHaveLength(1);
    expect(tree.startParams[0].includeHidden).toBe(true);
    expect(r.outcome).toEqual({ verified: true, remotePaths: expect.arrayContaining(['.env', 'run.sh']) });
  });

  it('H21: a .git path deeper than the download limit is cut and refused, not dropped', async () => {
    const deep = Array.from({ length: content.MAX_DOWNLOAD_DEPTH + 2 }, (_, i) => `d${i}`).join('/');
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/scripts/run.sh', 'echo')
      .file(`/resource/scripts/.git/${deep}/obj`, 'o');
    const r = await verify(tree, 'scripts', hashFileMap({ 'run.sh': 'echo' }));
    expect(r.outcome).toMatchObject({ verified: false, check: 'zip' });
  });

  it('readRemoteDirectory never throws: a listing throw is { ok: false, check: "zip" }', async () => {
    const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a');
    tree.intercept = (kind) => (kind === 'list' ? new Error('socket hang up') : undefined);
    const inst = install(tree);
    vi.spyOn(axios, 'create').mockReturnValue(inst.http);
    const read = await drive(readRemoteDirectory({
      client: inst.client, courseId: COURSE, assignmentId: ASSIGNMENT, partId: PART,
      dir: 'startercode', layout: CONTAINER_CONFIG, zipState: newZipPartState(), timeoutMs: 600_000,
      events: inst.client.events,
    }));
    expect(read).toMatchObject({ ok: false, check: 'zip' });
  });
});
