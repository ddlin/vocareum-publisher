/**
 * Push planning: per-part layout, the asnlib guard's per-part evidence, and
 * the verification gate that refuses an untrusted directory before any
 * `reset: 1` upload is planned (spec "Push", "Hash provenance and
 * verification", scenarios S10-S25b, S49, S52).
 *
 * The reconciler runs against a real workspace on disk; the API modules are
 * faked, and the root lister and `verify` are spies.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Config, PublishHistory, Assignment, DirectoryType, Part } from '../../src/types/config';
import type { VocareumClient } from '../../src/api/client';
import type { ServiceEvent } from '../../src/core/services/event-sink';
import type { PartAction } from '../../src/types/state';
import type { RootListing } from '../../src/core/course-architecture';
import type { VerifyOutcome } from '../../src/core/layout-verification';
import { reconcile } from '../../src/core/reconciler';
import { createPartLayoutResolver, type PartLayoutResolver } from '../../src/core/part-layout';
import { calculateDirectoryHash } from '../../src/utils/files';
import { publishExcludePatterns, PUSH_INCOMPLETE_MARKER, INCOMPLETE_PULL_MARKER } from '../../src/core/local-scan';
import { planPush, blockedDirectoryMessage } from '../../src/core/services/push-service';
import { NonInteractivePrompter } from '../../src/core/services/context';

const m = vi.hoisted(() => ({
  getCourse: vi.fn(),
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
  listParts: vi.fn(),
  getPart: vi.fn(),
  listRubrics: vi.fn(),
  verifyDirectory: vi.fn(),
  readRemoteDirectory: vi.fn(),
}));

vi.mock('../../src/api/courses', () => ({ getCourse: m.getCourse, updateCourse: vi.fn() }));
vi.mock('../../src/api/assignments', () => ({
  listAssignments: m.listAssignments,
  getAssignment: m.getAssignment,
  copyAssignment: vi.fn(),
  updateAssignment: vi.fn(),
}));
vi.mock('../../src/api/parts', () => ({ listParts: m.listParts, getPart: m.getPart, updatePart: vi.fn() }));
vi.mock('../../src/api/rubrics', () => ({ listRubrics: m.listRubrics, createRubrics: vi.fn(), updateRubrics: vi.fn() }));
// planPush binds the real verifier; reconcile tests pass their own `verify` spy.
vi.mock('../../src/core/layout-verification', () => ({
  verifyDirectory: m.verifyDirectory, readRemoteDirectory: m.readRemoteDirectory,
}));

const ELITE: RootListing = { rawPages: [['resource/', 'work/']], complete: true };
const CONTAINER: RootListing = { rawPages: [['resource/', 'voc/', 'work/']], complete: true };
const OTHER_HASH = 'a'.repeat(64);

const client = {
  request: vi.fn(async () => { throw new Error('unexpected request'); }),
} as unknown as VocareumClient;

let root: string;
let roots: Record<string, RootListing | Error>;
let lister: ReturnType<typeof vi.fn>;
let resolver: PartLayoutResolver;
let verify: ReturnType<typeof vi.fn>;
/** The hidden-files guard's read: Vocareum holds no dot paths unless a test says so. */
let readRemote: ReturnType<typeof vi.fn>;
let outcomes: Record<string, VerifyOutcome>;
let labtypes: Record<string, string>;

async function writeFiles(rel: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(root, rel, name);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content);
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-recon-layout-')));
  roots = {};
  outcomes = {};
  labtypes = {};
  lister = vi.fn(async (_a: string, p: string) => {
    const r = roots[p];
    if (r === undefined) { throw new Error(`no root fixture for ${p}`); }
    if (r instanceof Error) { throw r; }
    return r;
  });
  resolver = createPartLayoutResolver(lister as unknown as (a: string, p: string) => Promise<RootListing>);
  verify = vi.fn(async (args: { dir: DirectoryType }) => outcomes[args.dir] ?? { verified: true, remotePaths: [] });
  readRemote = vi.fn(async () => ({ ok: true, files: {} }));
  m.readRemoteDirectory.mockResolvedValue({ ok: true, files: {} });
  m.getCourse.mockResolvedValue({ id: 'c1', name: 'Course' });
  m.getAssignment.mockImplementation(async (_c: unknown, _course: string, id: string) => ({ id, name: id, courseid: 'c1' }));
  m.getPart.mockImplementation(async (_c: unknown, _course: string, aid: string, pid: string) => (
    { id: pid, name: 'Old name', seqnum: '0', deleted: '0', assignmentid: aid, courseid: 'c1', labtype: labtypes[pid] ?? 'Vocareum Elite' }
  ));
  m.listRubrics.mockResolvedValue([]);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

