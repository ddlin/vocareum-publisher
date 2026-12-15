/**
 * Push follows symlinks (issue #34): planning refuses unsafe links per
 * directory and reports followed links (spec R1-R6; scenarios S1, S3, S4, S8,
 * S12, S14, S15, S18). The push-level tests run planPush -> a confirm-prompt
 * stand-in -> executePush, so warnings can be ordered against the prompt.
 *
 * Change detection and the reconciler run against real temp trees; the API
 * modules are faked, and the root lister and `verify` are spies.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Config, PublishHistory, Assignment, DirectoryType, Part } from '../../src/types/config';
import type { VocareumClient } from '../../src/api/client';
import type { PartAction } from '../../src/types/state';
import type { RootListing } from '../../src/core/course-architecture';
import type { VerifyOutcome } from '../../src/core/layout-verification';
import { reconcile } from '../../src/core/reconciler';
import { createPartLayoutResolver, type PartLayoutResolver } from '../../src/core/part-layout';
import { calculateDirectoryHash, hashFileMap } from '../../src/utils/files';
import { detectChangedDirectories, publishExcludePatterns, PUSH_INCOMPLETE_MARKER } from '../../src/core/local-scan';
import { DIAGNOSTIC_SEVERITY, DIRECTORY_BLOCKED_REASONS } from '../../src/core/diagnostics';
import { ENVELOPE_SCHEMA_VERSION } from '../../src/core/report';
import type { ServiceEvent } from '../../src/core/services/event-sink';
import type { PushPlan, PushRequest } from '../../src/core/services/types';
import type { PublishResult } from '../../src/types/state';
import type { LockedSession } from '../../src/core/session';
import { DEFAULT_FOLLOW_LIMITS, type SymlinkRefusalCase } from '../../src/utils/upload-tree';
import { NonInteractivePrompter } from '../../src/core/services/context';
import { planPush, executePush, blockedDirectoryMessage } from '../../src/core/services/push-service';
import { listFiles } from '../../src/api/content';
import { detectContentDrift, applyPull, inspectPull } from '../../src/core/services/pull-service';
import type { HashRefresh, PullInspection, PullResolver } from '../../src/core/services/pull-service';
import type { PullContext } from '../../src/core/services/context';
import { pullResultToOutcome } from '../../src/commands/pull';
import { uploadMapPaths } from '../../src/core/hidden-guard';

const m = vi.hoisted(() => ({
  getCourse: vi.fn(),
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
  copyAssignment: vi.fn(),
  listParts: vi.fn(),
  getPart: vi.fn(),
  listRubrics: vi.fn(),
  uploadContent: vi.fn(),
  downloadContent: vi.fn(),
}));

vi.mock('../../src/api/courses', () => ({ getCourse: m.getCourse, updateCourse: vi.fn() }));
vi.mock('../../src/api/assignments', () => ({
  listAssignments: m.listAssignments,
  getAssignment: m.getAssignment,
  copyAssignment: m.copyAssignment,
  updateAssignment: vi.fn(),
}));
vi.mock('../../src/api/parts', () => ({ listParts: m.listParts, getPart: m.getPart, updatePart: vi.fn() }));
vi.mock('../../src/api/rubrics', () => ({ listRubrics: m.listRubrics, createRubrics: vi.fn(), updateRubrics: vi.fn() }));
vi.mock('../../src/api/content', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/api/content')>()),
  uploadContent: m.uploadContent,
  downloadContent: m.downloadContent,
  listFiles: vi.fn().mockResolvedValue([]),
  probeRemoteDirectory: vi.fn().mockResolvedValue('absent'),
}));
vi.mock('../../src/utils/git', () => ({
  commitChanges: vi.fn(),
  getCommitSha: vi.fn().mockResolvedValue('abc123'),
  getGitUserName: vi.fn().mockResolvedValue('tester'),
}));

const ELITE: RootListing = { rawPages: [['resource/', 'work/']], complete: true };
const OTHER_HASH = 'a'.repeat(64);

const client = {
  request: vi.fn(async () => { throw new Error('unexpected request'); }),
} as unknown as VocareumClient;

let root: string;
let outside: string;
let lister: ReturnType<typeof vi.fn>;
let resolver: PartLayoutResolver;
let verify: ReturnType<typeof vi.fn>;
let readRemote: ReturnType<typeof vi.fn>;
let outcomes: Record<string, VerifyOutcome>;
let uploads: Array<{ partId: string; dir: string; files: Record<string, Buffer> }>;

async function writeFiles(rel: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(root, rel, name);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content);
  }
}

/** `link` (workspace-relative) → `target` (relative to the link's folder, or absolute). */
async function link(target: string, rel: string): Promise<void> {
  const p = path.join(root, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.symlink(target, p);
}

beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-follow-')));
  outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-follow-out-')));
  await fs.writeFile(path.join(outside, 'id_rsa'), 'secret');
  outcomes = {};
  lister = vi.fn(async () => ELITE);
  resolver = createPartLayoutResolver(lister as unknown as (a: string, p: string) => Promise<RootListing>);
  verify = vi.fn(async (args: { dir: DirectoryType }) => outcomes[args.dir] ?? { verified: true, remotePaths: [] });
  readRemote = vi.fn(async () => ({ ok: true, files: {} }));
  m.getCourse.mockResolvedValue({ id: 'c1', name: 'Course' });
  m.getAssignment.mockImplementation(async (_c: unknown, _course: string, id: string) => ({ id, name: id, courseid: 'c1' }));
  m.listAssignments.mockResolvedValue([{ id: 'a1', name: 'Lab One' }]);
  m.listParts.mockResolvedValue([{ id: 'p1', seqnum: '0', name: 'p1', deleted: '0', labtype: 'Vocareum Elite' }]);
  m.listRubrics.mockResolvedValue([]);
  uploads = [];
  // Vocareum's copy is empty: the hidden-files guard passes every directory.
  m.downloadContent.mockResolvedValue({});
  m.uploadContent.mockImplementation(async (
    _c: unknown, _course: string, _a: string, partId: string, dir: string, files: Record<string, Buffer>,
  ) => {
    uploads.push({ partId, dir, files });
    return { succeeded: Object.keys(files), failed: [], directoryHash: '' };
  });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

const DIRS: DirectoryType[] = ['startercode', 'scripts'];

function makeConfig(
  history: PublishHistory | undefined,
  opts: { create?: boolean; dirs?: DirectoryType[]; parts?: string[] } = {},
): Config {
  return {
    version: '1.0',
    vocareum: { org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com', architecture: 'elite' },
    assignments: [{
      assignment_id: opts.create === true ? null : 'a1',
      name: 'Lab One', path: 'lab1', create_from_template: opts.create === true,
      ...(opts.create === true ? { template_id: 't1' } : {}),
      parts: (opts.parts ?? ['part1']).map((partPath, i) => ({
        part_id: opts.create === true ? null : `p${i + 1}`, path: partPath, directories: opts.dirs ?? DIRS,
      }) as Part),
    }] as Assignment[],
    publish_history: history ? [history] : [],
    publish_options: {
      on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false,
      sync_settings: false, sync_rubrics: false, exclude_patterns: [],
    },
  } as unknown as Config;
}

const key = (dir: string, part = 'part1'): string => path.join('lab1', part, dir);
const excludes = publishExcludePatterns(makeConfig(undefined));

async function localHash(dir: DirectoryType): Promise<string> {
  return calculateDirectoryHash(path.join(root, key(dir)), excludes, { workspaceRoot: root, assignmentPath: 'lab1' });
}

/** `source: 'none'` stores no provenance, so every hash is untrusted and gated. */
function history(state: Record<string, string>, source: 'push' | 'elite' | 'none' = 'push'): PublishHistory {
  const sources = source === 'none' ? undefined : Object.fromEntries(Object.keys(state).map((k) => [k, source]));
  return {
    timestamp: '2026-11-01T00:00:00Z', commit_sha: 'x', published_by: 't', status: 'success',
    content_state: state,
    ...(sources !== undefined ? { content_source: sources } : {}),
  } as PublishHistory;
}

async function runPlan(config: Config, opts: { configPath?: string } = {}): Promise<Awaited<ReturnType<typeof reconcile>>> {
  return reconcile(config, client, config.publish_history?.[0], {
    workspaceRoot: root,
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
    asnlibGuard: { courseAssignments: config.assignments },
    layoutCheck: { resolver, verify: verify as never, readRemote: readRemote as never, pushExcludePatterns: excludes },
  });
}

async function run(config: Config, opts: { configPath?: string } = {}): Promise<PartAction[]> {
  return (await runPlan(config, opts)).assignments[0].parts;
}

describe('push planning refuses unsafe symlinks per directory', () => {
  it('S3 (plan): outside link refuses only its directory; scripts still changed', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    await link(path.join(outside, 'id_rsa'), 'lab1/part1/startercode/key');
    const [action] = await run(makeConfig(history({ [key('startercode')]: OTHER_HASH, [key('scripts')]: OTHER_HASH })));
    expect(action.type).toBe('update');
    expect(action.blockedDirectories).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'outside: key' }]);
    expect(action.changedDirectories).toEqual(['scripts']);
    expect(action.dirHashes).not.toHaveProperty('startercode');

    // A two-hop chain that leaves the workspace at its second hop.
    await fs.rm(path.join(root, 'lab1/part1/startercode/key'));
    await link(path.join(outside, 'id_rsa'), 'hop2');
    await link('../../../hop2', 'lab1/part1/startercode/hop');
    const [again] = await run(makeConfig(history({ [key('startercode')]: OTHER_HASH, [key('scripts')]: OTHER_HASH })));
    expect(again.blockedDirectories).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'outside: hop' }]);
    expect(again.changedDirectories).toEqual(['scripts']);
  });

  it('S8: unchanged directory with a newly added refused link is reported blocked', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    const state = { [key('startercode')]: await localHash('startercode'), [key('scripts')]: await localHash('scripts') };
    await link('does-not-exist', 'lab1/part1/startercode/b');
    const [action] = await run(makeConfig(history(state)));
    expect(action.type).toBe('update');
    expect(action.blockedDirectories).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'broken: b' }]);
    expect(action.changedDirectories).toBeUndefined();
    expect(action.dirHashes ?? {}).not.toHaveProperty('startercode');
    expect(action.followedLinks).toBeUndefined();
  });

  it('S12 trusted: nested link changes the hash → directory changed, followed reported', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    const state = { [key('startercode')]: await localHash('startercode') };
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
    const [action] = await run(makeConfig(history(state), { dirs: ['startercode'] }));
    expect(action.changedDirectories).toEqual(['startercode']);
    expect(action.dirHashes?.startercode).toBe(await localHash('startercode'));
    expect(action.dirHashes?.startercode).not.toBe(state[key('startercode')]);
    expect(action.followedLinks).toEqual({ startercode: [{ path: 'data.csv', target: 'shared/data.csv' }] });
    expect(verify).not.toHaveBeenCalled();
  });

  it('S12 untrusted, Vocareum matches old hash → gate verifies, directory changed', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    const old = await localHash('startercode');
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
    const [action] = await run(makeConfig(history({ [key('startercode')]: old }, 'none'), { dirs: ['startercode'] }));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0][0]).toMatchObject({ dir: 'startercode', storedHash: old });
    expect(action.changedDirectories).toEqual(['startercode']);
    expect(action.blockedDirectories).toBeUndefined();
    // The gate's walk is reused, followed links included.
    expect(action.followedLinks).toEqual({ startercode: [{ path: 'data.csv', target: 'shared/data.csv' }] });
  });

  it('S12 untrusted, mismatch → layout-unverified', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    const old = await localHash('startercode');
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
    outcomes.startercode = { verified: false, check: 'mismatch', reason: 'hashes differ' };
    const [action] = await run(makeConfig(history({ [key('startercode')]: old }, 'none'), { dirs: ['startercode'] }));
    expect(action.blockedDirectories).toEqual([
      { dir: 'startercode', reason: 'layout-unverified', check: 'mismatch', detail: 'hashes differ' },
    ]);
    expect(action.changedDirectories).toBeUndefined();
    expect(action.followedLinks).toBeUndefined();
  });

  it('the gate refuses an untrusted directory with an unsafe link as symlink, without verifying it', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await link(path.join(outside, 'id_rsa'), 'lab1/part1/startercode/key');
    const [action] = await run(makeConfig(history({ [key('startercode')]: OTHER_HASH }, 'none'), { dirs: ['startercode'] }));
    expect(verify).not.toHaveBeenCalled();
    expect(action.blockedDirectories).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'outside: key' }]);
  });

  it('S14 (reconcile): create action carries followedLinks and a symlink block before planPush runs', async () => {
    m.listAssignments.mockResolvedValue([]);
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
    await link(path.join(outside, 'id_rsa'), 'lab1/part1/scripts/key');
    const [action] = await run(makeConfig(undefined, { create: true }));
    expect(action.type).toBe('create');
    expect(action.changedDirectories).toEqual(['startercode']);
    expect(action.blockedDirectories).toEqual([{ dir: 'scripts', reason: 'symlink', detail: 'outside: key' }]);
    expect(action.dirHashes).toEqual({ startercode: await localHash('startercode') });
    expect(action.followedLinks).toEqual({ startercode: [{ path: 'data.csv', target: 'shared/data.csv' }] });
  });

  it('S15: synced dir pointing outside the workspace → per-directory outside, other directories of the part proceed', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo' });
    await fs.mkdir(path.join(outside, 'sc'));
    await fs.writeFile(path.join(outside, 'sc', 'a.py'), 'secret');
    await link(path.join(outside, 'sc'), 'lab1/part1/startercode');
    const [action] = await run(makeConfig(history({ [key('startercode')]: OTHER_HASH, [key('scripts')]: OTHER_HASH })));
    expect(action.type).toBe('update');
    expect(action.blockedDirectories).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'outside: .' }]);
    expect(action.changedDirectories).toEqual(['scripts']);

    // Untrusted: the gate takes the same per-directory refusal, not an assignment error.
    const [gated] = await run(makeConfig(history({ [key('startercode')]: OTHER_HASH, [key('scripts')]: OTHER_HASH }, 'none')));
    expect(gated.blockedDirectories).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'outside: .' }]);
    expect(gated.changedDirectories).toEqual(['scripts']);
  });

  describe('S15: part path linked outside the workspace → each directory refused outside, other part proceeds', () => {
    const twoParts = async (): Promise<void> => {
      m.listParts.mockResolvedValue([
        { id: 'p1', seqnum: '0', name: 'p1', deleted: '0', labtype: 'Vocareum Elite' },
        { id: 'p2', seqnum: '1', name: 'p2', deleted: '0', labtype: 'Vocareum Elite' },
      ]);
      await fs.mkdir(path.join(outside, 'part1', 'startercode'), { recursive: true });
      await fs.writeFile(path.join(outside, 'part1', 'startercode', 'a.py'), 'secret');
      await link(path.join(outside, 'part1'), 'lab1/part1');
      await writeFiles('lab1/part2', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    };
    const outsideBlocks = [
      { dir: 'startercode', reason: 'symlink', detail: 'outside: .' },
      { dir: 'scripts', reason: 'symlink', detail: 'outside: .' },
    ];
    const state = (): Record<string, string> => Object.fromEntries(
      ['part1', 'part2'].flatMap((p) => DIRS.map((d) => [key(d, p), OTHER_HASH])),
    );

    for (const source of ['push', 'none'] as const) {
      it(`update (${source === 'push' ? 'trusted' : 'gated'})`, async () => {
        await twoParts();
        const plan = await runPlan(makeConfig(history(state(), source), { parts: ['part1', 'part2'] }));
        expect(plan.assignments[0].type).toBe('update');
        const [p1, p2] = plan.assignments[0].parts;
        expect(p1.blockedDirectories).toEqual(outsideBlocks);
        expect(p1.changedDirectories).toBeUndefined();
        expect(p1.dirHashes ?? {}).toEqual({});
        expect(p2.changedDirectories).toEqual(DIRS);
        expect(p2.blockedDirectories).toBeUndefined();
        // Only the part inside the workspace is ever verified.
        expect(verify.mock.calls.every((c) => (c[0] as { partId: string }).partId === 'p2')).toBe(true);
      });
    }

    it('create', async () => {
      m.listAssignments.mockResolvedValue([]);
      await twoParts();
      const plan = await runPlan(makeConfig(undefined, { create: true, parts: ['part1', 'part2'] }));
      expect(plan.assignments[0].type).toBe('create');
      const [p1, p2] = plan.assignments[0].parts;
      expect(p1.blockedDirectories).toEqual(outsideBlocks);
      expect(p1.changedDirectories).toEqual([]);
      expect(p1.dirHashes).toBeUndefined();
      expect(p2.changedDirectories).toEqual(DIRS);
      expect(Object.keys(p2.dirHashes ?? {})).toEqual(DIRS);
    });

    it('a linked assignment directory out of the workspace is judged the same way', async () => {
      await fs.mkdir(path.join(outside, 'lab', 'part1', 'scripts'), { recursive: true });
      await fs.writeFile(path.join(outside, 'lab', 'part1', 'scripts', 'run.sh'), 'secret');
      await link(path.join(outside, 'lab'), 'lab1');
      const [action] = await run(makeConfig(history({ [key('startercode')]: OTHER_HASH, [key('scripts')]: OTHER_HASH })));
      expect(action.blockedDirectories).toEqual(outsideBlocks);
      expect(action.changedDirectories).toBeUndefined();
    });
  });

  it('#8: a looping part path refuses each directory as symlink loop; the other part proceeds (update and create)', async () => {
    await writeFiles('lab1/part2', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    await fs.mkdir(path.join(root, 'lab1'), { recursive: true });
    await link('part1', 'lab1/part1');
    m.listParts.mockResolvedValue([
      { id: 'p1', seqnum: '0', name: 'p1', deleted: '0', labtype: 'Vocareum Elite' },
      { id: 'p2', seqnum: '1', name: 'p2', deleted: '0', labtype: 'Vocareum Elite' },
    ]);
    for (const create of [false, true]) {
      const parts = await run(makeConfig(undefined, { parts: ['part1', 'part2'], create }));
      expect(parts[0].blockedDirectories).toEqual([
        expect.objectContaining({ dir: 'startercode', reason: 'symlink', detail: 'loop: .' }),
        expect.objectContaining({ dir: 'scripts', reason: 'symlink', detail: 'loop: .' }),
      ]);
      expect(parts[1].blockedDirectories).toBeUndefined();
    }
  });

  it('lexical ../ part path is still an assignment-level error', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    for (const create of [false, true]) {
      if (create) { m.listAssignments.mockResolvedValue([]); }
      const config = makeConfig(create ? undefined : history({ [key('startercode')]: OTHER_HASH }), { create, parts: ['../../escape'] });
      const plan = await runPlan(config);
      expect(plan.assignments[0].type).toBe('error');
      expect(plan.assignments[0].reason).toMatch(/escapes the workspace/);
      expect(plan.assignments[0].parts).toEqual([]);
    }
  });

  it('S15: top-level link, unchanged on upgrade → not changed', async () => {
    await writeFiles('shared/sc', { 'a.py': '1', 'b/c.py': '2' });
    // The pre-#34 hash: the same files as a plain directory.
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'startercode/b/c.py': '2' });
    const before = await localHash('startercode');
    await fs.rm(path.join(root, 'lab1/part1/startercode'), { recursive: true });
    await link('../../shared/sc', 'lab1/part1/startercode');
    expect(await localHash('startercode')).toBe(before);
    const [action] = await run(makeConfig(history({ [key('startercode')]: before }), { dirs: ['startercode'] }));
    expect(action.type).toBe('skip');
    expect(action.followedLinks).toBeUndefined();
  });

  it('S18: refused, then fixed → changed; allowed then retargeted outside → blocked', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    const state = { [key('startercode')]: await localHash('startercode') };
    await link(path.join(outside, 'id_rsa'), 'lab1/part1/startercode/data.csv');
    const [refused] = await run(makeConfig(history(state), { dirs: ['startercode'] }));
    expect(refused.blockedDirectories).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'outside: data.csv' }]);

    await fs.rm(path.join(root, 'lab1/part1/startercode/data.csv'));
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
    const [fixed] = await run(makeConfig(history(state), { dirs: ['startercode'] }));
    expect(fixed.blockedDirectories).toBeUndefined();
    expect(fixed.changedDirectories).toEqual(['startercode']);

    // Pushed: the stored hash now includes the link; then it is retargeted outside.
    const pushed = { [key('startercode')]: await localHash('startercode') };
    await fs.rm(path.join(root, 'lab1/part1/startercode/data.csv'));
    await link(path.join(outside, 'id_rsa'), 'lab1/part1/startercode/data.csv');
    const [retargeted] = await run(makeConfig(history(pushed), { dirs: ['startercode'] }));
    expect(retargeted.blockedDirectories).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'outside: data.csv' }]);
    expect(retargeted.changedDirectories).toBeUndefined();
  });

  it('a link to a non-default config file is refused config-file (reconcile configPath)', async () => {
    await fs.writeFile(path.join(root, 'other.yaml'), 'version: 1.0\n');
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await link('../../../other.yaml', 'lab1/part1/startercode/cfg');
    const config = makeConfig(history({ [key('startercode')]: OTHER_HASH }), { dirs: ['startercode'] });
    const [action] = await run(config, { configPath: path.join(root, 'other.yaml') });
    expect(action.blockedDirectories).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'config-file: cfg' }]);
    // Untrusted, so the gate's walk judges it the same way.
    const [gated] = await run(
      makeConfig(history({ [key('startercode')]: OTHER_HASH }, 'none'), { dirs: ['startercode'] }),
      { configPath: path.join(root, 'other.yaml') },
    );
    expect(gated.blockedDirectories).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'config-file: cfg' }]);
    expect(verify).not.toHaveBeenCalled();
  });
});

