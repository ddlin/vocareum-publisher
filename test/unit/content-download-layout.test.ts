/**
 * `downloadContent` outputs for the per-part layout and push verification
 * (spec "Managed links", "Verification", "Diagnostics and messages"): absent
 * directories, directories whose bytes came from `?filename=`, zip-only reads,
 * a caller's zip state, `asnlib/publicdata`, and the layout-aware messages.
 * Run against the shared fake Vocareum tree (real client, real zip path).
 */
import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  downloadContent,
  invalidTargetMessage,
  type DownloadContentLimits,
  type DownloadFailure,
} from '../../src/api/content';
import { APIError } from '../../src/api/client';
import { newZipPartState, type ZipPartState } from '../../src/api/zip-directory';
import type { LayoutSource } from '../../src/core/provenance';
import type { ServiceEvent } from '../../src/core/services/event-sink';
import type { DirectoryType } from '../../src/types/config';
import type { FileMap } from '../../src/types/api';
import {
  ASSIGNMENT,
  COURSE,
  FakeVocareumTree,
  PART,
  install,
  type Installed,
} from '../helpers/fake-vocareum-tree';

interface ReadOptions {
  zip?: boolean;
  zipOnly?: boolean;
  zipState?: ZipPartState;
  timeoutMs?: number;
  limits?: Partial<DownloadContentLimits>;
  layoutSource?: LayoutSource;
  /** Runs after `install`, before the read: re-spy the walk's download, etc. */
  setup?: (inst: Installed) => void;
}

interface ReadOutcome extends Installed {
  files?: FileMap;
  error?: unknown;
  failures: DownloadFailure[];
  managedLinks: string[];
  absentDirectories: DirectoryType[];
  walkFetched: Set<DirectoryType>;
  notUsed: Map<DirectoryType, string>;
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

async function read(tree: FakeVocareumTree, dirs: string[], o: ReadOptions = {}): Promise<ReadOutcome> {
  const inst = install(tree);
  o.setup?.(inst);
  const failures: DownloadFailure[] = [];
  const managedLinks: string[] = [];
  const absentDirectories: DirectoryType[] = [];
  const walkFetched = new Set<DirectoryType>();
  const notUsed = new Map<DirectoryType, string>();
  const zip = o.zip === false
    ? undefined
    : { enabled: true, timeoutMs: o.timeoutMs ?? 600_000, now: () => performance.now(), http: inst.http };
  const p = downloadContent(
    inst.client, COURSE, ASSIGNMENT, PART, dirs as DirectoryType[], tree.opts.architecture, o.layoutSource,
    {
      limits: o.limits, failures, managedLinks, zip,
      zipState: o.zipState,
      zipOnly: o.zipOnly === true ? { notUsed } : undefined,
      absentDirectories,
      walkFetchedDirectories: walkFetched,
    },
  );
  let files: FileMap | undefined;
  let error: unknown;
  try { files = await drive(p); } catch (e) { error = e; }
  return {
    ...inst, files, error, failures, managedLinks, absentDirectories, walkFetched, notUsed,
    events: inst.events.drain(),
  };
}

/** A `?filename=` answer that points the walk's download at `name`. */
function servedAsFile(name: string): unknown {
  return { status: 'success', files: [{ filename: name, download_url: `https://files.example/${name}` }] };
}

/** Make the walk's signed download return zero bytes for `name`, as Vocareum does for some placeholders. */
function zeroBytesFor(name: string, tree: FakeVocareumTree): void {
  vi.mocked(axios.get).mockImplementation((async (url: string, config?: { maxContentLength?: number }) => {
    if (url === `https://files.example/${name}`) { return { data: Buffer.alloc(0) }; }
    return tree.download(url, config);
  }) as never);
}

function zipNotUsed(events: readonly ServiceEvent[]): unknown[] {
  return events.filter((e) => e.code === 'zip_not_used').map((e) => e.data);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('asnlib/publicdata is a managed link', () => {
  it('S41: asnlib/publicdata (fetch NotAFile, listing absent) → managedLinks, no failure; asnlib/publicdata2 and a nested publicdata → ordinary entries', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/asnlib/a.txt', 'a')
      .link('/resource/asnlib/publicdata')
      .link('/resource/asnlib/publicdata2')
      .link('/resource/asnlib/sub/publicdata');
    const r = await read(tree, ['asnlib'], { zip: false });

    expect(r.error).toBeUndefined();
    expect(r.managedLinks).toEqual(['asnlib/publicdata']);
    // The same unreadable entry anywhere else is still a failure, as before.
    expect(r.failures.map((f) => f.path).sort()).toEqual(['asnlib/publicdata2', 'asnlib/sub/publicdata']);
    expect(Object.keys(r.files!)).toEqual(['asnlib/a.txt']);
  });

  it('S41: asnlib/publicdata2 that is a real file is downloaded as an ordinary file', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .link('/resource/asnlib/publicdata')
      .file('/resource/asnlib/publicdata2', 'data');
    const r = await read(tree, ['asnlib'], { zip: false });
    expect(r.managedLinks).toEqual(['asnlib/publicdata']);
    expect(r.failures).toEqual([]);
    expect(r.files).toEqual({ 'asnlib/publicdata2': Buffer.from('data') });
  });
});