interface PartSpec { path: string; partId: string | null; dirs: DirectoryType[]; name?: string }

function makeConfig(
  parts: PartSpec[],
  history: PublishHistory | undefined,
  opts: { architecture?: 'elite' | 'container'; syncSettings?: boolean } = {},
): Config {
  return {
    version: '1.0',
    vocareum: {
      org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com',
      ...(opts.architecture !== undefined ? { architecture: opts.architecture } : {}),
    },
    assignments: [{
      assignment_id: 'a1', name: 'Lab One', path: 'lab1', create_from_template: false,
      parts: parts.map((p): Part => ({
        part_id: p.partId, path: p.path, directories: p.dirs,
        ...(p.name !== undefined ? { name: p.name } : {}),
      }) as Part),
    }] as Assignment[],
    publish_history: history ? [history] : [],
    publish_options: {
      on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false,
      sync_settings: opts.syncSettings ?? false, sync_rubrics: false, exclude_patterns: [],
    },
  } as unknown as Config;
}

function remoteParts(ids: Array<[string, string]>): void {
  m.listAssignments.mockResolvedValue([{ id: 'a1', name: 'Lab One' }]);
  m.listParts.mockResolvedValue(ids.map(([id, seqnum]) => ({ id, seqnum, name: id, deleted: '0', labtype: labtypes[id] })));
}

const key = (part: string, dir: string): string => path.join('lab1', part, dir);

async function localHash(part: string, dir: DirectoryType): Promise<string> {
  return calculateDirectoryHash(path.join(root, key(part, dir)), publishExcludePatterns(makeConfig([], undefined)), { workspaceRoot: root });
}

async function emptyHash(): Promise<string> {
  return calculateDirectoryHash(path.join(root, 'definitely-missing'), [], { workspaceRoot: root });
}

function history(state: Record<string, string>, sources: Record<string, 'push' | 'elite' | 'container'> = {}): PublishHistory {
  return {
    timestamp: '2026-11-01T00:00:00Z', commit_sha: 'x', published_by: 't', status: 'success',
    content_state: state,
    ...(Object.keys(sources).length > 0 ? { content_source: sources } : {}),
  } as PublishHistory;
}

async function run(config: Config, opts: { forceAll?: boolean } = {}): Promise<PartAction[]> {
  const plan = await reconcile(config, client, config.publish_history?.[0], {
    workspaceRoot: root,
    forceAll: opts.forceAll,
    asnlibGuard: { courseAssignments: config.assignments },
    layoutCheck: { resolver, verify: verify as never, readRemote: readRemote as never, pushExcludePatterns: publishExcludePatterns(config) },
  });
  return plan.assignments[0].parts;
}

const listedParts = (): string[] => lister.mock.calls.map((c) => c[1] as string);

// ── resolution and the guard's evidence ──────────────────────────────────────