describe('detectChangedDirectories with symlinks', () => {
  it('a link to a non-default config file passed via the config path is refused config-file', async () => {
    await fs.writeFile(path.join(root, 'other.yaml'), 'version: 1.0\n');
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await link('../../../other.yaml', 'lab1/part1/startercode/cfg');
    const result = await detectChangedDirectories(
      'lab1', 'part1', ['startercode'], undefined, false, [], root, new Map(), new Map(), path.join(root, 'other.yaml'),
    );
    expect(result.blockedDirs).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'config-file: cfg' }]);
    expect(result.changedDirs).toEqual([]);
    expect(result.hashes).toEqual({});
  });

  it('refuses under --force-all too, and reports followed links of the hashed directories', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    await link('../../../shared/data.csv', 'lab1/part1/scripts/data.csv');
    await link('nowhere', 'lab1/part1/startercode/b');
    const result = await detectChangedDirectories('lab1', 'part1', DIRS, undefined, true, [], root);
    expect(result.blockedDirs).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'broken: b' }]);
    expect(result.changedDirs).toEqual(['scripts']);
    expect(Object.keys(result.hashes)).toEqual(['scripts']);
    expect(result.followed).toEqual({ scripts: [{ path: 'data.csv', target: 'shared/data.csv' }] });
  });

  it('an assignment under a dot folder may link within itself', async () => {
    await writeFiles('.course/a1/part1', { 'startercode/a.py': '1' });
    await writeFiles('.course/a1/shared', { 'x.txt': 'x' });
    await link('../../shared/x.txt', '.course/a1/part1/startercode/x.txt');
    const result = await detectChangedDirectories('.course/a1', 'part1', ['startercode'], undefined, false, [], root);
    expect(result.blockedDirs).toEqual([]);
    expect(result.changedDirs).toEqual(['startercode']);
    expect(result.followed).toEqual({ startercode: [{ path: 'x.txt', target: '.course/a1/shared/x.txt' }] });
  });
});