describe('walkFetchedDirectories: bytes that came from ?filename=', () => {
  it('S43: Elite asnlib zip omits a listed publicdata (handed off, fetch fails, absent) plus regular files → walkFetched empty, no failure', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/asnlib/a.txt', 'a')
      .file('/resource/asnlib/sub/b.txt', 'b')
      .link('/resource/asnlib/publicdata');
    const r = await read(tree, ['asnlib'], { zipOnly: true, zipState: newZipPartState() });

    expect(r.error).toBeUndefined();
    expect(zipNotUsed(r.events)).toEqual([]);
    expect(r.notUsed.size).toBe(0);
    expect(Object.keys(r.files!).sort()).toEqual(['asnlib/a.txt', 'asnlib/sub/b.txt']);
    // The handoff asked for publicdata and got nothing back.
    expect(tree.requests('fetch').map((e) => e.path)).toEqual(['asnlib/publicdata']);
    expect(r.managedLinks).toEqual(['asnlib/publicdata']);
    expect(r.failures).toEqual([]);
    expect([...r.walkFetched]).toEqual([]);
    expect(r.absentDirectories).toEqual([]);
  });

  it('S44: an empty subdirectory handed off whose fetch fails and which lists empty → not walk-fetched', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/asnlib/a.txt', 'a')
      .dir('/resource/asnlib/sub');
    const r = await read(tree, ['asnlib'], { zipOnly: true, zipState: newZipPartState() });

    expect(r.error).toBeUndefined();
    expect(tree.requests('fetch').map((e) => e.path)).toEqual(['asnlib/sub']);
    expect(r.files).toEqual({ 'asnlib/a.txt': Buffer.from('a') });
    expect(r.failures).toEqual([]);
    expect([...r.walkFetched]).toEqual([]);
  });

  it('S44: an empty subdirectory handed off that the API serves as a zero-byte file → asnlib walk-fetched', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/asnlib/a.txt', 'a')
      .dir('/resource/asnlib/sub');
    tree.intercept = (kind, path) => (kind === 'fetch' && path === 'asnlib/sub' ? servedAsFile('asnlib/sub') : undefined);
    const r = await read(tree, ['asnlib'], {
      zipOnly: true, zipState: newZipPartState(), setup: () => zeroBytesFor('asnlib/sub', tree),
    });

    expect(r.error).toBeUndefined();
    expect(r.notUsed.size).toBe(0);
    // The walk keeps it as an empty file, exactly as before; the caller is told.
    expect(r.files).toEqual({ 'asnlib/a.txt': Buffer.from('a'), 'asnlib/sub': Buffer.alloc(0) });
    expect([...r.walkFetched]).toEqual(['asnlib']);
  });

  it('S58: a managed-link name served as a zero-byte file by the walk → in walkFetched', async () => {
    const tree = new FakeVocareumTree({ architecture: 'elite' })
      .file('/resource/lib/x.py', 'x')
      .link('/resource/lib/publicdata');
    tree.intercept = (kind, path) => (kind === 'fetch' && path === 'lib/publicdata' ? servedAsFile('lib/publicdata') : undefined);
    const r = await read(tree, ['lib'], { zip: false, setup: () => zeroBytesFor('lib/publicdata', tree) });

    expect(r.error).toBeUndefined();
    expect(r.managedLinks).toEqual([]);
    expect(r.files).toEqual({ 'lib/x.py': Buffer.from('x'), 'lib/publicdata': Buffer.alloc(0) });
    expect([...r.walkFetched]).toEqual(['lib']);
  });

  it('a full walk records every directory it fetched from, and not one it read nothing from', async () => {
    const tree = new FakeVocareumTree()
      .file('/voc/startercode/a.txt', 'a')
      .dir('/voc/scripts');
    const r = await read(tree, ['startercode', 'scripts'], { zip: false });
    expect([...r.walkFetched]).toEqual(['startercode']);
  });

  it('a zip read that hands nothing to the walk records nothing', async () => {
    const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a').file('/voc/startercode/s/b.txt', 'b');
    const r = await read(tree, ['startercode']);
    expect(zipNotUsed(r.events)).toEqual([]);
    expect([...r.walkFetched]).toEqual([]);
  });
});