describe('layout resolution in push planning', () => {
  it('S10: architecture container, root Elite → apiArchitecture container, layoutSource config, no layout listing; guard still lists the part', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'asnlib/g.py': 'v2' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);

    // Nothing changed: no listing at all.
    const same = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['startercode', 'asnlib'], name: 'Old name' }], history(
      { [key('part1', 'startercode')]: await localHash('part1', 'startercode'), [key('part1', 'asnlib')]: await localHash('part1', 'asnlib') },
      { [key('part1', 'startercode')]: 'push', [key('part1', 'asnlib')]: 'push' },
    ), { architecture: 'container', syncSettings: true });
    const [quiet] = await run(same);
    expect(quiet.type).toBe('skip');
    expect(lister).not.toHaveBeenCalled();

    // asnlib changed: only the guard lists the part.
    const changed = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['startercode', 'asnlib'] }], history(
      { [key('part1', 'startercode')]: await localHash('part1', 'startercode'), [key('part1', 'asnlib')]: OTHER_HASH },
      { [key('part1', 'startercode')]: 'push', [key('part1', 'asnlib')]: 'push' },
    ), { architecture: 'container' });
    const [action] = await run(changed);
    expect(action).toMatchObject({ type: 'update', apiArchitecture: 'container', layoutSource: 'config' });
    expect(action.changedDirectories).toEqual(['asnlib']);
    expect(listedParts()).toEqual(['p1']);
    expect(verify).not.toHaveBeenCalled();
  });

  it('S12: two parts → each root listed once; guard for an updated part reuses the listing', async () => {
    await writeFiles('lab1/part1', { 'asnlib/g.py': 'v2' });
    await writeFiles('lab1/part2', { 'asnlib/g.py': 'v3' });
    roots.p1 = ELITE;
    roots.p2 = ELITE;
    remoteParts([['p1', '0'], ['p2', '1']]);
    const config = makeConfig([
      { path: 'part1', partId: 'p1', dirs: ['asnlib'] },
      { path: 'part2', partId: 'p2', dirs: ['asnlib'] },
    ], history(
      { [key('part1', 'asnlib')]: OTHER_HASH, [key('part2', 'asnlib')]: OTHER_HASH },
      { [key('part1', 'asnlib')]: 'push', [key('part2', 'asnlib')]: 'push' },
    ));
    const actions = await run(config);
    expect(actions.map((a) => a.changedDirectories)).toEqual([['asnlib'], ['asnlib']]);
    expect(actions.map((a) => a.layoutSource)).toEqual(['part', 'part']);
    expect(listedParts().sort()).toEqual(['p1', 'p2']);
  });

  it('S13: blank part_id filled by reconcile → that ID listed; stale reordered IDs → L from the upload ID\'s listing even if the guard\'s listing differs', async () => {
    await writeFiles('lab1/part1', { 'asnlib/g.py': 'v2' });
    roots.p9 = CONTAINER;
    remoteParts([['p9', '0']]);
    const blank = makeConfig([{ path: 'part1', partId: null, dirs: ['scripts'] }], history({}));
    const [filled] = await run(blank);
    expect(filled.part.part_id).toBe('p9');
    expect(filled).toMatchObject({ apiArchitecture: 'container', layoutSource: 'part' });
    expect(listedParts()).toEqual(['p9']);

    // part1 maps to remote p1 (seqnum 0) but uploads to its stored p2.
    lister.mockClear();
    resolver = createPartLayoutResolver(lister as unknown as (a: string, p: string) => Promise<RootListing>);
    roots.p1 = CONTAINER;
    roots.p2 = ELITE;
    remoteParts([['p1', '0'], ['p2', '1']]);
    const stale = makeConfig([
      { path: 'part1', partId: 'p2', dirs: ['asnlib'] },
      { path: 'part2', partId: 'p1', dirs: ['asnlib'] },
    ], history(
      { [key('part1', 'asnlib')]: OTHER_HASH, [key('part2', 'asnlib')]: await localHash('part2', 'asnlib') },
      { [key('part1', 'asnlib')]: 'push', [key('part2', 'asnlib')]: 'push' },
    ));
    const [first, second] = await run(stale);
    // L from p2 (Elite); the guard's evidence is p1 (Container) and refuses.
    expect(first).toMatchObject({ apiArchitecture: 'elite', layoutSource: 'part' });
    expect(first.blockedDirectories).toEqual([{ dir: 'asnlib', reason: 'container-asnlib' }]);
    expect(second).toMatchObject({ type: 'skip' });
    expect(listedParts().sort()).toEqual(['p1', 'p2']);

    // Listings fail: the guess uses the upload part's labtype (p2, Elite),
    // not the mapped part's (p1, VM Lab, guessed Container).
    resolver = createPartLayoutResolver(lister as unknown as (a: string, p: string) => Promise<RootListing>);
    roots.p1 = new Error('down');
    roots.p2 = new Error('down');
    labtypes.p1 = 'VM Lab';
    labtypes.p2 = 'Vocareum Elite';
    remoteParts([['p1', '0'], ['p2', '1']]);
    const spy = vi.spyOn(resolver, 'resolve');
    const [g1, g2] = await run(makeConfig([
      { path: 'part1', partId: 'p2', dirs: ['scripts'], name: 'Old name' },
      { path: 'part2', partId: 'p1', dirs: ['scripts'], name: 'Old name' },
    ], history({}), { syncSettings: true }));
    expect(spy.mock.calls.map((c) => [c[0].partId, c[0].labtype])).toEqual([['p2', 'Vocareum Elite'], ['p1', 'VM Lab']]);
    expect(g1).toMatchObject({ layoutSource: 'unproven', apiArchitecture: 'elite' });
    expect(g2).toMatchObject({ layoutSource: 'unproven', apiArchitecture: 'container' });
  });

  it('S52: blank labtype, root Elite → apiArchitecture elite', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo' });
    labtypes.p1 = '';
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    const config = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts'], name: 'New name' }], history({}), { syncSettings: true });
    const [action] = await run(config);
    expect(action).toMatchObject({ apiArchitecture: 'elite', layoutSource: 'part' });
  });
});