describe('diagnostics registry', () => {
  it('diagnostics registry: symlink_followed is warn; DIRECTORY_BLOCKED_REASONS includes symlink', () => {
    expect(DIAGNOSTIC_SEVERITY.symlink_followed).toBe('warn');
    expect(DIRECTORY_BLOCKED_REASONS).toContain('symlink');
    expect(ENVELOPE_SCHEMA_VERSION).toBe('1.3');
  });
});

// ── push: reporting followed links and refusals (spec R3, R5; Task 3) ─────────

/** Stands in for the command's "Proceed with push?" between plan and execute. */
const PROMPT: ServiceEvent = { level: 'info', message: '<<confirm prompt>>' };

function pushContext(config: Config, events: ServiceEvent[]) {
  return {
    persistedConfig: config,
    effectiveConfig: config,
    configPath: path.join(root, 'vocareum.yaml'),
    workspaceRoot: root,
    events: { emit: (e: ServiceEvent) => { events.push(e); } },
    prompter: new NonInteractivePrompter(),
    client,
    partLayouts: resolver,
  };
}

async function planOnly(config: Config, req: Partial<PushRequest> = {}): Promise<{ plan: PushPlan; events: ServiceEvent[] }> {
  await fs.writeFile(path.join(root, 'vocareum.yaml'), 'placeholder: true\n');
  const events: ServiceEvent[] = [];
  const p = await planPush(pushContext(config, events), { nonInteractive: true, ...req });
  return { plan: p, events };
}

async function push(
  config: Config,
  opts: { duringPrompt?: () => Promise<void> } = {},
): Promise<{ plan: PushPlan; result: PublishResult; events: ServiceEvent[] }> {
  await fs.writeFile(path.join(root, 'vocareum.yaml'), 'placeholder: true\n');
  const events: ServiceEvent[] = [];
  const ctx = pushContext(config, events);
  const req: PushRequest = { nonInteractive: true };
  const p = await planPush(ctx, req);
  // The user edits the workspace while "Proceed with push?" waits.
  const confirm = vi.fn(async () => { events.push(PROMPT); await opts.duringPrompt?.(); return true; });
  await confirm();
  const session = { applyConfigUpdate: vi.fn(async () => undefined) } as unknown as LockedSession;
  const result = await executePush(session, ctx, req, p);
  return { plan: p, result, events };
}

const followedEvents = (events: ServiceEvent[]): ServiceEvent[] => events.filter((e) => e.code === 'symlink_followed');
const blockedData = (events: ServiceEvent[]): Array<Record<string, unknown>> =>
  events.filter((e) => e.code === 'directory_blocked').map((e) => e.data as Record<string, unknown>);
const uploadedDirs = (): string[] => uploads.map((u) => `${u.partId}/${u.dir}`);