describe('zipOnly: never a whole-directory walk', () => {
  it('final review M1: under zipOnly the zip_not_used text does not claim a file-by-file download', async () => {
    const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a');
    const state = newZipPartState();
    state.quarantined = true;
    const r = await read(tree, ['startercode'], { zipOnly: true, zipState: state });
    const messages = r.events.filter((e) => e.code === 'zip_not_used').map((e) => e.message);
    expect(messages).toEqual([
      `Not using the zip download for startercode/ of part ${PART} (quarantined); vocgit cannot check it without the zip`,
    ]);
    expect(zipNotUsed(r.events)).toEqual([
      { part_id: PART, directory: 'startercode', reason: 'quarantined', quarantined: false },
    ]);
  });

  it('final review M1: without zipOnly the text still says file by file', async () => {
    const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a');
    const state = newZipPartState();
    state.quarantined = true;
    const r = await read(tree, ['startercode'], { zipState: state });
    const messages = r.events.filter((e) => e.code === 'zip_not_used').map((e) => e.message);
    expect(messages).toEqual([
      `Not using the zip download for startercode/ of part ${PART} (quarantined); downloading it file by file`,
    ]);
  });

  it('S37: a quarantined state → notUsed "quarantined", no start, no ?filename= request', async () => {
    const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a');
    const state = newZipPartState();
    state.quarantined = true;
    const r = await read(tree, ['startercode'], { zipOnly: true, zipState: state });

    expect(r.error).toBeUndefined();
    expect([...r.notUsed]).toEqual([['startercode', 'quarantined']]);
    expect(tree.requests('start')).toEqual([]);
    expect(tree.requests('fetch')).toEqual([]);
    expect(r.files).toEqual({});
    expect(r.failures).toEqual([]);
  });

  it('S37: listing_over_budget → notUsed has the reason, no ?filename= request', async () => {
    const tree = new FakeVocareumTree()
      .file('/voc/startercode/a.txt', 'a').file('/voc/startercode/b.txt', 'b').file('/voc/startercode/c.txt', 'c');
    const r = await read(tree, ['startercode'], { zipOnly: true, zipState: newZipPartState(), limits: { maxFiles: 1 } });

    expect(r.error).toBeUndefined();
    expect([...r.notUsed]).toEqual([['startercode', 'listing_over_budget']]);
    expect(tree.requests('fetch')).toEqual([]);
    expect(r.files).toEqual({});
  });

  it('S37: a job that times out → notUsed "deadline", quarantined, no ?filename= request', async () => {
    const tree = new FakeVocareumTree({ jobMs: 10_000_000 }).file('/voc/startercode/a.txt', 'a');
    const state = newZipPartState();
    const r = await read(tree, ['startercode'], { zipOnly: true, zipState: state, timeoutMs: 1_000 });

    expect(r.error).toBeUndefined();
    expect([...r.notUsed]).toEqual([['startercode', 'deadline']]);
    expect(state.quarantined).toBe(true);
    expect(tree.requests('fetch')).toEqual([]);
    expect(r.files).toEqual({});
    // The zip_not_used emission is unchanged.
    expect(zipNotUsed(r.events)).toEqual([
      { part_id: PART, directory: 'startercode', reason: 'deadline', quarantined: true },
    ]);
  });

  it('zipOnly, top-level absent → absentDirectories ["scripts"], no zip start, no notUsed', async () => {
    const tree = new FakeVocareumTree().file('/voc/startercode/a.txt', 'a');
    const r = await read(tree, ['scripts'], { zipOnly: true, zipState: newZipPartState() });

    expect(r.error).toBeUndefined();
    expect(r.absentDirectories).toEqual(['scripts']);
    expect(r.notUsed.size).toBe(0);
    expect(tree.requests('start')).toEqual([]);
    expect(tree.requests('fetch')).toEqual([]);
  });

  it('zipOnly, top-level missing at step 1 but present on the second listing → notUsed, not absent, no walk', async () => {
    const tree = new FakeVocareumTree();
    tree.intercept = (kind, path, n) => {
      if (kind === 'list' && path === '/voc/scripts' && n === 2) { tree.file('/voc/scripts/run.sh', 'echo'); }
      return undefined;
    };
    const r = await read(tree, ['scripts'], { zipOnly: true, zipState: newZipPartState() });

    expect(r.error).toBeUndefined();
    expect(r.absentDirectories).toEqual([]);
    expect([...r.notUsed]).toEqual([['scripts', 'the directory appeared while it was being read']]);
    expect(tree.requests('fetch')).toEqual([]);
    expect(r.files).toEqual({});
  });

  it('zipOnly, top-level empty → done, neither absent nor not used', async () => {
    const tree = new FakeVocareumTree().dir('/voc/scripts');
    const r = await read(tree, ['scripts'], { zipOnly: true, zipState: newZipPartState() });
    expect(r.absentDirectories).toEqual([]);
    expect(r.notUsed.size).toBe(0);
    expect(r.files).toEqual({});
  });

  it('shared zipState: a quarantine from call 1 makes call 2 report "quarantined" without a start request', async () => {
    const state = newZipPartState();
    const first = new FakeVocareumTree({ jobMs: 10_000_000 }).file('/voc/startercode/a.txt', 'a');
    const r1 = await read(first, ['startercode'], { zipOnly: true, zipState: state, timeoutMs: 1_000 });
    expect([...r1.notUsed]).toEqual([['startercode', 'deadline']]);
    vi.restoreAllMocks();

    const second = new FakeVocareumTree().file('/voc/data/x.csv', '1');
    const r2 = await read(second, ['data'], { zipOnly: true, zipState: state });
    expect([...r2.notUsed]).toEqual([['data', 'quarantined']]);
    expect(second.requests('start')).toEqual([]);
    expect(second.requests('fetch')).toEqual([]);
    expect(zipNotUsed(r2.events)).toEqual([
      { part_id: PART, directory: 'data', reason: 'quarantined', quarantined: false },
    ]);
  });

  it('without zipOnly a fresh state per call is unchanged: a timed-out zip still falls back to the walk', async () => {
    const tree = new FakeVocareumTree({ jobMs: 10_000_000 }).file('/voc/startercode/a.txt', 'a');
    const r = await read(tree, ['startercode'], { timeoutMs: 1_000 });
    expect(r.files).toEqual({ 'startercode/a.txt': Buffer.from('a') });
    expect([...r.walkFetched]).toEqual(['startercode']);
  });
});

