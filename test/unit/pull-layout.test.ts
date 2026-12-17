/**
 * Pull with per-part layout (spec "Pull", "Hash provenance and verification
 * (G4)": the pull/import rows of the writer table; scenarios S8, S9, S11,
 * S18-S20, S27, S27a, S28, S30-S33, S55, S63).
 *
 * The real services run against a workspace on disk and the REAL client, whose
 * transport is a fake Vocareum tree (listing, single-file API, zip job, S3).
 * Every request the read makes is in `tree.log`, which is the spy on paths.
 */
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import yaml from 'js-yaml';
import type { InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectPull, applyPull } from '../../src/core/services/pull-service';
import type { PullInspection, PullIssueContentDrift, PullResolver, PullResult } from '../../src/core/services/pull-service';
import { NonInteractivePrompter } from '../../src/core/services/context';
import type { PullContext } from '../../src/core/services/context';
import type { ServiceEvent } from '../../src/core/services/event-sink';
import { CollectingEventSink } from '../../src/core/services/event-sink';
import { loadConfig } from '../../src/core/config';
import { withSession } from '../../src/core/session';
import { INCOMPLETE_PULL_MARKER, PUSH_INCOMPLETE_MARKER } from '../../src/core/local-scan';
import { calculateDirectoryHash, hashFileMap } from '../../src/utils/files';
import { resolvePullZipSettings, type PullZipSettings } from '../../src/utils/zip-switches';
import { createPartLayoutResolver } from '../../src/core/part-layout';
import { chooseContentDriftAction, rootEvidenceLookup } from '../../src/commands/pull';
import type { RootListing } from '../../src/core/course-architecture';
import type { Config, DirectoryType, PublishHistory } from '../../src/types/config';
import { ASSIGNMENT, COURSE, FakeVocareumTree, PART, install, type Installed } from '../helpers/fake-vocareum-tree';

vi.mock('../../src/utils/git', () => ({
  commitChanges: async () => undefined,
  getCommitSha: async () => 'abc123',
  getGitUserName: async () => 'tester',
}));

const PART2 = '6036047';
const LAB = 'lab-one';
const EXCLUDE = ['.gitkeep', '**/.gitkeep'];
const EMPTY = hashFileMap({});
const THROTTLE_BODY =
  'VOCAREUM-ERROR: Sorry, your access to Vocareum is temporarily unavailable due to heavy traffic, ' +
  'you may re-connect later. If issues persist, please contact Vocareum technical support\n';

/** Run a promise to completion while fake time advances; real I/O gets turns too. */
async function drive<T>(p: Promise<T>): Promise<T> {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 400_000 && !done; i++) {
    await vi.advanceTimersByTimeAsync(25);
    if (!done) { await new Promise((r) => setImmediate(r)); }
  }
  return p;
}

const batch: PullResolver = {
  resolveOrphanAction: async () => 'import',
  resolveStaleAction: async () => 'skip',
  resolveSettingsDriftAction: async () => 'pull',
  resolveContentDriftAction: async () => 'pull',
  resolveImportPath: async (_issue, suggested) => suggested,
};

interface RemotePart { id: string; name: string; labtype?: string }

interface PullRun {
  inspection: PullInspection;
  result: PullResult;
  events: ServiceEvent[];
  config: Config;
}

interface PullOpts {
  zip?: PullZipSettings;
  content?: boolean;
  batch?: boolean;
  skipContent?: boolean;
  resolver?: PullResolver;
}

interface ConfigPart { id: string; path: string; directories: DirectoryType[]; labtype?: string }

class World {
  root = '';
  configPath = '';
  readonly inst: Installed;
  /** Root listing override per part ID: a body to answer instead of the tree. */
  readonly rootAnswer = new Map<string, unknown>();

  constructor(readonly tree: FakeVocareumTree, public parts: RemotePart[]) {
    this.inst = install(tree);
    const ax = (this.inst.client as unknown as { axios: { defaults: Record<string, unknown> } }).axios;
    ax.defaults.adapter = this.adapter;
  }

  async init(opts: {
    parts?: ConfigPart[];
    history?: PublishHistory;
    architecture?: 'elite' | 'container';
    excludePatterns?: string[];
  } = {}): Promise<void> {
    const config = {
      version: '1.0',
      vocareum: {
        org_id: '1', course_id: COURSE, api_base_url: 'https://api.vocareum.com',
        ...(opts.architecture !== undefined ? { architecture: opts.architecture } : {}),
      },
      assignments: opts.parts === undefined ? [] : [{
        assignment_id: ASSIGNMENT, name: 'Lab One', path: LAB, create_from_template: false,
        parts: opts.parts.map((p) => ({
          part_id: p.id, path: p.path, directories: p.directories,
          ...(p.labtype !== undefined ? { settings: { labtype: p.labtype } } : {}),
        })),
      }],
      ...(opts.history !== undefined ? { publish_history: [opts.history] } : {}),
      publish_options: {
        on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false,
        sync_settings: false, sync_rubrics: false, exclude_patterns: opts.excludePatterns ?? [],
      },
    };
    await fs.writeFile(this.configPath, yaml.dump(config, { lineWidth: -1, noRefs: true }));
  }