describe('push reports followed links before the prompt and refused links as directory_blocked', () => {
  it('S1 (push): symlink_followed with part in data is emitted before the confirm prompt', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
    const run = await push(makeConfig(undefined, { dirs: ['startercode'] }));

    const followed = followedEvents(run.events);
    expect(followed).toEqual([{
      level: 'warn',
      code: 'symlink_followed',
      message: expect.stringContaining('Vocareum will receive a copy of `shared/data.csv`, not a link'),
      data: { assignment: 'Lab One', part: 'part1', directory: 'startercode', path: 'data.csv', target: 'shared/data.csv' },
    }]);
    expect(followed[0].message).toContain(path.join('lab1', 'part1', 'startercode'));
    expect(run.events.indexOf(followed[0])).toBeLessThan(run.events.indexOf(PROMPT));
    expect(followedEvents(run.events.slice(run.events.indexOf(PROMPT)))).toEqual([]);
    expect(uploadedDirs()).toEqual(['p1/startercode']);
  });

  const secretShapes: Array<{ name: string; setup: () => Promise<void>; detail: string }> = [
    {
      name: 'env -> ../../.env (dot-target)',
      setup: async () => { await fs.writeFile(path.join(root, '.env'), 'SECRET'); await link(path.join(root, '.env'), 'lab1/part1/startercode/env'); },
      detail: 'dot-target: env',
    },
    {
      name: 'cfg -> ../../vocareum.yaml (config-file)',
      setup: async () => { await link(path.join(root, 'vocareum.yaml'), 'lab1/part1/startercode/cfg'); },
      detail: 'config-file: cfg',
    },
    {
      name: 'data -> ../../shared with shared/.env (dot-key)',
      setup: async () => {
        await writeFiles('shared', { 'ok.txt': 'ok', '.env': 'SECRET' });
        await link(path.join(root, 'shared'), 'lab1/part1/startercode/data');
      },
      detail: 'dot-key: data/.env',
    },
    {
      name: '.env -> ../../elsewhere/x (dot-key)',
      setup: async () => { await writeFiles('elsewhere', { x: 'SECRET' }); await link(path.join(root, 'elsewhere', 'x'), 'lab1/part1/startercode/.env'); },
      detail: 'dot-key: .env',
    },
  ];
  for (const shape of secretShapes) {
    it(`S4 (push): each secret shape is a directory_blocked symlink with detail; no upload call for that directory — ${shape.name}`, async () => {
      await fs.writeFile(path.join(root, 'vocareum.yaml'), 'placeholder: true\n');
      await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
      await shape.setup();
      const run = await push(makeConfig(undefined));

      expect(blockedData(run.events)).toEqual([
        { part_id: 'p1', directory: 'startercode', reason: 'symlink', detail: shape.detail },
      ]);
      const blockedEvent = run.events.find((e) => e.code === 'directory_blocked');
      const linkPath = shape.detail.split(': ')[1];
      expect(blockedEvent?.message).toContain(`\`${linkPath}\``);
      // Shown before the prompt as well, with the same text.
      const planLine = run.events.find((e) => e.message === `Blocked (symlink): ${blockedEvent?.message}`);
      expect(planLine).toBeDefined();
      expect(run.events.indexOf(planLine as ServiceEvent)).toBeLessThan(run.events.indexOf(PROMPT));
      expect(uploadedDirs()).toEqual(['p1/scripts']);
      for (const u of uploads) {
        for (const bytes of Object.values(u.files)) { expect(bytes.toString()).not.toContain('SECRET'); }
      }
      expect(run.result.success).toBe(false);
      expect(followedEvents(run.events)).toEqual([]);
    });
  }

  it('S14 (push): create path shows the warning and the block before the prompt; only the refused directory is held back', async () => {
    m.listAssignments.mockResolvedValue([]);
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
    await link(path.join(outside, 'id_rsa'), 'lab1/part1/scripts/key');
    const { plan: p, events } = await planOnly(makeConfig(undefined, { create: true }));

    expect(followedEvents(events)).toEqual([expect.objectContaining({
      data: { assignment: 'Lab One', part: 'part1', directory: 'startercode', path: 'data.csv', target: 'shared/data.csv' },
    })]);
    const blockLines = events.filter((e) => e.message?.startsWith('Blocked (symlink):') === true);
    expect(blockLines).toHaveLength(1);
    expect(blockLines[0].message).toContain(path.join('lab1', 'part1', 'scripts'));
    expect(blockLines[0].message).toContain('`key`');
    const partIntent = p.intent.assignments[0].parts[0];
    expect(Object.keys(partIntent.contentHashes)).toEqual(['startercode']);
    expect(partIntent.contentHashes.startercode).toBe(await localHash('startercode'));
    expect(partIntent.blockedDirectories).toEqual([{ dir: 'scripts', reason: 'symlink', detail: 'outside: key' }]);
  });

  it('S8 (push): nothing changed → no symlink_followed; a refused link in an unchanged directory is still reported', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
    const unchanged = { [key('startercode')]: await localHash('startercode') };
    const nothing = await push(makeConfig(history(unchanged), { dirs: ['startercode'] }));
    expect(uploads).toEqual([]);
    expect(followedEvents(nothing.events)).toEqual([]);
    expect(blockedData(nothing.events)).toEqual([]);

    const state = { ...unchanged, [key('scripts')]: await localHash('scripts') };
    await link('does-not-exist', 'lab1/part1/scripts/b');
    const refused = await push(makeConfig(history(state)));
    expect(uploads).toEqual([]);
    expect(followedEvents(refused.events)).toEqual([]);
    expect(blockedData(refused.events)).toEqual([
      { part_id: 'p1', directory: 'scripts', reason: 'symlink', detail: 'broken: b' },
    ]);
  });

  it('dedup: the same link seen by planning twice yields one symlink_followed', async () => {
    // Two configured parts at one path: planning walks the same link for each.
    m.listParts.mockResolvedValue([
      { id: 'p1', seqnum: '0', name: 'p1', deleted: '0', labtype: 'Vocareum Elite' },
      { id: 'p2', seqnum: '1', name: 'p2', deleted: '0', labtype: 'Vocareum Elite' },
    ]);
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
    const { plan: p, events } = await planOnly(makeConfig(undefined, { dirs: ['startercode'], parts: ['part1', 'part1'] }));

    const partActions = p.execution.reconciliation.assignments[0].parts;
    expect(partActions.filter((a) => a.followedLinks?.startercode !== undefined)).toHaveLength(2);
    expect(followedEvents(events)).toHaveLength(1);
  });
});

describe('pull does not walk pending creates (final review m2)', () => {
  it('m2: an unreadable pending-create directory does not abort inspectPull', async () => {
    m.listAssignments.mockResolvedValue([]);
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    const unreadable = path.join(root, 'lab1/part1/startercode');
    await fs.chmod(unreadable, 0o000);
    try {
      const config = makeConfig(undefined, { create: true, dirs: ['startercode'] });
      const ctx = {
        persistedConfig: config, effectiveConfig: config, configPath: path.join(root, 'vocareum.yaml'), workspaceRoot: root,
        events: { emit: () => undefined }, prompter: new NonInteractivePrompter(), client, partLayouts: resolver,
      } as unknown as PullContext;
      const inspection = await inspectPull(ctx, { nonInteractive: true, verbose: false, skipContent: false } as never);
      expect(inspection.orphans).toEqual([]);
    } finally {
      await fs.chmod(unreadable, 0o755);
    }
  });
});

describe('symlink_followed de-duplication (final review m1)', () => {
  it('m1: two same-named assignments at different paths each get their warning', async () => {
    m.listAssignments.mockResolvedValue([{ id: 'a1', name: 'Lab One' }, { id: 'a2', name: 'Lab One' }]);
    for (const lab of ['lab1', 'lab2']) {
      await writeFiles(`${lab}/part1`, { 'startercode/a.py': '1' });
      await link('../../../shared/data.csv', `${lab}/part1/startercode/data.csv`);
    }
    await writeFiles('shared', { 'data.csv': 'x,y' });
    const config = makeConfig(undefined, { dirs: ['startercode'] });
    config.assignments.push({ ...config.assignments[0], assignment_id: 'a2', path: 'lab2' } as Assignment);
    const { events } = await planOnly(config);

    const followed = followedEvents(events);
    expect(followed).toHaveLength(2);
    expect(followed.map((e) => e.message)).toEqual([
      expect.stringContaining(path.join('lab1', 'part1', 'startercode')),
      expect.stringContaining(path.join('lab2', 'part1', 'startercode')),
    ]);
    // The data keeps the name, not the path.
    expect(followed.map((e) => (e.data as Record<string, unknown>).assignment)).toEqual(['Lab One', 'Lab One']);
  });
});

describe('blockedDirectoryMessage for symlink refusals', () => {
  const fixes: Record<SymlinkRefusalCase, string> = {
    outside: 'point the link inside the repository at a non-dot path, or replace it with a copy',
    'dot-target': 'point the link inside the repository at a non-dot path, or replace it with a copy',
    'config-file': 'point the link inside the repository at a non-dot path, or replace it with a copy',
    'dot-key': 'exclude the path with an exclude pattern on the link path, or remove it from the linked folder',
    broken: 'fix or remove the link',
    loop: 'fix or remove the link',
    'not-a-file': 'fix or remove the link',
    'not-a-directory': 'fix or remove the link',
    'config-in-directory': 'move the config file out of this synced directory, or point --config at a config elsewhere',
    'too-large': 'the links reach more than 20,000 files, more than 20,000 directories, or 2 GiB; exclude part of the linked tree',
  };
  for (const [refusalCase, fix] of Object.entries(fixes)) {
    it(`${refusalCase}: names the link path and says how to fix it`, () => {
      const message = blockedDirectoryMessage(
        { path: 'lab1', name: 'Lab One' },
        { part: { path: 'part1' } as Part },
        { dir: 'startercode', reason: 'symlink', detail: `${refusalCase}: sub/the link` },
      );
      expect(message).toContain(path.join('lab1', 'part1', 'startercode'));
      expect(message).toContain('`sub/the link`');
      expect(message).toContain(fix);
    });
  }

  it('config-in-directory: the message does not mention a link', () => {
    const message = blockedDirectoryMessage(
      { path: 'lab1', name: 'Lab One' },
      { part: { path: 'part1' } as Part },
      { dir: 'startercode', reason: 'symlink', detail: 'config-in-directory: vocareum.yaml' },
    );
    expect(message).toContain('`vocareum.yaml` is the workspace config file, inside this synced directory');
    expect(message).not.toMatch(/link/i);
  });
});

// ── push execution: re-walk after the prompt, upload the walked map (spec G5, R4; Task 4) ──

const changedMessage = (dir: DirectoryType): string =>
  `Not pushing \`${key(dir)}\`: its files changed after the plan was shown. ` +
  'Run `vocgit push` again to review and push the current files.';

