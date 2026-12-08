/**
 * `--replace-hidden` (spec C1; scenarios H11, H11b): the user may let a
 * `hidden-files` refusal on an existing part proceed, deleting the remote dot
 * paths on purpose. Nothing else is overridable: an incomplete check, a
 * verification refusal and a part created in this run stay refused.
 *
 * The real reconcile -> planPush -> executePush path, the real guard and the
 * real `readRemoteDirectory` run against a workspace on disk; only the API
 * modules and git are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Config, PublishHistory, Assignment, DirectoryType, Part } from '../../src/types/config';
import type { VocareumClient } from '../../src/api/client';
import type { FileMap } from '../../src/types/api';
import type { ServiceEvent } from '../../src/core/services/event-sink';
import type { PushIntent, PushPlan, PushRequest } from '../../src/core/services/types';
import type { PublishResult } from '../../src/types/state';
import type { LockedSession } from '../../src/core/session';
import type { RootListing } from '../../src/core/course-architecture';
import { NonInteractivePrompter, type Prompter } from '../../src/core/services/context';
import { planPush, executePush, matchesReplaceHidden } from '../../src/core/services/push-service';
import { semanticFingerprint } from '../../src/core/services/plan-fingerprint';
import { createPartLayoutResolver } from '../../src/core/part-layout';
import { UsageError, exitCodeForCategory } from '../../src/utils/command-failure';
import { hashFileMap } from '../../src/utils/files';

const m = vi.hoisted(() => ({
  getCourse: vi.fn(),
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
  copyAssignment: vi.fn(),
  listParts: vi.fn(),
  getPart: vi.fn(),
  uploadContent: vi.fn(),
  downloadContent: vi.fn(),
  listFiles: vi.fn(),
  probeRemoteDirectory: vi.fn(),
}));

vi.mock('../../src/api/courses', () => ({ getCourse: m.getCourse, updateCourse: vi.fn() }));
vi.mock('../../src/api/assignments', () => ({
  listAssignments: m.listAssignments,
  getAssignment: m.getAssignment,
  copyAssignment: m.copyAssignment,
  updateAssignment: vi.fn(),
}));
vi.mock('../../src/api/parts', () => ({ listParts: m.listParts, getPart: m.getPart, updatePart: vi.fn() }));
vi.mock('../../src/api/rubrics', () => ({ listRubrics: vi.fn(), createRubrics: vi.fn(), updateRubrics: vi.fn() }));
vi.mock('../../src/api/content', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/api/content')>()),
  uploadContent: m.uploadContent,
  downloadContent: m.downloadContent,
  listFiles: m.listFiles,
  probeRemoteDirectory: m.probeRemoteDirectory,
}));
vi.mock('../../src/utils/git', () => ({
  commitChanges: vi.fn(),
  getCommitSha: vi.fn().mockResolvedValue('abc123'),
  getGitUserName: vi.fn().mockResolvedValue('tester'),
}));

const ELITE: RootListing = { rawPages: [['resource/', 'work/']], complete: true };
const REMOTE_P1 = { id: 'p1', seqnum: '0', name: 'p1', deleted: '0', labtype: 'Vocareum Elite' };
const REMOTE_P2 = { id: 'p2', seqnum: '1', name: 'p2', deleted: '0', labtype: 'Vocareum Elite' };

const client = {
  request: vi.fn(async () => { throw new Error('unexpected request'); }),
  events: { emit: vi.fn() },
} as unknown as VocareumClient;

interface ReadOptions {
  zipOnly?: { notUsed: Map<DirectoryType, string> };
  hidden?: boolean;
}
type Fault = (dir: DirectoryType, o: ReadOptions) => void;

let root: string;
/** Vocareum's copy per part, then directory: directory-relative path → bytes. */
let remote: Record<string, Record<string, Record<string, string>>>;
let faults: Record<string, Fault>;
let uploads: Array<{ partId: string; dir: string; files: FileMap }>;