  /** The workspace exists from the start, so files can be placed before the config is written. */
  async makeRoot(): Promise<void> {
    this.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-pull-layout-')));
    this.configPath = path.join(this.root, 'vocareum.yaml');
  }

  private adapter = async (config: InternalAxiosRequestConfig): Promise<unknown> => {
    const url = config.url ?? '';
    const ok = (data: unknown): unknown => ({ status: 200, statusText: 'OK', headers: {}, config, data });
    const course = `/courses/${COURSE}`;
    const asn = `${course}/assignments/${ASSIGNMENT}`;
    const part = (p: RemotePart): unknown => ({
      id: p.id, name: p.name, seqnum: String(this.parts.indexOf(p)), deleted: '0',
      ...(p.labtype !== undefined ? { labtype: p.labtype } : {}),
    });
    if (url.endsWith('/files')) {
      const params = (config.params ?? {}) as Record<string, unknown>;
      const partId = /\/parts\/([^/]+)\/files$/.exec(url)?.[1] ?? '';
      if (params.dir === '/' && params.list === true && this.rootAnswer.has(partId)) {
        return ok(this.rootAnswer.get(partId));
      }
      return this.tree.adapter(config);
    }
    if (url === course) { return ok({ courses: [{ id: COURSE, name: 'Course' }] }); }
    if (url === `${course}/assignments`) { return ok({ assignments: [{ id: ASSIGNMENT, name: 'Lab One' }], total_records: 1 }); }
    if (url === asn) { return ok({ assignments: [{ id: ASSIGNMENT, name: 'Lab One' }] }); }
    if (url === `${asn}/parts`) { return ok({ parts: this.parts.map(part) }); }
    const p = this.parts.find((x) => x.id === /\/parts\/([^/]+)$/.exec(url)?.[1]);
    if (p !== undefined) { return ok({ parts: [part(p)] }); }
    throw new Error(`pull-layout: unexpected request ${config.method} ${url}`);
  };

  zip(): PullZipSettings {
    return { enabled: true, timeoutMs: 600_000, now: () => performance.now(), http: this.inst.http } as PullZipSettings;
  }

  zipFromEnv(env: NodeJS.ProcessEnv): PullZipSettings {
    return { ...resolvePullZipSettings(env), http: this.inst.http } as PullZipSettings;
  }

  async pull(opts: PullOpts = {}): Promise<PullRun> {
    await vi.advanceTimersByTimeAsync(1000);
    const config = await loadConfig(this.configPath);
    const ctx: PullContext = {
      persistedConfig: config,
      effectiveConfig: config,
      configPath: this.configPath,
      workspaceRoot: this.root,
      events: this.inst.events,
      prompter: new NonInteractivePrompter(),
      client: this.inst.client,
    };
    const req = {
      batch: opts.batch ?? true, content: opts.content ?? false, zip: opts.zip, skipContent: opts.skipContent,
    };
    // drain() does not consume: keep only this run's events.
    const seen = this.inst.events.drain().length;
    const run = withSession(this.configPath, async (session) => {
      const inspection = await inspectPull(ctx, req);
      const result = await applyPull(session, ctx, req, inspection, opts.resolver ?? batch);
      return { inspection, result };
    });
    const { inspection, result } = await drive(run);
    return { inspection, result, events: this.inst.events.drain().slice(seen), config: await loadConfig(this.configPath) };
  }

  async editConfig(edit: (config: Config) => void): Promise<void> {
    const config = await loadConfig(this.configPath);
    edit(config);
    await fs.writeFile(this.configPath, yaml.dump(config, { lineWidth: -1, noRefs: true }));
  }

  abs(rel: string): string {
    if (this.root === '') { throw new Error('pull-layout: no workspace yet'); }
    return path.join(this.root, LAB, rel);
  }
  async read(rel: string): Promise<string> { return fs.readFile(this.abs(rel), 'utf8'); }
  async exists(rel: string): Promise<boolean> { return fs.lstat(this.abs(rel)).then(() => true, () => false); }
  async write(rel: string, data: string): Promise<void> {
    await fs.mkdir(path.dirname(this.abs(rel)), { recursive: true });
    await fs.writeFile(this.abs(rel), data);
  }
  async hash(dir: string): Promise<string> { return calculateDirectoryHash(this.abs(dir), EXCLUDE, { workspaceRoot: this.root }); }
  async cleanup(): Promise<void> {
    if (this.root !== '') { await fs.rm(this.root, { recursive: true, force: true }); }
  }
}