describe('push execution re-walks each directory and uploads exactly what it hashed', () => {
  async function linkedStartercode(): Promise<void> {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
  }
  const bothChanged = (): PublishHistory => history({ [key('startercode')]: OTHER_HASH, [key('scripts')]: OTHER_HASH });

  it('S19: target bytes changed between plan and execution → changed-since-plan, not uploaded, other directories proceed', async () => {
    await linkedStartercode();
    const run = await push(makeConfig(bothChanged()), {
      duringPrompt: async () => { await fs.writeFile(path.join(root, 'shared', 'data.csv'), 'edited'); },
    });

    expect(uploadedDirs()).toEqual(['p1/scripts']);
    expect(blockedData(run.events)).toEqual([
      { part_id: 'p1', directory: 'startercode', reason: 'changed-since-plan', detail: 'content-changed' },
    ]);
    const blocked = run.events.find((e) => e.code === 'directory_blocked');
    expect(blocked?.level).toBe('error');
    expect(blocked?.message).toBe(changedMessage('startercode'));
    expect(run.events.indexOf(blocked as ServiceEvent)).toBeGreaterThan(run.events.indexOf(PROMPT));
    expect(run.result.success).toBe(false);
    expect(run.result.failed).toEqual([{ type: 'file', id: key('startercode'), error: changedMessage('startercode') }]);
    // Nothing was sent: the stored hash stays where it was, so the next push plans it again.
    expect(run.result.contentState[key('startercode')]).toBe(OTHER_HASH);
    expect(run.result.contentState[key('scripts')]).toBe(await localHash('scripts'));
    // The warning was shown once, before the prompt; execution does not repeat it.
    expect(followedEvents(run.events)).toHaveLength(1);
    expect(followedEvents(run.events.slice(run.events.indexOf(PROMPT)))).toEqual([]);
  });

  it('S19b: link retargeted outside the workspace during the prompt → symlink outside at execution, not uploaded', async () => {
    await linkedStartercode();
    const run = await push(makeConfig(bothChanged()), {
      duringPrompt: async () => {
        await fs.rm(path.join(root, 'lab1/part1/startercode/data.csv'));
        await link(path.join(outside, 'id_rsa'), 'lab1/part1/startercode/data.csv');
      },
    });

    expect(uploadedDirs()).toEqual(['p1/scripts']);
    for (const u of uploads) {
      for (const bytes of Object.values(u.files)) { expect(bytes.toString()).not.toContain('secret'); }
    }
    expect(blockedData(run.events)).toEqual([
      { part_id: 'p1', directory: 'startercode', reason: 'symlink', detail: 'outside: data.csv' },
    ]);
    const blocked = run.events.find((e) => e.code === 'directory_blocked');
    expect(blocked?.message).toContain('`data.csv`');
    expect(run.result.success).toBe(false);
    expect(run.result.failed).toEqual([expect.objectContaining({ type: 'file', id: key('startercode') })]);
    expect(run.result.contentState[key('startercode')]).toBe(OTHER_HASH);
  });

  it('Review Focus 1: a regular file edited during the prompt → changed-since-plan with the content-changed message; a second push succeeds', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    const config = makeConfig(bothChanged());
    const first = await push(config, {
      duringPrompt: async () => { await fs.writeFile(path.join(root, 'lab1/part1/startercode/a.py'), '2'); },
    });
    expect(blockedData(first.events)).toEqual([
      { part_id: 'p1', directory: 'startercode', reason: 'changed-since-plan', detail: 'content-changed' },
    ]);
    expect(first.events.find((e) => e.code === 'directory_blocked')?.message).toBe(changedMessage('startercode'));
    expect(uploadedDirs()).toEqual(['p1/scripts']);

    uploads = [];
    const second = await push(config);
    expect(second.result.success).toBe(true);
    expect(blockedData(second.events)).toEqual([]);
    const sc = uploads.find((u) => u.dir === 'startercode');
    expect(sc?.files['a.py'].toString()).toBe('2');
  });

  it('a file added to a directory planned empty keeps the FW5 message (no detail)', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo' });
    await fs.mkdir(path.join(root, 'lab1/part1/startercode'), { recursive: true });
    const run = await push(makeConfig(bothChanged()), {
      duringPrompt: async () => { await writeFiles('lab1/part1', { 'startercode/new.py': 'x' }); },
    });
    expect(blockedData(run.events)).toEqual([{ part_id: 'p1', directory: 'startercode', reason: 'changed-since-plan' }]);
    expect(run.events.find((e) => e.code === 'directory_blocked')?.message).toMatch(/had no files to upload when this push was planned/);
    expect(uploadedDirs()).toEqual(['p1/scripts']);
  });

  it('S6: link deleted locally → next push uploads without it', async () => {
    await linkedStartercode();
    const pushed = { [key('startercode')]: await localHash('startercode') };
    await fs.rm(path.join(root, 'lab1/part1/startercode/data.csv'));
    const run = await push(makeConfig(history(pushed), { dirs: ['startercode'] }));
    expect(run.result.success).toBe(true);
    expect(uploads).toHaveLength(1);
    expect(Object.keys(uploads[0].files)).toEqual(['a.py']);
    expect(run.result.contentState[key('startercode')]).toBe(await localHash('startercode'));
  });

  it('S7: target edited → next push re-uploads; retarget to equal bytes → no upload', async () => {
    await linkedStartercode();
    const pushed = { [key('startercode')]: await localHash('startercode') };
    await fs.writeFile(path.join(root, 'shared', 'data.csv'), 'x,y,z');
    const edited = await push(makeConfig(history(pushed), { dirs: ['startercode'] }));
    expect(edited.result.success).toBe(true);
    expect(uploads).toHaveLength(1);
    expect(uploads[0].files['data.csv'].toString()).toBe('x,y,z');
    const afterEdit = edited.result.contentState[key('startercode')];
    expect(afterEdit).toBe(await localHash('startercode'));

    uploads = [];
    await writeFiles('other', { 'copy.csv': 'x,y,z' });
    await fs.rm(path.join(root, 'lab1/part1/startercode/data.csv'));
    await link('../../../other/copy.csv', 'lab1/part1/startercode/data.csv');
    const retargeted = await push(makeConfig(history({ [key('startercode')]: afterEdit }), { dirs: ['startercode'] }));
    expect(uploads).toEqual([]);
    expect(retargeted.result.success).toBe(true);
  });

  it('a __proto__ upload key: plan hash = execution hash = recorded hash, and the file is uploaded', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await writeFiles('shared', { 'file': 'proto bytes' });
    await link('../../../shared/file', 'lab1/part1/startercode/__proto__');
    const run = await push(makeConfig(history({ [key('startercode')]: OTHER_HASH }), { dirs: ['startercode'] }));
    expect(blockedData(run.events)).toEqual([]);
    expect(run.result.success).toBe(true);
    expect(uploads).toHaveLength(1);
    expect(Object.keys(uploads[0].files).sort()).toEqual(['__proto__', 'a.py']);
    expect(Object.getOwnPropertyDescriptor(uploads[0].files, '__proto__')?.value.toString()).toBe('proto bytes');
    const planned = run.plan.intent.assignments[0].parts[0].contentHashes.startercode;
    expect(hashFileMap(uploads[0].files)).toBe(planned);
    expect(run.result.contentState[key('startercode')]).toBe(planned);
    expect(planned).toBe(await localHash('startercode'));
  });

  it('upload map is the walked map: the bytes sent hash to the plan, including a followed link', async () => {
    await linkedStartercode();
    const run = await push(makeConfig(bothChanged()));
    const planned = run.plan.intent.assignments[0].parts[0].contentHashes;
    const sc = uploads.find((u) => u.dir === 'startercode');
    expect(Object.keys(sc?.files ?? {}).sort()).toEqual(['a.py', 'data.csv']);
    expect(sc?.files['data.csv'].toString()).toBe('x,y');
    expect(hashFileMap(sc?.files ?? {})).toBe(planned.startercode);
    expect(run.result.contentState[key('startercode')]).toBe(planned.startercode);
    expect(run.result.contentSource[key('startercode')]).toBe('push');
  });

  it('an empty or missing synced directory is never uploaded (no reset:1 of nothing)', async () => {
    // startercode exists but is empty; scripts does not exist at all.
    await fs.mkdir(path.join(root, 'lab1/part1/startercode'), { recursive: true });
    const run = await push(makeConfig(bothChanged()));
    expect(uploads).toEqual([]);
    expect(m.uploadContent).not.toHaveBeenCalled();
    expect(blockedData(run.events)).toEqual([]);

    // Everything deleted during the prompt: refused as changed, still no upload.
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    const emptied = await push(makeConfig(bothChanged(), { dirs: ['startercode'] }), {
      duringPrompt: async () => { await fs.rm(path.join(root, 'lab1/part1/startercode'), { recursive: true }); },
    });
    expect(m.uploadContent).not.toHaveBeenCalled();
    expect(blockedData(emptied.events)).toEqual([
      { part_id: 'p1', directory: 'startercode', reason: 'changed-since-plan', detail: 'content-changed' },
    ]);
  });

  it('--sync-deletes: a followed link is uploaded, so planning never approves deleting it', async () => {
    await linkedStartercode();
    vi.mocked(listFiles).mockResolvedValueOnce([
      { path: 'a.py', size: 1 }, { path: 'data.csv', size: 3 }, { path: 'stale.txt', size: 1 },
    ] as never);
    const config = makeConfig(history({ [key('startercode')]: OTHER_HASH }), { dirs: ['startercode'] });
    const { plan: p } = await planOnly(config, { syncDeletes: true });
    expect(p.intent.assignments[0].parts[0].deletePaths).toEqual(['startercode/stale.txt']);
  });

  it('#9: planning (hidden guard and --sync-deletes) lists keys without reading a file\'s bytes', async () => {
    await linkedStartercode();
    vi.mocked(listFiles).mockResolvedValueOnce([{ path: 'stale.txt', size: 1 }] as never);
    const config = makeConfig(history({ [key('startercode')]: OTHER_HASH }), { dirs: ['startercode'] });
    await fs.writeFile(path.join(root, 'vocareum.yaml'), 'placeholder: true\n');
    const readFile = vi.spyOn(fs, 'readFile');
    try {
      const guarded = await uploadMapPaths(path.join(root, key('startercode')), excludes, { workspaceRoot: root, assignmentPath: 'lab1' });
      expect([...(guarded.paths ?? [])].sort()).toEqual(['a.py', 'data.csv']);
      const { plan: p } = await planOnly(config, { syncDeletes: true });
      expect(p.intent.assignments[0].parts[0].deletePaths).toEqual(['startercode/stale.txt']);
      const contentReads = readFile.mock.calls.map(([f]) => String(f)).filter((f) => f.includes(`${path.sep}lab1${path.sep}`) || f.includes(`${path.sep}shared${path.sep}`));
      expect(contentReads).toEqual([]);
    } finally {
      readFile.mockRestore();
    }
  });

  it('S19b: a synced directory relinked out of the workspace during the prompt → symlink outside, not uploaded', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    const run = await push(makeConfig(bothChanged()), {
      duringPrompt: async () => {
        await fs.rm(path.join(root, 'lab1/part1/startercode'), { recursive: true });
        await link(outside, 'lab1/part1/startercode');
      },
    });
    expect(uploadedDirs()).toEqual(['p1/scripts']);
    expect(blockedData(run.events)).toEqual([
      { part_id: 'p1', directory: 'startercode', reason: 'symlink', detail: 'outside: .' },
    ]);
    // Refused before anything was sent: not marked push-incomplete.
    expect(run.result.contentState[key('startercode')]).toBe(OTHER_HASH);
  });
});