// ── the verification gate ─────────────────────────────────────────────────────

describe('verification gate', () => {
  it('S14 (planning): legacy /voc empty hash, root Elite, scripts edited, verify → mismatch → refused; settings change still planned', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1', 'startercode/a.py': '1' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    outcomes.scripts = { verified: false, check: 'mismatch', reason: 'hashes differ' };
    const config = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts', 'startercode'], name: 'New name' }], history({
      [key('part1', 'scripts')]: await emptyHash(),
      [key('part1', 'startercode')]: await localHash('part1', 'startercode'),
    }), { syncSettings: true });
    const [action] = await run(config);

    expect(action.blockedDirectories).toEqual([
      { dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'hashes differ' },
    ]);
    expect(action.changedDirectories).toBeUndefined();
    expect(action.dirHashes ?? {}).not.toHaveProperty('scripts');
    expect(action.metadataChanged).toBe(true);
    expect(action.type).toBe('update');
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0][0]).toMatchObject({
      assignmentId: 'a1', partId: 'p1', dir: 'scripts', storedHash: await emptyHash(),
      layout: { source: 'part', architecture: 'elite' },
    });
  });

  it('a file saved while the gate verifies another directory does not turn an unverified directory into an upload', async () => {
    await writeFiles('lab1/part1', { 'scripts/.keep-me': '', 'startercode/a.py': '1' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    // scripts: untrusted legacy hash equal to the local copy, so the gate skips it.
    // startercode: untrusted and edited, so the gate verifies it, and the user saves
    // scripts/run.sh during that check.
    const state = {
      [key('part1', 'scripts')]: await localHash('part1', 'scripts'),
      [key('part1', 'startercode')]: OTHER_HASH,
    };
    verify.mockImplementation(async (args: { dir: DirectoryType }) => {
      if (args.dir === 'startercode') { await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1' }); }
      return { verified: true, remotePaths: [] };
    });
    const [action] = await run(makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts', 'startercode'] }], history(state)));
    expect(verify.mock.calls.map((c) => (c[0] as { dir: string }).dir)).toEqual(['startercode']);
    expect(action.changedDirectories).toEqual(['startercode']);
    expect(action.dirHashes?.scripts).toBe(state[key('part1', 'scripts')]);
  });

  it('S16: root listing fails, scripts edited → refused layout-unknown, verify not called; unchanged dirs → no block', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1', 'startercode/a.py': '1' });
    roots.p1 = new Error('VOCAREUM-ERROR: heavy traffic');
    remoteParts([['p1', '0']]);
    const state = {
      [key('part1', 'scripts')]: OTHER_HASH,
      [key('part1', 'startercode')]: await localHash('part1', 'startercode'),
    };
    const [action] = await run(makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts', 'startercode'] }], history(state)));
    expect(action.blockedDirectories).toHaveLength(1);
    expect(action.blockedDirectories?.[0]).toMatchObject({ dir: 'scripts', reason: 'layout-unverified', check: 'layout-unknown' });
    expect(action.blockedDirectories?.[0].detail).toContain('the course root listing failed');
    expect(action.layoutSource).toBe('unproven');
    expect(verify).not.toHaveBeenCalled();

    // Nothing would upload: no block, nothing planned.
    state[key('part1', 'scripts')] = await localHash('part1', 'scripts');
    const [quiet] = await run(makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts', 'startercode'] }], history(state)));
    expect(quiet.type).toBe('skip');
    expect(quiet.blockedDirectories).toBeUndefined();
    expect(verify).not.toHaveBeenCalled();
  });

  it('S17: legacy /voc hash then architecture elite added → verify called with layout config/elite; mismatch → refused', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1' });
    remoteParts([['p1', '0']]);
    outcomes.scripts = { verified: false, check: 'mismatch', reason: 'differs' };
    const config = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts'] }], history(
      { [key('part1', 'scripts')]: OTHER_HASH }, { [key('part1', 'scripts')]: 'container' },
    ), { architecture: 'elite' });
    const [action] = await run(config);
    expect(verify.mock.calls[0][0]).toMatchObject({ dir: 'scripts', layout: { source: 'config', architecture: 'elite' } });
    expect(action.blockedDirectories).toEqual([{ dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'differs' }]);
    expect(lister).not.toHaveBeenCalled();
  });

  it('S18 (planning): source-less push-incomplete, local edited → refused mismatch without verify; source push → planned, no verify; "abc" → refused', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    const dirs: DirectoryType[] = ['scripts'];

    const [legacy] = await run(makeConfig([{ path: 'part1', partId: 'p1', dirs }], history({ [key('part1', 'scripts')]: PUSH_INCOMPLETE_MARKER })));
    expect(legacy.blockedDirectories).toEqual([{ dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'nothing to compare' }]);
    expect(legacy.changedDirectories).toBeUndefined();

    const [owned] = await run(makeConfig([{ path: 'part1', partId: 'p1', dirs }], history(
      { [key('part1', 'scripts')]: PUSH_INCOMPLETE_MARKER }, { [key('part1', 'scripts')]: 'push' },
    )));
    expect(owned.changedDirectories).toEqual(['scripts']);
    expect(owned.blockedDirectories).toBeUndefined();

    const [junk] = await run(makeConfig([{ path: 'part1', partId: 'p1', dirs }], history({ [key('part1', 'scripts')]: 'abc' })));
    expect(junk.blockedDirectories).toEqual([{ dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'nothing to compare' }]);
    expect(verify).not.toHaveBeenCalled();
  });

  it('S20 (push half): architecture elite, /resource/scripts absent → verify returns mismatch → refused', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1' });
    remoteParts([['p1', '0']]);
    outcomes.scripts = { verified: false, check: 'mismatch', reason: 'scripts is absent on Vocareum' };
    const [action] = await run(makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts'] }], history(
      { [key('part1', 'scripts')]: OTHER_HASH },
    ), { architecture: 'elite' }));
    expect(action.blockedDirectories).toEqual([
      { dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'scripts is absent on Vocareum' },
    ]);
    expect(action.changedDirectories).toBeUndefined();
  });

  it('S22: --force-all with an untrusted unchanged dir → verify called; mismatch → refused', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1', 'startercode/a.py': '1' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    outcomes.scripts = { verified: false, check: 'mismatch', reason: 'differs' };
    const config = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts', 'startercode'] }], history(
      { [key('part1', 'scripts')]: await localHash('part1', 'scripts'), [key('part1', 'startercode')]: await localHash('part1', 'startercode') },
      { [key('part1', 'startercode')]: 'push' },
    ));
    const [action] = await run(config, { forceAll: true });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0][0]).toMatchObject({ dir: 'scripts' });
    expect(action.blockedDirectories).toEqual([{ dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'differs' }]);
    expect(action.changedDirectories).toEqual(['startercode']);
  });

  it('S25a: legacy docs empty hash, root Elite, docs edited → refused', async () => {
    await writeFiles('lab1/part1', { 'docs/readme.md': '# hi' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    outcomes.docs = { verified: false, check: 'mismatch', reason: 'docs is absent' };
    const [action] = await run(makeConfig([{ path: 'part1', partId: 'p1', dirs: ['docs'] }], history({ [key('part1', 'docs')]: await emptyHash() })));
    expect(verify.mock.calls[0][0]).toMatchObject({ dir: 'docs', layout: { source: 'part', architecture: 'elite' } });
    expect(action.blockedDirectories).toEqual([{ dir: 'docs', reason: 'layout-unverified', check: 'mismatch', detail: 'docs is absent' }]);
  });

  it('S25b: legacy asnlib hash, root listing overloads, asnlib edited → guard refuses (container-asnlib); stored hash untouched by planning', async () => {
    await writeFiles('lab1/part1', { 'asnlib/g.py': 'v2' });
    roots.p1 = new Error('VOCAREUM-ERROR: heavy traffic');
    remoteParts([['p1', '0']]);
    const h = history({ [key('part1', 'asnlib')]: OTHER_HASH });
    const before = JSON.parse(JSON.stringify(h)) as PublishHistory;
    const [action] = await run(makeConfig([{ path: 'part1', partId: 'p1', dirs: ['asnlib'] }], h));
    expect(action.blockedDirectories).toEqual([{ dir: 'asnlib', reason: 'container-asnlib' }]);
    expect(action.asnlibRefusal).toMatch(/the course root listing failed/);
    expect(verify).not.toHaveBeenCalled();
    expect(h).toEqual(before);
    expect(listedParts()).toEqual(['p1']);
  });

  it('S49 (planning): verify zip failure for scripts → scripts refused, startercode verified and planned', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1', 'startercode/a.py': '1' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    outcomes.scripts = { verified: false, check: 'zip', reason: 'listing failed' };
    const config = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts', 'startercode'] }], history({
      [key('part1', 'scripts')]: OTHER_HASH, [key('part1', 'startercode')]: OTHER_HASH,
    }));
    const [action] = await run(config);
    expect(verify.mock.calls.map((c) => (c[0] as { dir: string }).dir)).toEqual(['scripts', 'startercode']);
    // One zip state for the part, shared by both reads.
    expect(verify.mock.calls[0][0].zipState).toBe(verify.mock.calls[1][0].zipState);
    expect(action.blockedDirectories).toEqual([{ dir: 'scripts', reason: 'layout-unverified', check: 'zip', detail: 'listing failed' }]);
    expect(action.changedDirectories).toEqual(['startercode']);
    expect(action.dirHashes).toEqual({ startercode: await localHash('part1', 'startercode') });
  });

  it('S49 (planning): verify throws for scripts → scripts refused (zip), startercode verified and planned, settings change still planned', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1', 'startercode/a.py': '1' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    verify.mockImplementation(async (args: { dir: DirectoryType }) => {
      if (args.dir === 'scripts') { throw new Error('socket hang up https://bucket.s3.amazonaws.com/x?X-Amz-Signature=abc123'); }
      return { verified: true, remotePaths: [] };
    });
    const config = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts', 'startercode'], name: 'New name' }], history({
      [key('part1', 'scripts')]: OTHER_HASH, [key('part1', 'startercode')]: OTHER_HASH,
    }), { syncSettings: true });
    const plan = await reconcile(config, client, config.publish_history?.[0], {
      workspaceRoot: root, asnlibGuard: { courseAssignments: config.assignments },
      layoutCheck: { resolver, verify: verify as never, readRemote: readRemote as never, pushExcludePatterns: publishExcludePatterns(config) },
    });
    expect(plan.assignments[0].type).toBe('update');
    const [action] = plan.assignments[0].parts;
    expect(action.blockedDirectories).toHaveLength(1);
    expect(action.blockedDirectories?.[0]).toMatchObject({ dir: 'scripts', reason: 'layout-unverified', check: 'zip' });
    expect(action.blockedDirectories?.[0].detail).toContain('socket hang up');
    expect(action.blockedDirectories?.[0].detail).not.toContain('abc123');
    expect(action.changedDirectories).toEqual(['startercode']);
    expect(action.metadataChanged).toBe(true);
  });

  it('Review Focus 2: content_source push on an incomplete-pull key → still blocked incomplete-pull', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    const [action] = await run(makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts'] }], history(
      { [key('part1', 'scripts')]: INCOMPLETE_PULL_MARKER }, { [key('part1', 'scripts')]: 'push' },
    )));
    expect(action.blockedDirectories).toEqual([{ dir: 'scripts', reason: 'incomplete-pull' }]);
    expect(verify).not.toHaveBeenCalled();
  });

  it('create: layout from config or the guess, no listing, no verify', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1' });
    m.listAssignments.mockResolvedValue([]);
    const make = (arch?: 'elite' | 'container'): Config => {
      const c = makeConfig([{ path: 'part1', partId: null, dirs: ['scripts'] }], history({ [key('part1', 'scripts')]: OTHER_HASH }),
        arch !== undefined ? { architecture: arch } : {});
      c.assignments[0].assignment_id = null;
      c.assignments[0].create_from_template = true;
      return c;
    };
    const [guessed] = await run(make());
    expect(guessed).toMatchObject({ type: 'create', layoutSource: 'unproven', apiArchitecture: 'container', changedDirectories: ['scripts'] });
    const [configured] = await run(make('elite'));
    expect(configured).toMatchObject({ type: 'create', layoutSource: 'config', apiArchitecture: 'elite' });
    expect(lister).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });
});