const KEY = (...segs: string[]): string => path.join(LAB, ...segs);
const latest = (config: Config): PublishHistory | undefined => config.publish_history?.[0];
const state = (config: Config): Record<string, string> => latest(config)?.content_state ?? {};
const sources = (config: Config): Record<string, string> => latest(config)?.content_source ?? {};
const codes = (events: ServiceEvent[], code: string): unknown[] =>
  events.filter((e) => e.code === code).map((e) => e.data);
const allDiffs = (run: PullRun): string[] =>
  run.inspection.contentDrift.flatMap((a) => a.partsDrift.flatMap((p) => p.fileDiffs.map((d) => `${d.status} ${d.filePath}`))).sort();

function hist(contentState: Record<string, string>, contentSource: Record<string, 'push' | 'elite' | 'container'> = {}): PublishHistory {
  return {
    timestamp: '2026-11-01T00:00:00.000Z', commit_sha: 'x', published_by: 't', status: 'success',
    content_state: contentState,
    ...(Object.keys(contentSource).length > 0 ? { content_source: contentSource } : {}),
  } as PublishHistory;
}

/** An Elite part: root {resource, work}; scripts, startercode and asnlib (with its managed link); no lib. */
function eliteTree(): FakeVocareumTree {
  return new FakeVocareumTree({ architecture: 'elite' })
    .dir('/work')
    .file('/resource/scripts/run.sh', 'echo run\n')
    .file('/resource/startercode/main.py', 'print(1)\n')
    .file('/resource/asnlib/tests.py', 'assert True\n')
    .link('/resource/asnlib/publicdata');
}

/** A Container part: root {resource, voc, work}; scripts and startercode under /voc. */
function containerTree(): FakeVocareumTree {
  return new FakeVocareumTree({ architecture: 'container' })
    .dir('/work')
    .dir('/resource')
    .file('/voc/scripts/run.sh', 'echo run\n')
    .file('/voc/startercode/main.py', 'print(1)\n');
}

let worlds: World[] = [];
async function world(tree: FakeVocareumTree, parts: RemotePart[] = [{ id: PART, name: 'Part 1' }]): Promise<World> {
  const w = new World(tree, parts);
  worlds.push(w);
  await w.makeRoot();
  return w;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const w of worlds) { await w.cleanup(); }
  worlds = [];
});

// ── Import ────────────────────────────────────────────────────────────────────