/**
 * S11 (#34 D6): pull drops trust when Vocareum's copy of a linked file
 * differs, push then verifies before replacing it, and making the shared
 * target match restores trust on the next pull.
 */
describe('final review I1: a part created in this run never keeps a retained hash for a held-back directory', () => {
  /** A repo re-created in a new course: IDs cleared, a trusted history from the old part kept. */
  async function recreated(): Promise<Config> {
    m.listAssignments.mockResolvedValue([]);
    m.copyAssignment.mockResolvedValue({ assignment_id: 'a9', parts: [{ part_id: 'p9', seqnum: '0' }] });
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'scripts/run.sh': 'echo' });
    const retained = history({ [key('startercode')]: await localHash('startercode'), [key('scripts')]: OTHER_HASH });
    const config = makeConfig(retained, { create: true });
    (config.assignments[0] as Assignment & { template_assignment_id?: string }).template_assignment_id = 't1';
    return config;
  }

  it('I1: a symlink block planned on create rewrites the retained value to push-incomplete with source push', async () => {
    const config = await recreated();
    await link(path.join(outside, 'id_rsa'), 'lab1/part1/startercode/key');
    const run = await push(config);

    expect(blockedData(run.events)).toEqual([
      { part_id: 'p9', directory: 'startercode', reason: 'symlink', detail: 'outside: key' },
    ]);
    expect(uploadedDirs()).toEqual(['p9/scripts']);
    expect(run.result.contentState[key('startercode')]).toBe(PUSH_INCOMPLETE_MARKER);
    expect(run.result.contentSource[key('startercode')]).toBe('push');
  });

  it('I1: a directory refused at execution on a part created this run drops the retained value and source', async () => {
    const config = await recreated();
    const run = await push(config, {
      duringPrompt: async () => { await fs.writeFile(path.join(root, 'lab1/part1/startercode/a.py'), '2'); },
    });

    expect(blockedData(run.events)).toEqual([
      { part_id: 'p9', directory: 'startercode', reason: 'changed-since-plan', detail: 'content-changed' },
    ]);
    expect(uploadedDirs()).toEqual(['p9/scripts']);
    expect(run.result.contentState).not.toHaveProperty(key('startercode'));
    expect(run.result.contentSource).not.toHaveProperty(key('startercode'));
  });
});