// ── planPush wiring ───────────────────────────────────────────────────────────

describe('planPush layout wiring', () => {
  async function plan(config: Config, req: Record<string, unknown>, partLayouts: PartLayoutResolver): Promise<ServiceEvent[]> {
    await fs.writeFile(path.join(root, 'vocareum.yaml'), 'placeholder: true\n');
    const events: ServiceEvent[] = [];
    await planPush({
      persistedConfig: config, effectiveConfig: config, configPath: path.join(root, 'vocareum.yaml'),
      workspaceRoot: root, events: { emit: (e: ServiceEvent) => { events.push(e); } },
      prompter: new NonInteractivePrompter(), client, partLayouts,
    }, { nonInteractive: true, ...req });
    return events;
  }

  it('Review Focus 4: --assignment A --part p1 → resolver.resolve called for p1 only', async () => {
    roots.p1 = ELITE;
    roots.p2 = ELITE;
    remoteParts([['p1', '0'], ['p2', '1']]);
    const config = makeConfig([
      { path: 'part1', partId: 'p1', dirs: ['scripts'] },
      { path: 'part2', partId: 'p2', dirs: ['scripts'] },
    ], undefined);
    const spy = vi.spyOn(resolver, 'resolve');
    // A single part filtered: mapParts needs the remote to match the filter.
    m.listParts.mockResolvedValue([{ id: 'p1', seqnum: '0', name: 'p1', deleted: '0' }]);
    await plan(config, { assignment: 'lab1', part: 'part1' }, resolver);
    expect(spy.mock.calls.map((c) => c[0].partId)).toEqual(['p1']);
  });

  it('planPush binds verify to the client, course, events, VOCAREUM_ZIP_TIMEOUT_MS and the push exclude patterns', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    m.verifyDirectory.mockResolvedValue({ verified: false, check: 'mismatch', reason: 'differs' });
    const config = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts'] }], history({ [key('part1', 'scripts')]: OTHER_HASH }));
    (config.publish_options as { exclude_patterns: string[] }).exclude_patterns = ['*.log'];
    vi.stubEnv('VOCAREUM_ZIP_TIMEOUT_MS', '5000');
    vi.stubEnv('VOCAREUM_PULL_ZIP', 'off');
    try {
      const events = await plan(config, {}, resolver);
      expect(m.verifyDirectory).toHaveBeenCalledTimes(1);
      const args = m.verifyDirectory.mock.calls[0][0] as Record<string, unknown>;
      expect(args).toMatchObject({ client, courseId: 'c1', partId: 'p1', dir: 'scripts', timeoutMs: 5000, storedHash: OTHER_HASH });
      expect(args.pushExcludePatterns).toEqual(publishExcludePatterns(config));
      expect(args.pushExcludePatterns).toContain('*.log');
      // The plan lists the block before any prompt.
      expect(events.some((e) => e.level === 'warn' && /^Blocked \(layout-unverified\): Not pushing .*does not match/.test(e.message ?? ''))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('planPush binds the hidden-files guard read to the client, course, events and VOCAREUM_ZIP_TIMEOUT_MS', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1' });
    roots.p1 = ELITE;
    remoteParts([['p1', '0']]);
    const config = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts'] }], undefined);
    vi.stubEnv('VOCAREUM_ZIP_TIMEOUT_MS', '5000');
    try {
      await plan(config, {}, resolver);
      expect(m.verifyDirectory).not.toHaveBeenCalled();
      expect(m.readRemoteDirectory).toHaveBeenCalledTimes(1);
      const args = m.readRemoteDirectory.mock.calls[0][0] as Record<string, unknown>;
      expect(args).toMatchObject({
        client, courseId: 'c1', assignmentId: 'a1', partId: 'p1', dir: 'scripts', timeoutMs: 5000,
        layout: { source: 'part', architecture: 'elite' },
      });
      expect(args.events).toBeDefined();
      expect(args.zipState).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('VOCAREUM_PULL_ZIP=garbage does not fail push planning (verification ignores it)', async () => {
    remoteParts([['p1', '0']]);
    roots.p1 = ELITE;
    const config = makeConfig([{ path: 'part1', partId: 'p1', dirs: ['scripts'] }], undefined);
    vi.stubEnv('VOCAREUM_PULL_ZIP', 'garbage');
    try {
      await expect(plan(config, {}, resolver)).resolves.toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('Review Focus 5: three failing roots → one layout_unproven event listing three parts', async () => {
    for (const p of ['p1', 'p2', 'p3']) { roots[p] = new Error('VOCAREUM-ERROR: heavy traffic'); }
    remoteParts([['p1', '0'], ['p2', '1'], ['p3', '2']]);
    const config = makeConfig([
      { path: 'part1', partId: 'p1', dirs: ['scripts'] },
      { path: 'part2', partId: 'p2', dirs: ['scripts'] },
      { path: 'part3', partId: 'p3', dirs: ['scripts'] },
    ], undefined);
    const events = await plan(config, {}, resolver);
    const unproven = events.filter((e) => e.code === 'layout_unproven');
    expect(unproven).toHaveLength(1);
    expect((unproven[0].data as { parts: unknown[] }).parts).toHaveLength(3);
  });
});

// ── messages ──────────────────────────────────────────────────────────────────

describe('layout-unverified messages', () => {
  const assignment = { path: 'lab1', name: 'Lab One' };
  const partAction = { part: { path: 'part1' } as Part };
  const k = path.join('lab1', 'part1', 'scripts');

  it('not verified (mismatch)', () => {
    expect(blockedDirectoryMessage(assignment, partAction, { dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'x' })).toBe(
      `Not pushing ${k}: Vocareum's copy does not match what vocgit last recorded for it (key \`${k}\`). ` +
      'Uploading would replace Vocareum\'s copy and delete files that are only there. ' +
      'Run `vocgit pull --content --assignment Lab One` and review the differences first.',
    );
  });

  const mismatchBase =
    `Not pushing ${k}: Vocareum's copy does not match what vocgit last recorded for it (key \`${k}\`). ` +
    'Uploading would replace Vocareum\'s copy and delete files that are only there. ' +
    'Run `vocgit pull --content --assignment Lab One` and review the differences first.';

  it('final review M2: mismatch, detail absent → says pull cannot record it either and what to fix', () => {
    expect(blockedDirectoryMessage(assignment, partAction, { dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'absent' })).toBe(
      mismatchBase +
      ' Vocareum reports this directory absent for this part, so pull cannot record it either: if the part does not have it, ' +
      'remove it from this part\'s `directories` in vocareum.yaml; if it should, check `vocareum.architecture`.',
    );
  });

  it('final review M2: mismatch, detail nothing to compare → says no hash was recorded by a push or a complete read', () => {
    expect(blockedDirectoryMessage(assignment, partAction, { dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'nothing to compare' })).toBe(
      mismatchBase + ' vocgit has no hash for it that a push or a complete read recorded.',
    );
  });

  it('layout unknown', () => {
    expect(blockedDirectoryMessage(assignment, partAction, { dir: 'scripts', reason: 'layout-unverified', check: 'layout-unknown', detail: 'the course root listing failed: boom' })).toBe(
      `Not pushing ${k}: vocgit could not list this part's workspace (the course root listing failed: boom), ` +
      'so it cannot check the directory before replacing it. Retry, or set `vocareum.architecture`.',
    );
  });

  it('not read from the disk (zip)', () => {
    expect(blockedDirectoryMessage(assignment, partAction, { dir: 'scripts', reason: 'layout-unverified', check: 'zip', detail: 'a file had to be downloaded one at a time' })).toBe(
      `Not pushing ${k}: vocgit could not read Vocareum's copy of it as a zip (a file had to be downloaded one at a time), ` +
      'so it cannot check the directory before replacing it. Retry later; if it keeps failing, see ' +
      '\'Layout check after upgrading\' in the README.',
    );
  });
});