describe('pull layout: import', () => {
  it('S8: fresh import, VM Lab, root {resource, work}, zip reads → /resource paths; asnlib lib scripts startercode; sources elite', async () => {
    const w = await world(eliteTree(), [{ id: PART, name: 'Part 1', labtype: 'VM Lab' }]);
    await w.init();
    const run = await w.pull({ zip: w.zip() });

    expect(run.result.imported).toBe(1);
    expect(run.result.filesNotDownloaded).toBe(0);
    const requested = w.tree.log.filter((e) => e.kind === 'list' || e.kind === 'start').map((e) => e.path);
    expect(requested.filter((p) => p !== '/' && !p.startsWith('/resource/'))).toEqual([]);
    expect(requested).toContain('/resource/scripts');
    // No byte came from `?filename=`: the managed link's fetch failed, nothing else was fetched.
    expect(w.tree.requests('download')).toEqual([]);

    const part = run.config.assignments[0].parts[0];
    expect(part.directories).toEqual(['asnlib', 'lib', 'scripts', 'startercode']);
    expect(await w.read('scripts/run.sh')).toBe('echo run\n');
    expect(await w.exists('lib/.gitkeep')).toBe(true);
    expect(state(run.config)).toEqual({
      [KEY('asnlib')]: await w.hash('asnlib'),
      [KEY('lib')]: EMPTY,
      [KEY('scripts')]: await w.hash('scripts'),
      [KEY('startercode')]: await w.hash('startercode'),
    });
    expect(sources(run.config)).toEqual({
      [KEY('asnlib')]: 'elite', [KEY('lib')]: 'elite', [KEY('scripts')]: 'elite', [KEY('startercode')]: 'elite',
    });
    expect(latest(run.config)?.status).toBe('success');
  });

  it('S9: Standard, root {resource, voc, work} → /voc/scripts requested (spy); sources container', async () => {
    const w = await world(containerTree(), [{ id: PART, name: 'Part 1', labtype: 'Vocareum Standard' }]);
    await w.init();
    const run = await w.pull({ zip: w.zip() });

    expect(run.result.imported).toBe(1);
    expect(w.tree.requests('list', '/voc/scripts').length).toBeGreaterThan(0);
    expect(w.tree.requests('start', '/voc/scripts')).toHaveLength(1);
    expect(w.tree.requests('list', '/resource/scripts')).toEqual([]);
    const part = run.config.assignments[0].parts[0];
    expect(part.directories).toEqual(['docs', 'scripts', 'startercode', 'private', 'data']);
    expect(sources(run.config)).toEqual(Object.fromEntries(
      ['docs', 'scripts', 'startercode', 'private', 'data'].map((d) => [KEY(d), 'container']),
    ));
    expect(state(run.config)[KEY('scripts')]).toBe(await w.hash('scripts'));
  });

  it("S11 (pull): one root overloads (HTTP 200 VOCAREUM-ERROR through the real client) → that part guessed + G3, other part 'part'; one layout_unproven", async () => {
    const w = await world(eliteTree(), [
      { id: PART, name: 'Part 1', labtype: 'Vocareum Elite' },
      { id: PART2, name: 'Part 2', labtype: 'Vocareum Elite' },
    ]);
    w.rootAnswer.set(PART2, THROTTLE_BODY);
    await w.init();
    const run = await w.pull({ zip: w.zip() });

    expect(run.result.imported).toBe(1);
    const [p1, p2] = run.config.assignments[0].parts;
    // Part 1: proven Elite layout, absent lib is empty, every source elite.
    expect(p1.directories).toEqual(['asnlib', 'lib', 'scripts', 'startercode']);
    expect(state(run.config)[KEY('part-1', 'lib')]).toBe(EMPTY);
    for (const d of p1.directories ?? []) { expect(sources(run.config)[KEY('part-1', d)]).toBe('elite'); }
    // Part 2: the 1.6 guess (Elite set, docs included); absent docs and lib are unread.
    expect(p2.directories).toEqual(['asnlib', 'docs', 'scripts', 'startercode', 'lib']);
    expect(state(run.config)[KEY('part-2', 'docs')]).toBe(INCOMPLETE_PULL_MARKER);
    expect(state(run.config)[KEY('part-2', 'lib')]).toBe(INCOMPLETE_PULL_MARKER);
    expect(state(run.config)[KEY('part-2', 'scripts')]).toMatch(/^[0-9a-f]{64}$/);
    for (const d of p2.directories ?? []) { expect(sources(run.config)[KEY('part-2', d)]).toBeUndefined(); }
    expect(await w.exists('part-2/docs')).toBe(false);
    // T7: unread directories are counted as directories, not as files.
    expect(run.result.filesNotDownloaded).toBe(0);
    expect(run.result.directoriesNotRead).toBe(2);
    expect(run.events.some((e) => e.level === 'warn' &&
      /INCOMPLETE: 2 directories Vocareum reports absent were not read$/.test(e.message ?? ''))).toBe(true);
    expect(latest(run.config)?.status).toBe('failed');
    expect(latest(run.config)?.failed?.map((f) => f.id)).toEqual(
      expect.arrayContaining([KEY('part-2', 'docs'), KEY('part-2', 'lib')]),
    );

    const unproven = codes(run.events, 'layout_unproven');
    expect(unproven).toHaveLength(1);
    expect(unproven[0]).toMatchObject({ parts: [{ path: KEY('part-2') }] });
  });

  it('S32: G3 import, absent dir → incomplete-pull; a later pull with part L clears it', async () => {
    const w = await world(eliteTree(), [{ id: PART, name: 'Part 1', labtype: 'Vocareum Elite' }]);
    w.rootAnswer.set(PART, { files: ['resource', 'voc', 'work', 'extra'] });
    await w.init();
    const imported = await w.pull({ zip: w.zip() });
    expect(state(imported.config)[KEY('lib')]).toBe(INCOMPLETE_PULL_MARKER);
    expect(state(imported.config)[KEY('docs')]).toBe(INCOMPLETE_PULL_MARKER);
    expect(sources(imported.config)).toEqual({});

    w.rootAnswer.delete(PART);
    const run = await w.pull({ zip: w.zip(), content: true });
    expect(state(run.config)[KEY('lib')]).toBe(EMPTY);
    expect(sources(run.config)[KEY('lib')]).toBe('elite');
    // docs is outside the proven Elite layout and absent: still unread, still marked.
    expect(state(run.config)[KEY('docs')]).toBe(INCOMPLETE_PULL_MARKER);
    expect(sources(run.config)[KEY('docs')]).toBeUndefined();
    expect(codes(run.events, 'directory_outside_layout')).toEqual([
      expect.objectContaining({ directory: 'docs' }),
    ]);
  });

  it('S33: --skip-content import over a key with source push → source deleted', async () => {
    const w = await world(eliteTree(), [{ id: PART, name: 'Part 1', labtype: 'VM Lab' }]);
    await w.init({ history: hist({ [KEY('scripts')]: 'f'.repeat(64) }, { [KEY('scripts')]: 'push' }) });
    await w.write('scripts/run.sh', 'echo run\n');
    const run = await w.pull({ zip: w.zip(), skipContent: true });

    expect(run.result.imported).toBe(1);
    expect(w.tree.requests('start')).toEqual([]);
    expect(state(run.config)[KEY('scripts')]).toBe(await w.hash('scripts'));
    expect(sources(run.config)[KEY('scripts')]).toBeUndefined();
  });

  it('S55: import into existing scripts with an extra local file, unfiltered zip read → written hash ≠ read hash, source deleted', async () => {
    const w = await world(eliteTree(), [{ id: PART, name: 'Part 1', labtype: 'VM Lab' }]);
    await w.init();
    await w.write('scripts/extra.sh', 'local only\n');
    const run = await w.pull({
      zip: w.zip(), batch: false,
      resolver: { ...batch, resolveImportPath: async () => LAB },
    });

    expect(run.result.imported).toBe(1);
    expect(await w.read('scripts/extra.sh')).toBe('local only\n');
    expect(state(run.config)[KEY('scripts')]).toBe(await w.hash('scripts'));
    expect(state(run.config)[KEY('scripts')]).not.toBe(hashFileMap({ 'run.sh': 'echo run\n' }));
    expect(sources(run.config)[KEY('scripts')]).toBeUndefined();
    expect(sources(run.config)[KEY('startercode')]).toBe('elite');
  });
});