describe('absentDirectories from the walk', () => {
  it('walk: top-level absent → absentDirectories; empty listing → not absent', async () => {
    const tree = new FakeVocareumTree().dir('/voc/startercode');
    const r = await read(tree, ['scripts', 'startercode'], { zip: false });

    expect(r.error).toBeUndefined();
    expect(r.absentDirectories).toEqual(['scripts']);
    // Today's warning stays.
    expect(r.events.filter((e) => e.code === 'directory_unreachable')).toHaveLength(1);
  });

  it("zip on, missing at step 1 → the walk's listing records it absent", async () => {
    const tree = new FakeVocareumTree().dir('/voc/data');
    const r = await read(tree, ['startercode']);
    expect(r.absentDirectories).toEqual(['startercode']);
    expect(tree.requests('start')).toEqual([]);
  });
});

describe('layout-aware messages', () => {
  const unreachable = (events: readonly ServiceEvent[]): ServiceEvent[] =>
    events.filter((e) => e.code === 'directory_unreachable');

  it.each([undefined, 'unproven'] as const)('directory_unreachable with layout %s keeps the labtype hint', async (source) => {
    const r = await read(new FakeVocareumTree(), ['scripts'], { zip: false, layoutSource: source });
    const [event] = unreachable(r.events);
    expect(event.message).toContain('may live at a different path for this lab type');
    expect(event.data).toEqual(source === undefined
      ? { part_id: PART, api_path: '/voc/scripts', directory: 'scripts' }
      : { part_id: PART, api_path: '/voc/scripts', directory: 'scripts', layout_source: 'unproven' });
  });

  it.each(['config', 'part'] as const)('directory_unreachable with a %s layout drops the labtype hint and carries layout_source', async (source) => {
    const r = await read(new FakeVocareumTree(), ['scripts'], { zip: false, layoutSource: source });
    const [event] = unreachable(r.events);
    expect(event.message).toContain('Vocareum reports directory "/voc/scripts" absent on part');
    // Whether absent counts as empty is the caller's decision (pull may leave it unread).
    expect(event.message).not.toContain('treated as empty');
    expect(event.message).not.toMatch(/lab ?type/i);
    expect(event.data).toEqual({ part_id: PART, api_path: '/voc/scripts', directory: 'scripts', layout_source: source });
  });

  it('invalidTargetMessage for a part layout', () => {
    const raw = new APIError('Invalid target (lib) for content update. Valid targets: [course, data, docs, scripts, startercode, private]', 400);
    expect(invalidTargetMessage(raw, 'lib', 'part')).toBe(
      'Vocareum does not accept "lib/" as an upload target for this part ' +
      '(Valid targets: [course, data, docs, scripts, startercode, private]). ' +
      "Remove it from this part's `directories` in vocareum.yaml."
    );
  });

  it('invalidTargetMessage for an unproven layout (today\'s text)', () => {
    const raw = new APIError('Invalid target (lib) for content update. Valid targets: [course, data, docs, scripts, startercode, private]', 400);
    const expected =
      'Vocareum does not accept "lib/" as an upload target for this part ' +
      '(Valid targets: [course, data, docs, scripts, startercode, private]). ' +
      "The course's workspace layout differs from the one vocgit inferred from the part's labtype. " +
      'Remove "lib" (and any other directory not in that list, such as asnlib) ' +
      "from this part's `directories` in vocareum.yaml.";
    expect(invalidTargetMessage(raw, 'lib', 'unproven')).toBe(expected);
    expect(invalidTargetMessage(raw, 'lib')).toBe(expected);
  });
});