async function writeFiles(rel: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(root, rel, name);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content);
  }
}

const isDotPath = (rel: string): boolean => rel.split('/').some((s) => s.startsWith('.'));

beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-replace-hidden-')));
  await fs.writeFile(path.join(root, 'vocareum.yaml'), 'placeholder: true\n');
  remote = { p1: {}, p2: {} };
  faults = {};
  uploads = [];
  m.getCourse.mockResolvedValue({ id: 'c1', name: 'Course' });
  m.listAssignments.mockResolvedValue([{ id: 'a1', name: 'Lab One' }]);
  m.listParts.mockResolvedValue([REMOTE_P1]);
  m.getAssignment.mockImplementation(async (_c: unknown, _course: string, id: string) => ({ id, name: id, courseid: 'c1' }));
  m.getPart.mockImplementation(async (_c: unknown, _course: string, aid: string, pid: string) => (
    { id: pid, name: pid, seqnum: pid === 'p2' ? '1' : '0', deleted: '0', assignmentid: aid, courseid: 'c1', labtype: 'Vocareum Elite' }
  ));
  m.copyAssignment.mockImplementation(async () => {
    // The template brings a dot directory into the created part.
    remote.p9 = { startercode: { 'a.py': 'template', '.jupyter/x': 'cfg' } };
    return { assignment_id: 'a2', parts: [{ part_id: 'p9', seqnum: '0' }] };
  });
  m.listFiles.mockResolvedValue([]);
  m.probeRemoteDirectory.mockResolvedValue('absent');
  m.downloadContent.mockImplementation(async (
    _c: unknown, _course: string, _a: string, partId: string, dirs: DirectoryType[],
    _arch: unknown, _source: unknown, options: ReadOptions = {},
  ) => {
    const out: FileMap = {};
    for (const d of dirs) {
      faults[`${partId}/${d}`]?.(d, options);
      for (const [rel, body] of Object.entries(remote[partId]?.[d] ?? {})) {
        if (options.hidden === true || !isDotPath(rel)) { out[`${d}/${rel}`] = Buffer.from(body); }
      }
    }
    return out;
  });
  m.uploadContent.mockImplementation(async (
    _c: unknown, _course: string, _a: string, partId: string, dir: string, files: FileMap,
  ) => {
    uploads.push({ partId, dir, files });
    return { succeeded: Object.keys(files), failed: [], directoryHash: '' };
  });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

interface Opts {
  part2?: DirectoryType[];
  /** Add a second assignment (lab2) created from a template in this run. */
  created?: DirectoryType[];
}