// ── Drift ─────────────────────────────────────────────────────────────────────

describe('pull layout: drift', () => {
  it("S18 (pull half): a source-less push-incomplete, pull --content with an unfiltered zip read → a hash and 'elite' written", async () => {
    const w = await world(eliteTree());
    await w.write('scripts/run.sh', 'echo run\n');
    await w.write('startercode/main.py', 'print(1)\n');
    const starterHash = hashFileMap({ 'main.py': 'print(1)\n' });
    await w.init({
      parts: [{ id: PART, path: '.', directories: ['scripts', 'startercode'] }],
      history: hist({ [KEY('scripts')]: PUSH_INCOMPLETE_MARKER, [KEY('startercode')]: starterHash }, { [KEY('startercode')]: 'elite' }),
    });
    const run = await w.pull({ zip: w.zip(), content: true });

    expect(allDiffs(run)).toEqual([]);
    expect(state(run.config)[KEY('scripts')]).toBe(await w.hash('scripts'));
    expect(sources(run.config)).toEqual({ [KEY('scripts')]: 'elite', [KEY('startercode')]: 'elite' });
  });

  it('S19: pull under architecture container → sources container', async () => {
    const w = await world(containerTree());
    await w.write('scripts/run.sh', 'old\n');
    await w.write('startercode/main.py', 'print(1)\n');
    await w.init({
      architecture: 'container',
      parts: [{ id: PART, path: '.', directories: ['scripts', 'startercode'] }],
      history: hist({ [KEY('scripts')]: hashFileMap({ 'run.sh': 'old\n' }) }),
    });
    const run = await w.pull({ zip: w.zip(), content: true });

    expect(allDiffs(run)).toEqual(['modified scripts/run.sh']);
    expect(w.tree.requests('list', '/')).toEqual([]);
    expect(state(run.config)[KEY('scripts')]).toBe(await w.hash('scripts'));
    expect(sources(run.config)[KEY('scripts')]).toBe('container');
  });

  for (const mode of ['batch', 'interactive'] as const) {
    it(`S20 (pull half): architecture elite, /resource/scripts absent → scripts unread, no local file deleted, no source (${mode})`, async () => {
      const tree = containerTree().file('/resource/startercode/main.py', 'print(2)\n');
      const w = await world(tree);
      await w.write('scripts/run.sh', 'echo run\n');
      await w.write('startercode/main.py', 'print(1)\n');
      const legacy = hashFileMap({ 'run.sh': 'echo run\n' });
      await w.init({
        architecture: 'elite',
        parts: [{ id: PART, path: '.', directories: ['scripts', 'startercode'] }],
        history: hist({ [KEY('scripts')]: legacy }),
      });
      const asked: PullIssueContentDrift[] = [];
      const run = await w.pull({
        zip: w.zip(), content: true, batch: mode === 'batch',
        resolver: { ...batch, resolveContentDriftAction: async (issue) => { asked.push(issue); return 'pull'; } },
      });

      expect(allDiffs(run)).toEqual(['modified startercode/main.py']);
      expect(asked.flatMap((i) => i.drift.partsDrift.flatMap((p) => p.directories))).not.toContain('scripts');
      expect(await w.read('scripts/run.sh')).toBe('echo run\n');
      expect(state(run.config)[KEY('scripts')]).toBe(legacy);
      expect(sources(run.config)[KEY('scripts')]).toBeUndefined();
      expect(sources(run.config)[KEY('startercode')]).toBe('elite');
      expect(run.inspection.contentDriftIncomplete?.map((s) => s.reason)).toEqual([
        'Vocareum reports scripts/ absent for this part; it was not read, and nothing local was changed',
      ]);
      expect(latest(run.config)?.status).toBe('failed');
      // config layout: no directory_outside_layout (that is for a proven part layout only).
      expect(codes(run.events, 'directory_outside_layout')).toEqual([]);
    });
  }

  /** S14's state: a VM Lab part imported by 1.6 through /voc (empty scripts hash), root Elite, scripts edited. */
  async function afterS14(): Promise<World> {
    const w = await world(eliteTree(), [{ id: PART, name: 'Part 1', labtype: 'VM Lab' }]);
    await w.write('scripts/mine.sh', 'local edit\n');
    await w.write('startercode/main.py', 'print(1)\n');
    await w.init({
      parts: [{ id: PART, path: '.', directories: ['scripts', 'startercode'], labtype: 'VM Lab' }],
      history: hist({ [KEY('scripts')]: EMPTY, [KEY('startercode')]: hashFileMap({ 'main.py': 'print(1)\n' }) }),
    });
    return w;
  }

  it('S27: after S14, pull --batch --content (zip) → hash + elite; with VOCAREUM_PULL_ZIP=0 → hash written, source deleted', async () => {
    const zipped = await afterS14();
    const run = await zipped.pull({ zip: zipped.zip(), content: true });
    expect(allDiffs(run)).toEqual(['added scripts/run.sh', 'deleted scripts/mine.sh']);
    expect(await zipped.exists('scripts/mine.sh')).toBe(false);
    expect(state(run.config)[KEY('scripts')]).toBe(hashFileMap({ 'run.sh': 'echo run\n' }));
    expect(sources(run.config)[KEY('scripts')]).toBe('elite');

    const walked = await afterS14();
    const walkRun = await walked.pull({ zip: walked.zipFromEnv({ VOCAREUM_PULL_ZIP: '0' }), content: true });
    expect(walked.tree.requests('start')).toEqual([]);
    expect(allDiffs(walkRun)).toEqual(['added scripts/run.sh', 'deleted scripts/mine.sh']);
    expect(state(walkRun.config)[KEY('scripts')]).toBe(hashFileMap({ 'run.sh': 'echo run\n' }));
    expect(sources(walkRun.config)[KEY('scripts')]).toBeUndefined();
  });

  it('S27a (#30): source push, one remote file omitted (local symlink target) → hash kept, source deleted, partial', async () => {
    const tree = eliteTree().file('/resource/scripts/link.sh', 'remote\n').file('/resource/scripts/new.sh', 'new\n');
    const w = await world(tree);
    await w.write('scripts/run.sh', 'echo run\n');
    await w.write('startercode/main.py', 'print(1)\n');
    await fs.symlink('run.sh', w.abs('scripts/link.sh'));
    await w.init({
      parts: [{ id: PART, path: '.', directories: ['scripts', 'startercode'] }],
      history: hist({ [KEY('scripts')]: 'e'.repeat(64) }, { [KEY('scripts')]: 'push' }),
    });
    const run = await w.pull({ zip: w.zip(), content: true });

    expect(codes(run.events, 'symlink_skipped')).toEqual([expect.objectContaining({ path: 'scripts/link.sh' })]);
    expect(allDiffs(run)).toEqual(['added scripts/new.sh']);
    // The pull wrote new.sh but not link.sh: scripts is not proven to match,
    // so the stored hash stays, and the trust is dropped so the next push
    // verifies first.
    expect(state(run.config)[KEY('scripts')]).toBe('e'.repeat(64));
    expect(run.result.filesNotWritten).toBe(1);
    expect(sources(run.config)[KEY('scripts')]).toBeUndefined();
  });

  it('S28: exclude patterns set → hash as 1.6, source deleted; incomplete-pull cleared by that read → source deleted', async () => {
    const tree = eliteTree().file('/resource/scripts/run.sh', 'echo run 2\n');
    const w = await world(tree);
    await w.write('scripts/run.sh', 'echo run\n');
    await w.write('startercode/main.py', 'print(1)\n');
    await w.init({
      excludePatterns: ['*.log'],
      parts: [{ id: PART, path: '.', directories: ['scripts', 'startercode'] }],
      history: hist(
        { [KEY('scripts')]: hashFileMap({ 'run.sh': 'echo run\n' }), [KEY('startercode')]: INCOMPLETE_PULL_MARKER },
        { [KEY('scripts')]: 'elite' },
      ),
    });
    const run = await w.pull({ zip: w.zip(), content: true });

    expect(w.tree.requests('start')).toEqual([]);
    expect(allDiffs(run)).toEqual(['modified scripts/run.sh']);
    expect(state(run.config)[KEY('scripts')]).toBe(await calculateDirectoryHash(w.abs('scripts'), [...EXCLUDE, '*.log'], { workspaceRoot: w.root }));
    expect(state(run.config)[KEY('startercode')]).toBe(await w.hash('startercode'));
    expect(sources(run.config)).toEqual({});
  });

  for (const mode of ['batch', 'interactive'] as const) {
    it(`S30: VM Lab imported by 1.6 with docs scripts startercode private data, root Elite → private/data/docs unread, partial, directory_outside_layout ×3, no unlink (${mode})`, async () => {
      const tree = eliteTree().file('/resource/scripts/run.sh', 'echo run 2\n');
      const w = await world(tree, [{ id: PART, name: 'Part 1', labtype: 'VM Lab' }]);
      const local: Record<string, string> = {
        'docs/README.md': '# docs\n', 'private/key.txt': 'k\n', 'data/d.csv': '1,2\n',
        'scripts/run.sh': 'echo run\n', 'startercode/main.py': 'print(1)\n',
      };
      for (const [rel, body] of Object.entries(local)) { await w.write(rel, body); }
      const dirs: DirectoryType[] = ['docs', 'scripts', 'startercode', 'private', 'data'];
      const legacy: Record<string, string> = {};
      for (const d of dirs) { legacy[KEY(d)] = await w.hash(d); }
      await w.init({ parts: [{ id: PART, path: '.', directories: dirs, labtype: 'VM Lab' }], history: hist(legacy) });

      const asked: PullIssueContentDrift[] = [];
      const run = await w.pull({
        zip: w.zip(), content: true, batch: mode === 'batch',
        resolver: { ...batch, resolveContentDriftAction: async (issue) => { asked.push(issue); return 'pull'; } },
      });

      expect(allDiffs(run)).toEqual(['modified scripts/run.sh']);
      for (const [rel, body] of Object.entries(local)) {
        if (!rel.startsWith('scripts/')) { expect(await w.read(rel)).toBe(body); }
      }
      const outside = codes(run.events, 'directory_outside_layout');
      expect(outside).toHaveLength(3);
      expect(outside).toEqual(expect.arrayContaining(['docs', 'private', 'data'].map((directory) =>
        expect.objectContaining({ path: LAB, directory, architecture: 'elite' }))));
      const message = run.events.find((e) => e.code === 'directory_outside_layout')?.message ?? '';
      expect(message).toContain(LAB);
      expect(message).toContain("remove it from this part's `directories`");
      expect(run.inspection.contentDriftIncomplete).toHaveLength(3);
      expect(asked.flatMap((i) => i.drift.partsDrift.flatMap((p) => p.directories))).toEqual(['scripts', 'startercode']);
      for (const d of ['docs', 'private', 'data']) {
        expect(state(run.config)[KEY(d)]).toBe(legacy[KEY(d)]);
        expect(sources(run.config)[KEY(d)]).toBeUndefined();
      }
      expect(sources(run.config)[KEY('scripts')]).toBe('elite');
      expect(latest(run.config)?.status).toBe('failed');
    });
  }

  for (const via of ['walk', 'zip'] as const) {
    it(`S31: unproven part, drift --batch, absent dir with local files → no diffs, no hash/source change, other dirs applied, partial (${via})`, async () => {
      const tree = containerTree().file('/voc/scripts/run.sh', 'echo run 2\n');
      const w = await world(tree, [{ id: PART, name: 'Part 1', labtype: 'JupyterLab' }]);
      w.rootAnswer.set(PART, { files: ['resource', 'voc', 'work', 'extra'] });
      await w.write('scripts/run.sh', 'echo run\n');
      await w.write('startercode/main.py', 'print(1)\n');
      await w.write('data/d.csv', '1,2\n');
      const dataHash = await w.hash('data');
      await w.init({
        parts: [{ id: PART, path: '.', directories: ['scripts', 'startercode', 'data'], labtype: 'JupyterLab' }],
        history: hist({ [KEY('data')]: dataHash, [KEY('scripts')]: hashFileMap({ 'run.sh': 'echo run\n' }) }, { [KEY('data')]: 'container' }),
      });
      const run = await w.pull({ zip: via === 'zip' ? w.zip() : undefined, content: true });

      if (via === 'zip') { expect(w.tree.requests('start').length).toBeGreaterThan(0); }
      expect(allDiffs(run)).toEqual(['modified scripts/run.sh']);
      expect(await w.read('data/d.csv')).toBe('1,2\n');
      expect(state(run.config)[KEY('data')]).toBe(dataHash);
      expect(sources(run.config)[KEY('data')]).toBe('container');
      expect(state(run.config)[KEY('scripts')]).toBe(await w.hash('scripts'));
      expect(sources(run.config)[KEY('scripts')]).toBeUndefined();
      expect(run.inspection.contentDriftIncomplete?.map((s) => s.reason)).toEqual([
        'Vocareum reports data/ absent for this part; it was not read, and nothing local was changed',
      ]);
      expect(codes(run.events, 'layout_unproven')).toHaveLength(1);
      expect(codes(run.events, 'directory_outside_layout')).toEqual([]);
    });
  }

  it('S63: 1.6 VM Lab import listing private with a source-less push-incomplete → pull reports private unread; after removing private from directories, the key is carried and ignored', async () => {
    const tree = eliteTree().file('/resource/scripts/run.sh', 'echo run 2\n');
    const w = await world(tree, [{ id: PART, name: 'Part 1', labtype: 'VM Lab' }]);
    await w.write('scripts/run.sh', 'echo run\n');
    await w.write('startercode/main.py', 'print(1)\n');
    await w.init({
      parts: [{ id: PART, path: '.', directories: ['scripts', 'startercode', 'private'], labtype: 'VM Lab' }],
      history: hist({ [KEY('private')]: PUSH_INCOMPLETE_MARKER, [KEY('scripts')]: hashFileMap({ 'run.sh': 'echo run\n' }) }),
    });
    const first = await w.pull({ zip: w.zip(), content: true });
    expect(codes(first.events, 'directory_outside_layout')).toEqual([expect.objectContaining({ directory: 'private' })]);
    expect(first.inspection.contentDriftIncomplete).toHaveLength(1);
    expect(state(first.config)[KEY('private')]).toBe(PUSH_INCOMPLETE_MARKER);
    expect(sources(first.config)[KEY('private')]).toBeUndefined();

    await w.editConfig((c) => { c.assignments[0].parts[0].directories = ['scripts', 'startercode']; });
    w.tree.file('/resource/scripts/run.sh', 'echo run 3\n');
    const privateListings = w.tree.requests('list', '/resource/private').length;
    const second = await w.pull({ zip: w.zip(), content: true });
    expect(codes(second.events, 'directory_outside_layout')).toEqual([]);
    expect(second.inspection.contentDriftIncomplete).toEqual([]);
    expect(w.tree.requests('list', '/resource/private')).toHaveLength(privateListings);
    expect(state(second.config)[KEY('private')]).toBe(PUSH_INCOMPLETE_MARKER);
    expect(sources(second.config)[KEY('private')]).toBeUndefined();
    expect(latest(second.config)?.status).toBe('success');
  });
});

