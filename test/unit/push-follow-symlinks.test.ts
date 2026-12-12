/**
 * Push follows symlinks (issue #34): planning refuses unsafe links per
 * directory and reports followed links (spec R1-R4, R6; scenarios S3, S8,
 * S12, S14, S15, S18).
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
import { calculateDirectoryHash } from '../../src/utils/files';
import { detectChangedDirectories, publishExcludePatterns } from '../../src/core/local-scan';
import { DIAGNOSTIC_SEVERITY, DIRECTORY_BLOCKED_REASONS } from '../../src/core/diagnostics';
import { ENVELOPE_SCHEMA_VERSION } from '../../src/core/report';

const m = vi.hoisted(() => ({
  getCourse: vi.fn(),
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
  listParts: vi.fn(),
  getPart: vi.fn(),
  listRubrics: vi.fn(),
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