function makeConfig(dirs: DirectoryType[], hist: PublishHistory | undefined, opts: Opts = {}): Config {
  const parts: Part[] = [{ part_id: 'p1', path: 'part1', directories: dirs } as Part];
  if (opts.part2 !== undefined) { parts.push({ part_id: 'p2', path: 'part2', directories: opts.part2 } as Part); }
  const assignments: unknown[] = [{
    assignment_id: 'a1', name: 'Lab One', path: 'lab1', create_from_template: false, parts,
  }];
  if (opts.created !== undefined) {
    assignments.push({
      assignment_id: null, name: 'Lab Two', path: 'lab2', create_from_template: true,
      template_assignment_id: 'tmpl-1',
      parts: [{ part_id: null, path: 'part1', directories: opts.created }],
    });
  }
  return {
    version: '1.0',
    vocareum: { org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com' },
    assignments: assignments as Assignment[],
    publish_history: hist ? [hist] : [],
    publish_options: {
      on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false,
      sync_settings: false, sync_rubrics: false, exclude_patterns: [],
    },
  } as unknown as Config;
}

const key = (dir: string, part = 'part1', assignment = 'lab1'): string => path.join(assignment, part, dir);

function history(state: Record<string, string>): PublishHistory {
  return {
    timestamp: '2026-11-01T00:00:00Z', commit_sha: 'x', published_by: 't', status: 'success',
    content_state: state,
  } as PublishHistory;
}

interface Run {
  plan: PushPlan;
  result: PublishResult;
  events: ServiceEvent[];
  history: PublishHistory | undefined;
}

function context(config: Config, events: ServiceEvent[], prompter: Prompter = new NonInteractivePrompter()) {
  return {
    persistedConfig: config,
    effectiveConfig: config,
    configPath: path.join(root, 'vocareum.yaml'),
    workspaceRoot: root,
    events: { emit: (e: ServiceEvent) => { events.push(e); } },
    prompter,
    client,
    partLayouts: createPartLayoutResolver(async () => ELITE),
  };
}

async function push(config: Config, req: PushRequest = {}, prompter?: Prompter): Promise<Run> {
  const events: ServiceEvent[] = [];
  const ctx = context(config, events, prompter);
  const fullReq: PushRequest = { nonInteractive: true, ...req };
  const p = await planPush(ctx, fullReq);
  let written: PublishHistory | undefined;
  const session = {
    applyConfigUpdate: vi.fn(async (u: { publish_history?: PublishHistory[] }) => { written = u.publish_history?.[0]; }),
  } as unknown as LockedSession;
  const result = await executePush(session, ctx, fullReq, p);
  return { plan: p, result, events, history: written };
}

async function plan(config: Config, req: PushRequest = {}): Promise<PushPlan> {
  return planPush(context(config, []), { nonInteractive: true, ...req });
}

const uploadedDirs = (): string[] => uploads.map((u) => `${u.partId}/${u.dir}`).sort();
const blocks = (events: ServiceEvent[]): Array<Record<string, unknown>> =>
  events.filter((e) => e.code === 'directory_blocked').map((e) => e.data as Record<string, unknown>);

function spyPrompter(answer: boolean): Prompter & { confirm: ReturnType<typeof vi.fn> } {
  return {
    confirm: vi.fn(async () => answer),
    choice: vi.fn(async () => { throw new Error('unexpected choice'); }),
    input: vi.fn(async () => { throw new Error('unexpected input'); }),
  };
}

// ── matching (Review focus 3) ────────────────────────────────────────────────

describe('matchesReplaceHidden: which directory a --replace-hidden value names', () => {
  it('a full key matches only that assignment/part/dir', () => {
    expect(matchesReplaceHidden(['lab1/part1/startercode'], 'lab1', 'part1', 'startercode')).toBe(true);
    expect(matchesReplaceHidden(['lab1/part1/startercode'], 'lab1', 'part2', 'startercode')).toBe(false);
    expect(matchesReplaceHidden(['lab1/part1/startercode'], 'lab1', 'part1', 'scripts')).toBe(false);
    expect(matchesReplaceHidden(['lab1/part1/startercode'], 'lab2', 'part1', 'startercode')).toBe(false);
  });

  it('normalises backslashes, a leading ./, repeated and trailing slashes on both sides', () => {
    expect(matchesReplaceHidden(['lab1\\part1\\startercode'], 'lab1', 'part1', 'startercode')).toBe(true);
    expect(matchesReplaceHidden(['./lab1/part1/startercode/'], 'lab1', 'part1', 'startercode')).toBe(true);
    expect(matchesReplaceHidden(['lab1//part1/startercode'], 'lab1/', 'part1/', 'startercode')).toBe(true);
    expect(matchesReplaceHidden(['labs/lab1/p/startercode'], 'labs/lab1', 'p', 'startercode')).toBe(true);
    expect(matchesReplaceHidden(['startercode/'], 'lab1', 'part1', 'startercode')).toBe(true);
  });

  it('a bare directory name matches that directory in every part; a partial key matches nothing', () => {
    expect(matchesReplaceHidden(['startercode'], 'lab1', 'part1', 'startercode')).toBe(true);
    expect(matchesReplaceHidden(['startercode'], 'lab9', 'partX', 'startercode')).toBe(true);
    expect(matchesReplaceHidden(['startercode'], 'lab1', 'part1', 'scripts')).toBe(false);
    expect(matchesReplaceHidden(['part1/startercode'], 'lab1', 'part1', 'startercode')).toBe(false);
    expect(matchesReplaceHidden([], 'lab1', 'part1', 'startercode')).toBe(false);
  });
});

describe('FW2: --replace-hidden values with .. segments, absolute paths or nothing are usage errors', () => {
  async function usage(values: string[]): Promise<UsageError> {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    let caught: unknown;
    try { await plan(makeConfig(['startercode'], undefined), { replaceHidden: values }); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(UsageError);
    return caught as UsageError;
  }

  it('FW2: lab1/../startercode is refused (exit 2), naming the value; nothing uploaded', async () => {
    const error = await usage(['lab1/../startercode']);
    expect(error.message).toContain('lab1/../startercode');
    expect(exitCodeForCategory('usage')).toBe(2);
    expect(uploads).toEqual([]);
  });

  it('FW2: a\\..\\startercode, startercode/.., an absolute path and an empty value are refused', async () => {
    expect((await usage(['a\\..\\startercode'])).message).toContain('a\\..\\startercode');
    expect((await usage(['startercode/..'])).message).toContain('startercode/..');
    expect((await usage(['/lab1/part1/startercode'])).message).toContain('/lab1/part1/startercode');
    expect((await usage(['C:\\lab1\\part1\\startercode'])).message).toContain('C:');
    expect((await usage(['   '])).message).toMatch(/empty/);
  });

  it('FW2: a slashed value is never a bare name, even if it would normalise to one', () => {
    expect(matchesReplaceHidden(['lab1/../startercode'], 'unrelated', 'p', 'startercode')).toBe(false);
    expect(matchesReplaceHidden(['a\\..\\startercode'], 'unrelated', 'p', 'startercode')).toBe(false);
    expect(matchesReplaceHidden(['startercode/.'], 'unrelated', 'p', 'startercode')).toBe(false);
    // Still bare: a leading ./ and a trailing / are not segments.
    expect(matchesReplaceHidden(['startercode/'], 'lab9', 'p', 'startercode')).toBe(true);
    expect(matchesReplaceHidden(['./startercode/'], 'lab9', 'p', 'startercode')).toBe(true);
    expect(matchesReplaceHidden(['.\\startercode\\'], 'lab9', 'p', 'startercode')).toBe(true);
    // The full key still matches its own directory only.
    expect(matchesReplaceHidden(['lab1/part1/startercode'], 'lab1', 'part1', 'startercode')).toBe(true);
    expect(matchesReplaceHidden(['lab1/part1/startercode'], 'lab9', 'part1', 'startercode')).toBe(false);
  });
});

describe('FW3: an allowed replacement carries the total count', () => {
  it('FW3: hiddenReplaced has count; the non-interactive warning says "and N more"; the fingerprint covers count', async () => {
    const dots: Record<string, string> = {};
    for (let i = 0; i < 22; i++) { dots[`.f${String(i).padStart(2, '0')}`] = 'x'; }
    remote.p1.startercode = { 'a.py': '1', ...dots };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const run = await push(makeConfig(['startercode'], undefined), { replaceHidden: ['startercode'] });

    const action = run.plan.execution.reconciliation.assignments[0].parts[0];
    expect(action.hiddenReplaced?.[0].paths).toHaveLength(20);
    expect(action.hiddenReplaced?.[0].count).toBe(22);
    expect(run.plan.intent.assignments[0].parts[0].hiddenReplaced?.[0].count).toBe(22);
    const shown = run.events.find((e) => typeof e.message === 'string' && e.message.startsWith('Replacing dot-named files'));
    expect(shown?.message).toContain('and 2 more');

    const intent = (count: number): PushIntent => ({
      assignments: [{
        path: 'lab1', name: 'Lab One', assignmentId: 'a1', action: 'update',
        parts: [{
          partId: 'p1', path: 'part1', contentHashes: { startercode: 'h' },
          apiArchitecture: 'elite', layoutSource: 'part',
          hiddenReplaced: [{ dir: 'startercode', paths: ['.a'], count }],
        }],
      }],
    } as PushIntent);
    expect(semanticFingerprint(intent(1))).not.toBe(semanticFingerprint(intent(40)));
  });
});

describe('FW4: copy advice is decided from every violating path, before collapsing', () => {
  it('FW4: remote .jupyter/state.json, exclude .jupyter/*.json → refused without copy advice', async () => {
    remote.p1.startercode = { 'a.py': '1', '.jupyter/state.json': '{}' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const config = makeConfig(['startercode'], undefined);
    config.publish_options = { ...config.publish_options, exclude_patterns: ['.jupyter/*.json'] };
    const run = await push(config);

    const block = run.plan.execution.reconciliation.assignments[0].parts[0].blockedDirectories?.[0];
    expect(block).toMatchObject({ dir: 'startercode', reason: 'hidden-files', paths: ['.jupyter/'], copyable: false });
    const message = run.events.find((e) => e.code === 'directory_blocked')?.message ?? '';
    expect(message).toContain('.jupyter/');
    expect(message).not.toMatch(/copy/i);
    expect(message).toContain('--replace-hidden');
  });

  it('FW4: one copyable and one excluded path under the same collapsed name → no copy advice', async () => {
    remote.p1.startercode = { 'a.py': '1', '.jupyter/state.json': '{}', '.jupyter/keep.cfg': 'k' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const config = makeConfig(['startercode'], undefined);
    config.publish_options = { ...config.publish_options, exclude_patterns: ['.jupyter/*.json'] };
    const run = await push(config);
    expect(run.events.find((e) => e.code === 'directory_blocked')?.message).not.toMatch(/copy/i);
  });

  it('FW4: an ordinary remote .env still offers copying', async () => {
    remote.p1.startercode = { 'a.py': '1', '.env': 'e' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const run = await push(makeConfig(['startercode'], undefined));
    expect(run.events.find((e) => e.code === 'directory_blocked')?.message).toMatch(/copy them into/);
  });
});

// ── H11 ──────────────────────────────────────────────────────────────────────

describe('push: --replace-hidden lets a hidden-files refusal on an existing part proceed (C1)', () => {
  it('H11: non-interactive --replace-hidden startercode → upload made, plan records hiddenReplaced', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's', '.git/HEAD': 'ref' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const run = await push(makeConfig(['startercode'], undefined), { replaceHidden: [key('startercode')] });

    expect(uploadedDirs()).toEqual(['p1/startercode']);
    expect(blocks(run.events)).toEqual([]);
    expect(run.result.success).toBe(true);
    const action = run.plan.execution.reconciliation.assignments[0].parts[0];
    expect(action.changedDirectories).toEqual(['startercode']);
    expect(action.blockedDirectories).toBeUndefined();
    expect(action.hiddenReplaced).toEqual([{ dir: 'startercode', paths: ['.cred', '.git/'], count: 2 }]);
    const part = run.plan.intent.assignments[0].parts[0];
    expect(part.hiddenReplaced).toEqual([{ dir: 'startercode', paths: ['.cred', '.git/'], count: 2 }]);
    // The real hash travels with the plan (constraint 15) and the stored value advances.
    expect(part.contentHashes.startercode).toBe(hashFileMap({ 'a.py': '2' }));
    expect(run.history?.content_state?.[key('startercode')]).toBe(hashFileMap({ 'a.py': '2' }));
    // The replacement is on screen before anything runs.
    const shown = run.events.filter((e) => typeof e.message === 'string' && e.message.startsWith('Replacing dot-named files'));
    expect(shown).toHaveLength(1);
    expect(shown[0].message).toContain('.cred');
    expect(shown[0].message).toContain(key('startercode'));
  });

  it('H11: the key the refusal message suggests is one the flag accepts', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const refused = await push(makeConfig(['startercode'], undefined));
    const message = refused.events.find((e) => e.code === 'directory_blocked')?.message ?? '';
    const suggested = /--replace-hidden ([^`]+)`/.exec(message)?.[1];
    expect(suggested).toBeDefined();

    uploads = [];
    const run = await push(makeConfig(['startercode'], undefined), { replaceHidden: [suggested as string] });
    expect(uploadedDirs()).toEqual(['p1/startercode']);
    expect(run.result.success).toBe(true);
  });

  it('H11 interactive: prompt lists paths; accept → upload; decline → directory stays refused, rest of push runs', async () => {
    const dots: Record<string, string> = {};
    for (let i = 0; i < 22; i++) { dots[`.f${String(i).padStart(2, '0')}`] = 'x'; }
    remote.p1.startercode = { 'a.py': '1', ...dots };
    remote.p1.scripts = { 'run.sh': '1' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2', 'scripts/run.sh': '2' });
    const config = (): Config => makeConfig(['startercode', 'scripts'], undefined);

    const yes = spyPrompter(true);
    const accepted = await push(config(), { nonInteractive: false, replaceHidden: ['startercode'] }, yes);
    expect(yes.confirm).toHaveBeenCalledTimes(1);
    const [msg, def] = yes.confirm.mock.calls[0] as [string, boolean];
    expect(def).toBe(false);
    expect(msg).toContain(key('startercode'));
    expect(msg).toContain('.f00');
    expect(msg).toContain('.f19');
    expect(msg).not.toContain('.f20');
    expect(msg).toContain('and 2 more');
    expect(uploadedDirs()).toEqual(['p1/scripts', 'p1/startercode']);
    expect(accepted.result.success).toBe(true);

    uploads = [];
    const no = spyPrompter(false);
    const declined = await push(config(), { nonInteractive: false, replaceHidden: ['startercode'] }, no);
    expect(no.confirm).toHaveBeenCalledTimes(1);
    expect(uploadedDirs()).toEqual(['p1/scripts']);
    expect(blocks(declined.events)).toEqual([
      expect.objectContaining({ directory: 'startercode', reason: 'hidden-files', count: 22 }),
    ]);
    expect(declined.plan.intent.assignments[0].parts[0].hiddenReplaced).toBeUndefined();
    expect(declined.result.success).toBe(false);
    expect(declined.history?.content_state?.[key('startercode')]).toBeUndefined();
  });

  it('H11 interactive: a directory the flag does not name is never prompted for', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2', 'scripts/run.sh': '2' });
    const yes = spyPrompter(true);
    const run = await push(makeConfig(['startercode', 'scripts'], undefined), { nonInteractive: false, replaceHidden: ['scripts'] }, yes);
    expect(yes.confirm).not.toHaveBeenCalled();
    expect(uploadedDirs()).toEqual(['p1/scripts']);
    expect(blocks(run.events)).toEqual([expect.objectContaining({ directory: 'startercode', reason: 'hidden-files' })]);
  });

  it('without the flag nothing is replaced', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const yes = spyPrompter(true);
    const run = await push(makeConfig(['startercode'], undefined), { nonInteractive: false }, yes);
    expect(yes.confirm).not.toHaveBeenCalled();
    expect(uploads).toEqual([]);
    expect(run.result.success).toBe(false);
  });
});

// ── H11b ─────────────────────────────────────────────────────────────────────

describe('push: --replace-hidden never overrides anything but hidden-files on an existing part (H11b)', () => {
  it('H11b: over-budget, verification-refused, and created-part directories stay refused with the flag', async () => {
    // Over budget: the check could not finish (hidden-check-incomplete).
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    faults['p1/startercode'] = (d, o) => { o.zipOnly?.notUsed.set(d, 'listing_over_budget'); };
    // Verification refused: an untrusted stored hash that Vocareum's copy does not match.
    remote.p1.scripts = { 'run.sh': 'changed-on-vocareum', '.env': 'e' };
    // A healthy existing directory, so the run proceeds.
    remote.p1.lib = { 'u.py': '1' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2', 'scripts/run.sh': '2', 'lib/u.py': '2' });
    await writeFiles('lab2/part1', { 'startercode/a.py': 'mine' });
    const config = makeConfig(['startercode', 'scripts', 'lib'], history({ [key('scripts')]: hashFileMap({ 'run.sh': 'v1' }) }), {
      created: ['startercode'],
    });

    const yes = spyPrompter(true);
    const run = await push(config, {
      nonInteractive: false,
      // The bare name also names the created part's startercode (lab2), which must stay refused.
      replaceHidden: [key('startercode'), key('scripts'), 'lib', 'startercode'],
    }, yes);

    // Neither refusal is hidden-files on an existing part, so the user is never asked.
    expect(yes.confirm).not.toHaveBeenCalled();
    expect(uploadedDirs()).toEqual(['p1/lib']);
    const reasons = blocks(run.events).map((b) => `${String(b.part_id)}/${String(b.directory)}:${String(b.reason)}`).sort();
    expect(reasons).toEqual([
      'p1/scripts:layout-unverified',
      'p1/startercode:hidden-check-incomplete',
      'p9/startercode:hidden-files',
    ]);
    for (const a of run.plan.intent.assignments) {
      for (const p of a.parts) { expect(p.hiddenReplaced).toBeUndefined(); }
    }
    expect(run.result.success).toBe(false);
  });
});

// ── unmatched values ─────────────────────────────────────────────────────────

describe('push: a --replace-hidden value that names nothing planned is a usage error', () => {
  async function expectUsage(config: Config, values: string[], fragment: string): Promise<void> {
    let caught: unknown;
    try { await plan(config, { replaceHidden: values }); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(UsageError);
    expect(exitCodeForCategory('usage')).toBe(2);
    expect((caught as Error).message).toContain(fragment);
  }

  it('unmatched --replace-hidden value → exit 2', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    await expectUsage(makeConfig(['startercode'], undefined), [key('startercode'), 'lab1/part9/startercode'], 'lab1/part9/startercode');
    await expectUsage(makeConfig(['startercode'], undefined), ['scripts'], 'scripts');
    expect(uploads).toEqual([]);
  });

  it('a directory with no local change is not planned, so naming it is unmatched', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    const config = makeConfig(['startercode'], history({ [key('startercode')]: hashFileMap({ 'a.py': '1' }) }));
    // Trusted (push-recorded) and unchanged: nothing to upload.
    config.publish_history[0].content_source = { [key('startercode')]: 'push' };
    await expectUsage(config, [key('startercode')], key('startercode'));
  });

  it('a value matching only a created part\'s directory is unmatched', async () => {
    remote.p1.lib = { 'u.py': '1' };
    await writeFiles('lab1/part1', { 'lib/u.py': '2' });
    await writeFiles('lab2/part1', { 'startercode/a.py': 'mine' });
    const config = makeConfig(['lib'], undefined, { created: ['startercode'] });
    await expectUsage(config, [key('startercode', 'part1', 'lab2')], key('startercode', 'part1', 'lab2'));
    expect(m.copyAssignment).not.toHaveBeenCalled();
  });

  it('a value matching a planned but otherwise refused directory is not a usage error', async () => {
    remote.p1.startercode = { 'a.py': '1' };
    faults['p1/startercode'] = (d, o) => { o.zipOnly?.notUsed.set(d, 'listing_over_budget'); };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const p = await plan(makeConfig(['startercode'], undefined), { replaceHidden: ['startercode'] });
    expect(p.execution.reconciliation.assignments[0].parts[0].blockedDirectories).toEqual([
      expect.objectContaining({ dir: 'startercode', reason: 'hidden-check-incomplete' }),
    ]);
  });
});

// ── Review focus 3 ───────────────────────────────────────────────────────────

describe('push: a bare directory name', () => {
  it('Review focus 3: bare name allows the directory in every matched part', async () => {
    m.listParts.mockResolvedValue([REMOTE_P1, REMOTE_P2]);
    remote.p1.startercode = { 'a.py': '1', '.x': 's' };
    remote.p2.startercode = { 'b.py': '1', '.y/z': 's' };
    remote.p1.scripts = { 'run.sh': '1', '.keep': 'k' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2', 'scripts/run.sh': '2' });
    await writeFiles('lab1/part2', { 'startercode/b.py': '2' });
    const run = await push(makeConfig(['startercode', 'scripts'], undefined, { part2: ['startercode'] }), {
      replaceHidden: ['startercode'],
    });

    expect(uploadedDirs()).toEqual(['p1/startercode', 'p2/startercode']);
    expect(blocks(run.events)).toEqual([expect.objectContaining({ part_id: 'p1', directory: 'scripts', reason: 'hidden-files' })]);
    const parts = run.plan.intent.assignments[0].parts;
    expect(parts.find((p) => p.path === 'part1')?.hiddenReplaced).toEqual([{ dir: 'startercode', paths: ['.x'], count: 1 }]);
    expect(parts.find((p) => p.path === 'part2')?.hiddenReplaced).toEqual([{ dir: 'startercode', paths: ['.y/'], count: 1 }]);
  });
});

// ── fingerprint ──────────────────────────────────────────────────────────────

describe('push: the plan fingerprint covers --replace-hidden (constraint 15)', () => {
  it('fingerprint changes with hiddenReplaced', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const refused = await plan(makeConfig(['startercode'], undefined), { dryRun: true });
    const allowed = await plan(makeConfig(['startercode'], undefined), { dryRun: true, replaceHidden: ['startercode'] });
    const again = await plan(makeConfig(['startercode'], undefined), { dryRun: true, replaceHidden: ['startercode'] });
    expect(allowed.semanticFingerprint).not.toBe(refused.semanticFingerprint);
    expect(again.semanticFingerprint).toBe(allowed.semanticFingerprint);

    // The record alone shifts it, and its order does not.
    const intent = (hiddenReplaced?: Array<{ dir: DirectoryType; paths: string[]; count: number }>): PushIntent => ({
      assignments: [{
        path: 'lab1', name: 'Lab One', assignmentId: 'a1', action: 'update',
        parts: [{
          partId: 'p1', path: 'part1', contentHashes: { startercode: 'h', scripts: 'g' },
          apiArchitecture: 'elite', layoutSource: 'part',
          ...(hiddenReplaced !== undefined ? { hiddenReplaced } : {}),
        }],
      }],
    } as PushIntent);
    const none = semanticFingerprint(intent());
    const one = semanticFingerprint(intent([{ dir: 'startercode', paths: ['.cred'], count: 1 }]));
    const other = semanticFingerprint(intent([{ dir: 'startercode', paths: ['.env'], count: 1 }]));
    const both = semanticFingerprint(intent([{ dir: 'startercode', paths: ['.cred'], count: 1 }, { dir: 'scripts', paths: ['.k'], count: 1 }]));
    const swapped = semanticFingerprint(intent([{ dir: 'scripts', paths: ['.k'], count: 1 }, { dir: 'startercode', paths: ['.cred'], count: 1 }]));
    expect(new Set([none, one, other, both]).size).toBe(4);
    expect(swapped).toBe(both);
  });
});