// ── The interactive asnlib prompt ────────────────────────────────────────────

describe('pull layout: asnlib prompt', () => {
  const ELITE_ROOT: RootListing = { rawPages: [['resource/', 'work/']], complete: true };
  const ODD_ROOT: RootListing = { rawPages: [['voc/', 'work/']], complete: true };

  function issue(parts: Array<{ partId: string; partPath: string; asnlib: boolean }>): PullIssueContentDrift {
    return {
      kind: 'content-drift', index: 0, total: 1,
      drift: {
        assignmentId: 'a1', assignmentName: 'Lab One', assignmentPath: 'lab1',
        partsDrift: parts.map((p) => ({
          partId: p.partId, partName: p.partId, partPath: p.partPath,
          fileDiffs: [{ filePath: p.asnlib ? 'asnlib/x.py' : 'scripts/x.sh', status: 'modified' as const }],
          remoteFiles: {}, directories: ['asnlib', 'scripts'] as DirectoryType[],
        })),
      },
    };
  }

  it('asnlib prompt: two drift parts, one root elite, one unknown → prompt treats the assignment as not Elite', async () => {
    const lister = vi.fn(async (_a: string, p: string) => (p === 'p1' ? ELITE_ROOT : ODD_ROOT));
    const resolver = createPartLayoutResolver(lister);
    const events = new CollectingEventSink();
    const ask = vi.fn(async () => 'Skip (do nothing for now)');
    const drift = issue([{ partId: 'p1', partPath: 'one', asnlib: true }, { partId: 'p2', partPath: 'two', asnlib: true }]);

    expect((await rootEvidenceLookup(resolver)(drift)).kind).toBe('unknown');
    await chooseContentDriftAction(drift, { batch: false, nonInteractive: false, events, ask, lookupRootEvidence: rootEvidenceLookup(resolver) });
    expect(events.drain().some((e) => e.message.includes('push refuses `asnlib`'))).toBe(true);
    // Memoized per part: one listing each, whatever the number of lookups.
    expect(lister).toHaveBeenCalledTimes(2);
  });

  it('asnlib prompt: every part with asnlib drift is Elite → Elite; a part without asnlib drift is not listed', async () => {
    const lister = vi.fn(async (_a: string, p: string) => (p === 'p3' ? ODD_ROOT : ELITE_ROOT));
    const resolver = createPartLayoutResolver(lister);
    const drift = issue([
      { partId: 'p1', partPath: 'one', asnlib: true },
      { partId: 'p2', partPath: 'two', asnlib: true },
      { partId: 'p3', partPath: 'three', asnlib: false },
    ]);
    expect((await rootEvidenceLookup(resolver)(drift)).kind).toBe('elite');
    expect(lister.mock.calls.map((c) => c[1]).sort()).toEqual(['p1', 'p2']);
  });
});