describe('pull trust round trip (S11)', () => {
  const ZIP = { enabled: true, timeoutMs: 600_000 };

  async function pull(config: Config, remote: Record<string, string>, managed: string[] = []): Promise<{
    warnings: Array<Record<string, unknown>>;
    entry: PublishHistory | undefined;
    result: Awaited<ReturnType<typeof applyPull>>;
    prompted: ReturnType<typeof vi.fn>;
    drift: Awaited<ReturnType<typeof detectContentDrift>>;
    infos: string[];
    messages: string[];
  }> {
    m.downloadContent.mockImplementationOnce(async (...args: unknown[]) => {
      const opts = args[7] as { managedLinks?: string[] } | undefined;
      opts?.managedLinks?.push(...managed);
      return Object.fromEntries(Object.entries(remote).map(([k, v]) => [k, Buffer.from(v)]));
    });
    const warnings: Array<Record<string, unknown>> = [];
    const messages: string[] = [];
    const refreshes: HashRefresh[] = [];
    const configPath = path.join(root, 'vocareum.yaml');
    const drift = await detectContentDrift(
      config, client, new Set<string>(), root,
      (msg, d) => { messages.push(msg); if (d !== undefined) { warnings.push(d as Record<string, unknown>); } },
      undefined, undefined, ZIP, undefined, refreshes, resolver, configPath,
    );
    const update = vi.fn().mockResolvedValue(undefined);
    const prompted = vi.fn().mockResolvedValue('skip');
    const infos: string[] = [];
    const ctx: PullContext = {
      persistedConfig: config, effectiveConfig: config, configPath, workspaceRoot: root,
      events: { emit: (e: ServiceEvent) => { if (e.level === 'info') { infos.push(e.message); } } },
      prompter: new NonInteractivePrompter(), client,
      partLayouts: resolver,
    } as unknown as PullContext;
    const inspection: PullInspection = { orphans: [], stale: [], settingsDrift: [], contentDrift: drift, hashRefresh: refreshes };
    const r = {
      resolveOrphanAction: vi.fn(), resolveStaleAction: vi.fn(), resolveSettingsDriftAction: vi.fn(),
      resolveContentDriftAction: prompted, resolveImportPath: vi.fn(),
    } as unknown as PullResolver;
    const result = await applyPull({ applyConfigUpdate: update } as unknown as LockedSession, ctx,
      { nonInteractive: true, verbose: false, skipContent: false }, inspection, r);
    const entry = (update.mock.calls[0]?.[0] as { publish_history?: PublishHistory[] } | undefined)?.publish_history?.[0];
    return { warnings, entry, result, prompted, drift, infos, messages };
  }

  it('S11: Vocareum edited the linked copy, nothing else drifted → warning, exit 0, content_source dropped, no failed history entry', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'shared/data.csv': 'x,y' });
    await link('../shared/data.csv', 'lab1/part1/startercode/data.csv');
    const pushedHash = await localHash('startercode');
    const pushed = history({ [key('startercode')]: pushedHash });

    // Vocareum's copy of data.csv was edited; a.py is unchanged.
    const first = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1', 'startercode/data.csv': 'x,z' });
    expect(first.warnings).toEqual([expect.objectContaining({
      code: 'symlink_skipped', data: expect.objectContaining({ path: 'startercode/data.csv', reason: 'local_symlink' }),
    })]);
    expect(first.prompted).not.toHaveBeenCalled();
    expect(first.result.skipped).toBe(0);
    expect(pullResultToOutcome(first.result, { hasFindings: first.result.skipped > 0, failures: 0 }).category).toBeUndefined();
    expect(first.entry?.status).toBe('success');
    expect(first.entry?.failed).toBeUndefined();
    expect(first.entry?.content_state[key('startercode')]).toBe(pushedHash);
    expect(first.entry?.content_source?.[key('startercode')]).toBeUndefined();
    expect(await fs.readFile(path.join(root, 'lab1/part1/shared/data.csv'), 'utf8')).toBe('x,y');
    // Only a push that uploads the directory checks Vocareum's copy.
    expect(first.infos).toContainEqual(expect.stringContaining('the next push that uploads this directory checks Vocareum\'s copy first'));

    // A push with no local edit uploads nothing, so it neither checks nor
    // overwrites Vocareum's copy.
    const unchanged = await push(makeConfig(first.entry, { dirs }));
    expect(verify).not.toHaveBeenCalled();
    expect(uploads).toEqual([]);
    expect(unchanged.plan.hasChanges).toBe(false);

    // The next push of the directory (a local edit) verifies Vocareum's copy
    // first and refuses it while it differs.
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    outcomes.startercode = { verified: false, check: 'mismatch', reason: 'hashes differ' };
    const [refused] = await run(makeConfig(first.entry, { dirs }));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(refused.blockedDirectories).toEqual([
      { dir: 'startercode', reason: 'layout-unverified', check: 'mismatch', detail: 'hashes differ' },
    ]);

    // The user drops the edit and makes the shared target match Vocareum.
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'shared/data.csv': 'x,z' });
    const second = await pull(makeConfig(first.entry, { dirs }), { 'startercode/a.py': '1', 'startercode/data.csv': 'x,z' });
    expect(second.warnings).toEqual([]);
    expect(second.result.hashesRefreshed).toBe(1);
    expect(second.entry?.status).toBe('success');
    expect(second.entry?.content_state[key('startercode')]).toBe(await localHash('startercode'));
    expect(second.entry?.content_source?.[key('startercode')]).toBe('elite');

    // Trust is back: push is a no-op and reads nothing from Vocareum.
    verify.mockClear();
    delete outcomes.startercode;
    const [noop] = await run(makeConfig(second.entry, { dirs }));
    expect(verify).not.toHaveBeenCalled();
    expect(noop.blockedDirectories).toBeUndefined();
    expect(noop.changedDirectories ?? []).toEqual([]);
  });

  /** `startercode/data` links to a folder outside the part (still inside the workspace). */
  async function dirLinkLeavingPart(): Promise<PublishHistory> {
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await writeFiles('shared/data', { 'a.csv': 'x,y' });
    await link('../../../shared/data', 'lab1/part1/startercode/data');
    return history({ [key('startercode')]: await localHash('startercode') });
  }

  it('D8: Vocareum edit under a shared directory link drops trust; after the shared file matches, pull restores trust and push is a no-op', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    const pushed = await dirLinkLeavingPart();
    const pushedHash = pushed.content_state[key('startercode')];

    const first = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1', 'startercode/data/a.csv': 'x,z' });
    expect(first.warnings).toContainEqual(expect.objectContaining({
      code: 'symlink_skipped', data: expect.objectContaining({ path: 'startercode/data/a.csv', reason: 'escapes_part' }),
    }));
    expect(first.prompted).not.toHaveBeenCalled();
    expect(first.entry?.content_state[key('startercode')]).toBe(pushedHash);
    expect(first.entry?.content_source?.[key('startercode')]).toBeUndefined();
    // Never written through the link.
    expect(await fs.readFile(path.join(root, 'shared/data/a.csv'), 'utf8')).toBe('x,y');

    // A push that uploads verifies Vocareum's copy and refuses it while it differs.
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    outcomes.startercode = { verified: false, check: 'mismatch', reason: 'hashes differ' };
    const [refused] = await run(makeConfig(first.entry, { dirs }));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(refused.blockedDirectories).toEqual([
      { dir: 'startercode', reason: 'layout-unverified', check: 'mismatch', detail: 'hashes differ' },
    ]);

    // The user drops the edit and makes the shared file match Vocareum.
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await writeFiles('shared/data', { 'a.csv': 'x,z' });
    const second = await pull(makeConfig(first.entry, { dirs }), { 'startercode/a.py': '1', 'startercode/data/a.csv': 'x,z' });
    expect(second.warnings).toEqual([]);
    expect(second.result.hashesRefreshed).toBe(1);
    expect(second.entry?.content_state[key('startercode')]).toBe(await localHash('startercode'));
    expect(second.entry?.content_source?.[key('startercode')]).toBe('elite');

    // Trust is back: push is a no-op and reads nothing from Vocareum.
    verify.mockClear();
    delete outcomes.startercode;
    const [noop] = await run(makeConfig(second.entry, { dirs }));
    expect(verify).not.toHaveBeenCalled();
    expect(noop.blockedDirectories).toBeUndefined();
    expect(noop.changedDirectories ?? []).toEqual([]);
  });

  it('D8: file deleted on Vocareum under a shared directory link drops trust; next push that uploads refuses layout-unverified', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    const pushed = await dirLinkLeavingPart();
    const pushedHash = pushed.content_state[key('startercode')];

    const first = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1' });
    expect(first.prompted).not.toHaveBeenCalled();
    expect(first.result.sourcesDropped).toBe(1);
    expect(first.entry?.content_state[key('startercode')]).toBe(pushedHash);
    expect(first.entry?.content_source?.[key('startercode')]).toBeUndefined();
    // No deletion is applied through the link.
    expect(await fs.readFile(path.join(root, 'shared/data/a.csv'), 'utf8')).toBe('x,y');

    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    outcomes.startercode = { verified: false, check: 'mismatch', reason: 'hashes differ' };
    const [refused] = await run(makeConfig(first.entry, { dirs }));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(refused.blockedDirectories).toEqual([
      { dir: 'startercode', reason: 'layout-unverified', check: 'mismatch', detail: 'hashes differ' },
    ]);
  });

  it('D8: file deleted on Vocareum behind a cross-part file link drops trust; next push that uploads refuses layout-unverified', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    await writeFiles('shared', { 'data.csv': 'x,y' });
    await link('../../../shared/data.csv', 'lab1/part1/startercode/data.csv');
    const pushed = history({ [key('startercode')]: await localHash('startercode') });

    const first = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1' });
    expect(first.result.sourcesDropped).toBe(1);
    expect(first.entry?.content_source?.[key('startercode')]).toBeUndefined();
    expect(await fs.readFile(path.join(root, 'shared/data.csv'), 'utf8')).toBe('x,y');
    expect((await fs.lstat(path.join(root, 'lab1/part1/startercode/data.csv'))).isSymbolicLink()).toBe(true);

    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    outcomes.startercode = { verified: false, check: 'mismatch', reason: 'hashes differ' };
    const [refused] = await run(makeConfig(first.entry, { dirs }));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(refused.blockedDirectories).toEqual([
      { dir: 'startercode', reason: 'layout-unverified', check: 'mismatch', detail: 'hashes differ' },
    ]);
  });

  it('D8: equal bytes under the link → no warning-only skip, trust kept, nothing written through the link', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    const pushed = await dirLinkLeavingPart();
    const before = await fs.stat(path.join(root, 'shared/data/a.csv'));

    const first = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1', 'startercode/data/a.csv': 'x,y' });
    expect(first.warnings).toEqual([]);
    expect(first.drift).toEqual([]);
    expect(first.result.sourcesDropped ?? 0).toBe(0);
    if (first.entry !== undefined) {
      expect(first.entry.content_source?.[key('startercode')]).toBe('push');
    }
    const after = await fs.stat(path.join(root, 'shared/data/a.csv'));
    expect(await fs.readFile(path.join(root, 'shared/data/a.csv'), 'utf8')).toBe('x,y');
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it('managed link: a local lib/publicdata linked out of the part keeps trust on an unchanged pull; after a local edit push proceeds (real verification)', async () => {
    const dirs: DirectoryType[] = ['lib'];
    await writeFiles('lab1/part1', { 'lib/a.py': '1' });
    await writeFiles('shared/publicdata', { 'a.csv': 'x,y' });
    await link('../../../shared/publicdata', 'lab1/part1/lib/publicdata');
    const pushed = history({ [key('lib')]: await localHash('lib') });

    for (let i = 0; i < 2; i++) {
      const unchanged = await pull(makeConfig(pushed, { dirs }), { 'lib/a.py': '1' }, ['lib/publicdata']);
      expect(unchanged.result.sourcesDropped ?? 0).toBe(0);
      expect(unchanged.drift.flatMap((d) => d.partsDrift.flatMap((p) => p.trustDrops ?? []))).toEqual([]);
      expect(unchanged.warnings.filter((w) => w.code === 'symlink_skipped')).toEqual([]);
      if (unchanged.entry !== undefined) { expect(unchanged.entry.content_source?.[key('lib')]).toBe('push'); }
    }

    // Trust kept: the push that uploads the edit does not need Vocareum's
    // copy to match (push-service binds the real verifyDirectory).
    await writeFiles('lab1/part1', { 'lib/a.py': '2' });
    const run = await push(makeConfig(pushed, { dirs }));
    expect(blockedData(run.events)).toEqual([]);
    expect(uploads).toHaveLength(1);
    expect(Object.keys(uploads[0].files).sort()).toEqual(['a.py', 'publicdata/a.csv']);

    // Had trust been dropped, the real verification could never match: Vocareum
    // cannot return the files under its managed link.
    uploads = [];
    m.downloadContent.mockImplementation(async (...args: unknown[]) => {
      (args[7] as { managedLinks?: string[] } | undefined)?.managedLinks?.push('lib/publicdata');
      return { 'lib/a.py': Buffer.from('1') };
    });
    const untrusted = { ...pushed, content_source: undefined } as PublishHistory;
    const gated = await push(makeConfig(untrusted, { dirs }));
    expect(blockedData(gated.events)).toEqual([expect.objectContaining({ directory: 'lib', reason: 'layout-unverified' })]);
    expect(uploads).toEqual([]);
  });

  it('managed link: a synced lib linked out of the part with publicdata inside keeps trust on an unchanged pull', async () => {
    const dirs: DirectoryType[] = ['lib'];
    await writeFiles('shared/lib', { 'a.py': '1', 'publicdata/a.csv': 'x,y' });
    await fs.mkdir(path.join(root, 'lab1/part1'), { recursive: true });
    await link('../../shared/lib', 'lab1/part1/lib');
    const pushed = history({ [key('lib')]: await localHash('lib') });
    const unchanged = await pull(makeConfig(pushed, { dirs }), { 'lib/a.py': '1' }, ['lib/publicdata']);
    expect(unchanged.result.sourcesDropped ?? 0).toBe(0);
    expect(unchanged.drift.flatMap((d) => d.partsDrift.flatMap((p) => p.trustDrops ?? []))).toEqual([]);
  });

  it('budget before reads: an escaping directory over the link budget is not compared and its files are not read', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    const pushed = await dirLinkLeavingPart();
    const saved = DEFAULT_FOLLOW_LIMITS.maxBytes;
    DEFAULT_FOLLOW_LIMITS.maxBytes = 1;
    const readFile = vi.spyOn(fs, 'readFile');
    try {
      const target = path.join(root, 'shared/data/a.csv');
      const first = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1', 'startercode/data/a.csv': 'x,y' });
      expect(readFile.mock.calls.map(([f]) => String(f))).not.toContain(target);
      expect(first.warnings).toContainEqual(expect.objectContaining({
        code: 'symlink_skipped', data: expect.objectContaining({ path: 'startercode/data/a.csv', reason: 'escapes_part' }),
      }));
      expect(first.entry?.content_source?.[key('startercode')]).toBeUndefined();
      // Control: within the budget the same comparison does read the file.
      DEFAULT_FOLLOW_LIMITS.maxBytes = saved;
      readFile.mockClear();
      await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1', 'startercode/data/a.csv': 'x,y' });
      expect(readFile.mock.calls.map(([f]) => String(f))).toContain(target);
    } finally {
      readFile.mockRestore();
      DEFAULT_FOLLOW_LIMITS.maxBytes = saved;
    }
  });

  it.skipIf(process.getuid?.() === 0)('unreadable escaping listing: EACCES is reported as unreadable and drops trust, the drift check does not throw', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    const pushed = await dirLinkLeavingPart();
    await writeFiles('shared/data/sub', { 'b.csv': 'b' });
    pushed.content_state[key('startercode')] = await localHash('startercode');
    const locked = path.join(root, 'shared/data/sub');
    await fs.chmod(locked, 0o000);
    try {
      const first = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1', 'startercode/data/a.csv': 'x,y' });
      expect(first.warnings).not.toContainEqual(expect.objectContaining({ code: 'content_drift_skipped' }));
      expect(first.drift).toHaveLength(1);
      expect(first.drift[0].partsDrift[0].unsyncedSkips).toContainEqual(expect.objectContaining({ reason: 'unreadable' }));
      expect(first.entry?.content_source?.[key('startercode')]).toBeUndefined();
      // Reported once, as reached through a symlink, naming the folder.
      const unreadable = first.messages.filter((msg) => msg.includes('Could not read'));
      expect(unreadable).toHaveLength(1);
      expect(unreadable[0]).toContain('startercode/data/sub');
      expect(unreadable[0]).toContain('reached through a symlink');
      expect(first.drift[0].partsDrift[0].unsyncedSkips?.filter((u) => u.reason === 'unreadable')).toHaveLength(1);
    } finally {
      await fs.chmod(locked, 0o755);
    }
  });

  it.skipIf(process.getuid?.() === 0)('round 3: an unreadable folder inside the part is reported once by the walk, not blamed on a symlink; trust kept', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    const pushed = await dirLinkLeavingPart();
    const locked = path.join(root, 'lab1/part1/startercode/locked');
    await writeFiles('lab1/part1', { 'startercode/locked/x.txt': 'x' });
    pushed.content_state[key('startercode')] = await localHash('startercode');
    await fs.chmod(locked, 0o000);
    try {
      const first = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1', 'startercode/data/a.csv': 'x,y' });
      const unreadable = first.messages.filter((msg) => msg.includes('Could not read'));
      expect(unreadable).toHaveLength(1);
      expect(unreadable[0]).not.toContain('symlink');
      expect(first.result.sourcesDropped ?? 0).toBe(0);
      expect(first.drift.flatMap((d) => d.partsDrift.flatMap((pd) => pd.trustDrops ?? []))).toEqual([]);
      expect(first.warnings.filter((w) => w.code === 'symlink_skipped')).toEqual([]);
    } finally {
      await fs.chmod(locked, 0o755);
    }
  });

  it('round 3: D6 drop, then Vocareum reverted to match local → pull restores the source; next push with a local edit uploads without verifying', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'shared/data.csv': 'x,y' });
    await link('../shared/data.csv', 'lab1/part1/startercode/data.csv');
    const pushedHash = await localHash('startercode');
    const first = await pull(makeConfig(history({ [key('startercode')]: pushedHash }), { dirs }),
      { 'startercode/a.py': '1', 'startercode/data.csv': 'x,z' });
    expect(first.entry?.content_source?.[key('startercode')]).toBeUndefined();

    const reverted = await pull(makeConfig(first.entry, { dirs }), { 'startercode/a.py': '1', 'startercode/data.csv': 'x,y' });
    expect(reverted.warnings).toEqual([]);
    expect(reverted.result.hashesRefreshed).toBe(1);
    expect(reverted.entry?.content_state[key('startercode')]).toBe(pushedHash);
    expect(reverted.entry?.content_source?.[key('startercode')]).toBe('elite');
    expect(reverted.infos).toContainEqual(expect.stringContaining('Restored the stored source'));

    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    verify.mockClear();
    const [part] = await run(makeConfig(reverted.entry, { dirs }));
    expect(verify).not.toHaveBeenCalled();
    expect(part.blockedDirectories).toBeUndefined();
    expect(part.changedDirectories).toContain('startercode');
  });

  it('round 3b: a history with no content_source at all gets the source once from a clean equal pull, then pulls are no-ops', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    const hash = await localHash('startercode');
    const legacy = history({ [key('startercode')]: hash }, 'none');
    expect(legacy.content_source).toBeUndefined();

    const first = await pull(makeConfig(legacy, { dirs }), { 'startercode/a.py': '1' });
    expect(first.result.hashesRefreshed).toBe(1);
    expect(first.entry?.content_state[key('startercode')]).toBe(hash);
    expect(first.entry?.content_source?.[key('startercode')]).toBe('elite');
    expect(first.infos).toContainEqual(expect.stringContaining('Restored the stored source'));

    const second = await pull(makeConfig(first.entry, { dirs }), { 'startercode/a.py': '1' });
    expect(second.result.hashesRefreshed ?? 0).toBe(0);
    expect(second.entry).toBeUndefined();
  });

  it('round 3: a skip in the same directory prevents restoring the source when the hash is current', async () => {
    const dirs: DirectoryType[] = ['lib'];
    await writeFiles('lab1/part1', { 'lib/a.py': '1', 'lib/publicdata/p.txt': 'p', 'shared/data.csv': 'x,y' });
    await link('../shared/data.csv', 'lab1/part1/lib/data.csv');
    const pushedHash = await localHash('lib');
    const first = await pull(makeConfig(history({ [key('lib')]: pushedHash }), { dirs }),
      { 'lib/a.py': '1', 'lib/data.csv': 'x,z' }, ['lib/publicdata']);
    expect(first.entry?.content_source?.[key('lib')]).toBeUndefined();

    // Vocareum reverted, but local files under its managed link were not compared.
    const reverted = await pull(makeConfig(first.entry, { dirs }), { 'lib/a.py': '1', 'lib/data.csv': 'x,y' }, ['lib/publicdata']);
    expect(reverted.result.hashesRefreshed ?? 0).toBe(0);
    expect(reverted.entry?.content_source?.[key('lib')]).toBeUndefined();
  });

  it('round 3: a link retargeted between listing and read is not compared, nothing is read, trust drops', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    const pushed = await dirLinkLeavingPart();
    await writeFiles('shared/other', { 'a.csv': 'x,y' });
    const lexical = path.join(root, 'lab1/part1/startercode/data/a.csv');
    const realRealpath = fs.realpath.bind(fs);
    let lexicalCalls = 0;
    let swapped = false;
    const realpath = vi.spyOn(fs, 'realpath').mockImplementation((async (p: string, ...rest: unknown[]) => {
      // The first resolution of the lexical path is the confinement check,
      // before the listing; the second is the compare's re-check, after it.
      if (String(p) === lexical && ++lexicalCalls === 2) {
        // The swap lands after the walk listed the file and before the read.
        swapped = true;
        await fs.unlink(path.join(root, 'lab1/part1/startercode/data'));
        await fs.symlink('../../../shared/other', path.join(root, 'lab1/part1/startercode/data'));
      }
      return (realRealpath as (p: string, ...r: unknown[]) => Promise<string>)(p, ...rest);
    }) as typeof fs.realpath);
    const readFile = vi.spyOn(fs, 'readFile');
    try {
      const first = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1', 'startercode/data/a.csv': 'x,y' });
      expect(swapped).toBe(true);
      const reads = readFile.mock.calls.map(([f]) => String(f));
      expect(reads).not.toContain(path.join(root, 'shared/data/a.csv'));
      expect(reads).not.toContain(path.join(root, 'shared/other/a.csv'));
      expect(first.warnings).toContainEqual(expect.objectContaining({
        code: 'symlink_skipped', data: expect.objectContaining({ path: 'startercode/data/a.csv', reason: 'escapes_part' }),
      }));
      expect(first.entry?.content_source?.[key('startercode')]).toBeUndefined();
    } finally {
      realpath.mockRestore();
      readFile.mockRestore();
    }
  });

  it('D8: a synced directory linked out of the part: equal → compared; Vocareum edit → trust dropped, never written', async () => {
    const dirs: DirectoryType[] = ['startercode'];
    await writeFiles('shared/sc', { 'a.py': '1' });
    await fs.mkdir(path.join(root, 'lab1/part1'), { recursive: true });
    await link('../../shared/sc', 'lab1/part1/startercode');
    const pushed = history({ [key('startercode')]: await localHash('startercode') });

    const equal = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '1' });
    expect(equal.warnings).toEqual([]);
    expect(equal.drift).toEqual([]);

    const edited = await pull(makeConfig(pushed, { dirs }), { 'startercode/a.py': '2' });
    expect(edited.warnings).toContainEqual(expect.objectContaining({
      code: 'symlink_skipped', data: expect.objectContaining({ reason: 'escapes_part' }),
    }));
    expect(edited.entry?.content_source?.[key('startercode')]).toBeUndefined();
    expect(await fs.readFile(path.join(root, 'shared/sc/a.py'), 'utf8')).toBe('1');

    const removed = await pull(makeConfig(pushed, { dirs }), {});
    expect(removed.entry?.content_source?.[key('startercode')]).toBeUndefined();
    expect(await fs.readFile(path.join(root, 'shared/sc/a.py'), 'utf8')).toBe('1');
  });
});
