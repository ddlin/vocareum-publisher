/**
 * Push execution with per-part layout: the intent carries the layout, the
 * executor uploads through it, and history records each directory's
 * `content_source` per the writer table (spec "Hash provenance and
 * verification", "Push"; scenarios S14, S15, S21, S23-S26, S35, S49, S50, S64).
 *
 * The real reconcile -> planPush -> executePush path and the real uploader run
 * against a workspace on disk. Only the API modules and git are faked:
 * `uploadContent`, `downloadContent` (the verification and hidden-files guard read), `listFiles` and
 * `probeRemoteDirectory` are spies, and the root listing goes through a
 * resolver over a fake lister.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Config, PublishHistory, Assignment, DirectoryType, Part } from '../../src/types/config';
import type { VocareumClient } from '../../src/api/client';
import type { FileMap } from '../../src/types/api';
import type { ServiceEvent } from '../../src/core/services/event-sink';
import type { PushPlan, PushRequest } from '../../src/core/services/types';
import type { PublishResult } from '../../src/types/state';
import type { LockedSession } from '../../src/core/session';
import type { RootListing } from '../../src/core/course-architecture';
import { NonInteractivePrompter } from '../../src/core/services/context';
import { planPush, executePush } from '../../src/core/services/push-service';
import { createPartLayoutResolver } from '../../src/core/part-layout';
import { calculateDirectoryHash, hashFileMap } from '../../src/utils/files';
import { publishExcludePatterns, PUSH_INCOMPLETE_MARKER, INCOMPLETE_PULL_MARKER } from '../../src/core/local-scan';

const m = vi.hoisted(() => ({
  getCourse: vi.fn(),
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
  copyAssignment: vi.fn(),
  listParts: vi.fn(),
  getPart: vi.fn(),
  updatePart: vi.fn(),
  listRubrics: vi.fn(),
  uploadContent: vi.fn(),
  downloadContent: vi.fn(),
  listFiles: vi.fn(),
  probeRemoteDirectory: vi.fn(),
  syncDirectory: vi.fn(),
}));

vi.mock('../../src/api/courses', () => ({ getCourse: m.getCourse, updateCourse: vi.fn() }));
vi.mock('../../src/api/assignments', () => ({
  listAssignments: m.listAssignments,
  getAssignment: m.getAssignment,
  copyAssignment: m.copyAssignment,
  updateAssignment: vi.fn(),
}));
vi.mock('../../src/api/parts', () => ({ listParts: m.listParts, getPart: m.getPart, updatePart: m.updatePart }));
vi.mock('../../src/api/rubrics', () => ({ listRubrics: m.listRubrics, createRubrics: vi.fn(), updateRubrics: vi.fn() }));
vi.mock('../../src/api/content', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/api/content')>()),
  uploadContent: m.uploadContent,
  downloadContent: m.downloadContent,
  listFiles: m.listFiles,
  probeRemoteDirectory: m.probeRemoteDirectory,
}));
// The real uploader, wrapped so its arguments can be asserted.
vi.mock('../../src/core/uploader', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/core/uploader')>();
  m.syncDirectory.mockImplementation(real.syncDirectory);
  return { ...real, syncDirectory: (...args: unknown[]) => m.syncDirectory(...args) };
});
vi.mock('../../src/utils/git', () => ({
  commitChanges: vi.fn(),
  getCommitSha: vi.fn().mockResolvedValue('abc123'),
  getGitUserName: vi.fn().mockResolvedValue('tester'),
}));

const ELITE: RootListing = { rawPages: [['resource/', 'work/']], complete: true };
const CONTAINER: RootListing = { rawPages: [['resource/', 'voc/', 'work/']], complete: true };
const OTHER_HASH = 'a'.repeat(64);

const client = {
  request: vi.fn(async () => { throw new Error('unexpected request'); }),
  events: { emit: vi.fn() },
} as unknown as VocareumClient;

let root: string;
/** Root listing per part ID (an Error makes the listing fail). */
let roots: Record<string, RootListing | Error>;
let lister: ReturnType<typeof vi.fn>;
/** Vocareum's copy, per directory, as directory-relative path → bytes. */
let remote: Record<string, Record<string, string>>;
let uploads: Array<{ partId: string; dir: string; files: FileMap }>;
/** Throw from uploadContent for these directories. */
let uploadThrows: Set<string>;

async function writeFiles(rel: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(root, rel, name);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content);
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-push-layout-')));
  await fs.writeFile(path.join(root, 'vocareum.yaml'), 'placeholder: true\n');
  roots = { p1: ELITE };
  remote = {};
  uploads = [];
  uploadThrows = new Set();
  lister = vi.fn(async (_a: string, p: string) => {
    const r = roots[p];
    if (r === undefined) { throw new Error(`no root fixture for ${p}`); }
    if (r instanceof Error) { throw r; }
    return r;
  });
  m.getCourse.mockResolvedValue({ id: 'c1', name: 'Course' });
  m.listAssignments.mockResolvedValue([{ id: 'a1', name: 'Lab One' }]);
  m.listParts.mockResolvedValue([{ id: 'p1', seqnum: '0', name: 'p1', deleted: '0', labtype: 'Vocareum Elite' }]);
  m.getAssignment.mockImplementation(async (_c: unknown, _course: string, id: string) => ({ id, name: id, courseid: 'c1' }));
  m.getPart.mockImplementation(async (_c: unknown, _course: string, aid: string, pid: string) => (
    { id: pid, name: 'Old name', seqnum: '0', deleted: '0', assignmentid: aid, courseid: 'c1', labtype: 'Vocareum Elite' }
  ));
  m.updatePart.mockResolvedValue({});
  m.listRubrics.mockResolvedValue([]);
  m.listFiles.mockResolvedValue([]);
  m.probeRemoteDirectory.mockResolvedValue('absent');
  m.downloadContent.mockImplementation(async (
    _c: unknown, _course: string, _a: string, _p: string, dirs: DirectoryType[],
  ) => {
    const out: FileMap = {};
    for (const d of dirs) {
      for (const [rel, body] of Object.entries(remote[d] ?? {})) { out[`${d}/${rel}`] = Buffer.from(body); }
    }
    return out;
  });
  m.uploadContent.mockImplementation(async (
    _c: unknown, _course: string, _a: string, partId: string, dir: string, files: FileMap,
  ) => {
    uploads.push({ partId, dir, files });
    if (uploadThrows.has(dir)) { throw new Error('chunk 2 of 3 failed'); }
    remote[dir] = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.toString()]));
    return { succeeded: Object.keys(files), failed: [], directoryHash: '' };
  });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

// ── config & history ──────────────────────────────────────────────────────────

interface Opts {
  architecture?: 'elite' | 'container';
  syncSettings?: boolean;
  syncDeletes?: boolean;
  name?: string;
  labtype?: string;
  create?: boolean;
}

function makeConfig(dirs: DirectoryType[], hist: PublishHistory | undefined, opts: Opts = {}): Config {
  return {
    version: '1.0',
    vocareum: {
      org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com',
      ...(opts.architecture !== undefined ? { architecture: opts.architecture } : {}),
      ...(opts.create === true ? { template_assignment_id: 'tmpl-9' } : {}),
    },
    assignments: [{
      assignment_id: opts.create === true ? null : 'a1',
      name: 'Lab One', path: 'lab1', create_from_template: opts.create === true,
      parts: [{
        part_id: opts.create === true ? null : 'p1', path: 'part1', directories: dirs,
        ...(opts.name !== undefined ? { name: opts.name } : {}),
        ...(opts.labtype !== undefined ? { settings: { labtype: opts.labtype } } : {}),
      } as Part],
    }] as Assignment[],
    publish_history: hist ? [hist] : [],
    publish_options: {
      on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: opts.syncDeletes ?? false,
      sync_settings: opts.syncSettings ?? false, sync_rubrics: false, exclude_patterns: [],
    },
  } as unknown as Config;
}

const key = (dir: string): string => path.join('lab1', 'part1', dir);

async function localHash(dir: DirectoryType): Promise<string> {
  return calculateDirectoryHash(path.join(root, key(dir)), publishExcludePatterns(makeConfig([], undefined)), { workspaceRoot: root });
}

function remoteHash(dir: string): string {
  return hashFileMap(remote[dir] ?? {});
}

function history(state: Record<string, string>, sources: Record<string, 'push' | 'elite' | 'container'> = {}): PublishHistory {
  return {
    timestamp: '2026-11-01T00:00:00Z', commit_sha: 'x', published_by: 't', status: 'success',
    content_state: state,
    ...(Object.keys(sources).length > 0 ? { content_source: sources } : {}),
  } as PublishHistory;
}

interface Run {
  plan: PushPlan;
  result: PublishResult;
  events: ServiceEvent[];
  /** The entry written, or undefined when none was. */
  history: PublishHistory | undefined;
  applyConfigUpdate: ReturnType<typeof vi.fn>;
}

async function push(config: Config, req: PushRequest = {}): Promise<Run> {
  const events: ServiceEvent[] = [];
  const ctx = {
    persistedConfig: config,
    effectiveConfig: config,
    configPath: path.join(root, 'vocareum.yaml'),
    workspaceRoot: root,
    events: { emit: (e: ServiceEvent) => { events.push(e); } },
    prompter: new NonInteractivePrompter(),
    client,
    partLayouts: createPartLayoutResolver(lister as unknown as (a: string, p: string) => Promise<RootListing>),
  };
  const fullReq: PushRequest = { nonInteractive: true, ...req };
  const plan = await planPush(ctx, fullReq);
  let written: PublishHistory | undefined;
  const applyConfigUpdate = vi.fn(async (u: { publish_history?: PublishHistory[] }) => {
    written = u.publish_history?.[0];
  });
  const session = { applyConfigUpdate } as unknown as LockedSession;
  const result = await executePush(session, ctx, fullReq, plan);
  return { plan, result, events, history: written, applyConfigUpdate };
}

/** The next run's config: the same, with the entry this run wrote as history. */
function next(config: Config, run: Run): Config {
  return { ...config, publish_history: run.history ? [run.history] : config.publish_history };
}

const uploadedDirs = (): string[] => uploads.map((u) => u.dir);
const blocked = (events: ServiceEvent[]): ServiceEvent[] => events.filter((e) => e.code === 'directory_blocked');
/** Verification's own info lines; the hidden-files guard's read emits none. */
const verifications = (events: ServiceEvent[]): ServiceEvent[] =>
  events.filter((e) => typeof e.message === 'string' && e.message.startsWith("Checking Vocareum's copy"));
const intentPart = (plan: PushPlan) => plan.intent.assignments[0].parts[0];

// ── update path ───────────────────────────────────────────────────────────────

describe('push execution: verified, refused and trusted directories', () => {
  it('S15: legacy hash equal to remote, scripts edited → verified, uploaded, content_source[key] = push; a second push of another change → no verification (only the hidden-files guard reads)', async () => {
    remote.scripts = { 'run.sh': 'v1' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2' });
    const config = makeConfig(['scripts'], history({ [key('scripts')]: remoteHash('scripts') }));

    const first = await push(config);
    expect(m.downloadContent).toHaveBeenCalledTimes(1);
    expect(uploadedDirs()).toEqual(['scripts']);
    expect(first.result.success).toBe(true);
    expect(first.history?.content_state?.[key('scripts')]).toBe(await localHash('scripts'));
    expect(first.history?.content_source).toEqual({ [key('scripts')]: 'push' });

    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v3' });
    m.downloadContent.mockClear();
    const second = await push(next(config, first));
    // One read: the hidden-files guard's (spec U1), not a verification.
    expect(verifications(second.events)).toEqual([]);
    expect(m.downloadContent).toHaveBeenCalledTimes(1);
    expect(uploadedDirs()).toEqual(['scripts', 'scripts']);
    expect(second.history?.content_source).toEqual({ [key('scripts')]: 'push' });
    expect(second.history?.content_state?.[key('scripts')]).toBe(await localHash('scripts'));

    // S26: nothing changed after that → no history entry.
    const third = await push(next(config, second));
    expect(third.applyConfigUpdate).not.toHaveBeenCalled();
    expect(third.history).toBeUndefined();
    expect(uploads).toHaveLength(2);
  });

  it('S14 (execution): blocked scripts not uploaded (spy), run partial, part settings PUT sent', async () => {
    remote.scripts = { 'grade.sh': 'echo grade' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1' });
    const emptyHash = await calculateDirectoryHash(path.join(root, 'missing'), [], { workspaceRoot: root });
    const config = makeConfig(['scripts'], history({ [key('scripts')]: emptyHash }), { syncSettings: true, name: 'New name' });
    const run = await push(config);

    expect(uploads).toEqual([]);
    expect(m.updatePart).toHaveBeenCalled();
    const [b] = blocked(run.events);
    expect(b.data).toMatchObject({ part_id: 'p1', directory: 'scripts', reason: 'layout-unverified' });
    expect(b.message).toContain(`key \`${key('scripts')}\``);
    expect(run.result.success).toBe(false);
    expect(run.history?.status).toBe('failed');
    expect(run.history?.content_state?.[key('scripts')]).toBe(emptyHash);
    expect(run.history?.content_source ?? {}).not.toHaveProperty(key('scripts'));
  });

  it('S49 (execution): one refused dir, the other dir of the part uploaded, settings pushed', async () => {
    remote.startercode = { 'a.py': '1' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1', 'startercode/a.py': '2' });
    m.downloadContent.mockImplementationOnce(async () => { throw new Error('socket hang up'); });
    const config = makeConfig(['scripts', 'startercode'], history({
      [key('scripts')]: OTHER_HASH, [key('startercode')]: hashFileMap({ 'a.py': '1' }),
    }), { syncSettings: true, name: 'New name' });
    const run = await push(config);

    expect(uploadedDirs()).toEqual(['startercode']);
    expect(m.updatePart).toHaveBeenCalled();
    expect(blocked(run.events).map((e) => e.data)).toEqual([
      expect.objectContaining({ directory: 'scripts', reason: 'layout-unverified' }),
    ]);
    expect(run.result.success).toBe(false);
    expect(run.history?.content_source).toEqual({ [key('startercode')]: 'push' });
    expect(run.history?.content_state?.[key('scripts')]).toBe(OTHER_HASH);
  });

  it('S49 (execution): with abort_on_error the run stops at the first block as today', async () => {
    remote.startercode = { 'a.py': '1' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1', 'startercode/a.py': '2' });
    m.downloadContent.mockImplementationOnce(async () => { throw new Error('socket hang up'); });
    const config = makeConfig(['scripts', 'startercode'], history({
      [key('scripts')]: OTHER_HASH, [key('startercode')]: hashFileMap({ 'a.py': '1' }),
    }));
    const run = await push(config, { abortOnError: true });
    expect(uploads).toEqual([]);
    expect(run.result.success).toBe(false);
    expect(run.history?.content_source ?? {}).toEqual({});
  });

  it('S21: uploadContent throws mid-chunk after a verified legacy hash → push-incomplete + push; next plan retries without verify', async () => {
    remote.scripts = { 'run.sh': 'v1' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2' });
    uploadThrows.add('scripts');
    const config = makeConfig(['scripts'], history({ [key('scripts')]: remoteHash('scripts') }));
    const first = await push(config);
    expect(m.downloadContent).toHaveBeenCalledTimes(1);
    expect(first.history?.content_state?.[key('scripts')]).toBe(PUSH_INCOMPLETE_MARKER);
    expect(first.history?.content_source).toEqual({ [key('scripts')]: 'push' });

    uploadThrows.clear();
    m.downloadContent.mockClear();
    const second = await push(next(config, first));
    // One read: the hidden-files guard's (spec U1), not a verification.
    expect(verifications(second.events)).toEqual([]);
    expect(m.downloadContent).toHaveBeenCalledTimes(1);
    expect(uploadedDirs()).toEqual(['scripts', 'scripts']);
    expect(second.history?.content_state?.[key('scripts')]).toBe(await localHash('scripts'));
    expect(second.history?.content_source).toEqual({ [key('scripts')]: 'push' });
  });

  it('S21: uploadContent throws with an elite source under a part layout → push-incomplete + push; next plan retries without verify', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2' });
    uploadThrows.add('scripts');
    const config = makeConfig(['scripts'], history({ [key('scripts')]: OTHER_HASH }, { [key('scripts')]: 'elite' }));
    const first = await push(config);
    // One read: the hidden-files guard's (spec U1), not a verification.
    expect(verifications(first.events)).toEqual([]);
    expect(m.downloadContent).toHaveBeenCalledTimes(1);
    expect(first.history?.content_state?.[key('scripts')]).toBe(PUSH_INCOMPLETE_MARKER);
    expect(first.history?.content_source).toEqual({ [key('scripts')]: 'push' });

    uploadThrows.clear();
    const second = await push(next(config, first));
    expect(verifications(second.events)).toEqual([]);
    expect(m.downloadContent).toHaveBeenCalledTimes(2);
    expect(uploadedDirs()).toEqual(['scripts', 'scripts']);
    expect(second.history?.content_source).toEqual({ [key('scripts')]: 'push' });
  });

  it('S35: hand-set content_source push on a refused dir + local change → uploaded without verification', async () => {
    remote.scripts = { 'grade.sh': 'remote only' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'echo 1' });
    const config = makeConfig(['scripts'], history({ [key('scripts')]: OTHER_HASH }, { [key('scripts')]: 'push' }));
    const run = await push(config);
    // One read: the hidden-files guard's (spec U1), not a verification.
    expect(verifications(run.events)).toEqual([]);
    expect(m.downloadContent).toHaveBeenCalledTimes(1);
    expect(uploadedDirs()).toEqual(['scripts']);
    expect(run.history?.content_source).toEqual({ [key('scripts')]: 'push' });
  });

  it('S50: file edited during uploadContent → stored hash = hashFileMap(sent map)', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'sent' });
    m.uploadContent.mockImplementationOnce(async (
      _c: unknown, _course: string, _a: string, partId: string, dir: string, files: FileMap,
    ) => {
      uploads.push({ partId, dir, files });
      await writeFiles('lab1/part1', { 'scripts/run.sh': 'edited during the upload' });
      return { succeeded: Object.keys(files), failed: [], directoryHash: '' };
    });
    const config = makeConfig(['scripts'], history({ [key('scripts')]: OTHER_HASH }, { [key('scripts')]: 'push' }));
    const run = await push(config);
    expect(uploads[0].files['run.sh'].toString()).toBe('sent');
    expect(run.history?.content_state?.[key('scripts')]).toBe(hashFileMap({ 'run.sh': 'sent' }));
    expect(run.history?.content_state?.[key('scripts')]).not.toBe(await localHash('scripts'));
    expect(run.history?.content_source).toEqual({ [key('scripts')]: 'push' });
  });

  it('S25c: dir with only .gitkeep, no history key → early return, no push source; adding a file → the next plan verifies', async () => {
    await writeFiles('lab1/part1', { 'startercode/.gitkeep': '' });
    const config = makeConfig(['startercode'], undefined);
    const first = await push(config);
    expect(m.uploadContent).not.toHaveBeenCalled();
    expect(first.history?.content_state?.[key('startercode')]).toBe(await localHash('startercode'));
    expect(first.history?.content_source ?? {}).not.toHaveProperty(key('startercode'));

    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    const second = await push(next(config, first));
    expect(m.downloadContent).toHaveBeenCalledTimes(1);
    // Vocareum's copy is empty, as the stored empty hash says: verified, uploaded.
    expect(uploadedDirs()).toEqual(['startercode']);
    expect(second.history?.content_source).toEqual({ [key('startercode')]: 'push' });
  });

  it('S25c: an early return deletes a source the previous entry carried for that key', async () => {
    await writeFiles('lab1/part1', { 'startercode/.gitkeep': '' });
    const config = makeConfig(['startercode'], history({ [key('startercode')]: OTHER_HASH }, { [key('startercode')]: 'push' }));
    const run = await push(config);
    expect(m.uploadContent).not.toHaveBeenCalled();
    expect(run.history?.content_state?.[key('startercode')]).toBe(await localHash('startercode'));
    expect(run.history?.content_source ?? {}).not.toHaveProperty(key('startercode'));
  });

  it('S25b (execution): legacy untrusted asnlib refused by the guard → value and source unchanged after the run', async () => {
    roots.p1 = new Error('VOCAREUM-ERROR: heavy traffic');
    await writeFiles('lab1/part1', { 'asnlib/grader.py': 'v2', 'startercode/a.py': '1' });
    const config = makeConfig(['asnlib', 'startercode'], history(
      { [key('asnlib')]: OTHER_HASH, [key('startercode')]: 'b'.repeat(64) },
      { [key('startercode')]: 'push' },
    ));
    const run = await push(config);
    // The root listing failed, so the layout is unproven: the hidden-files
    // guard cannot read startercode and refuses it too (spec U4).
    expect(blocked(run.events).map((e) => (e.data as { reason: string }).reason))
      .toEqual(['container-asnlib', 'hidden-check-incomplete']);
    expect(uploadedDirs()).toEqual([]);
    expect(run.history?.content_state?.[key('asnlib')]).toBe(OTHER_HASH);
    expect(run.history?.content_source ?? {}).not.toHaveProperty(key('asnlib'));
  });

  it('asnlib refused with a trusted value → push-incomplete with source push', async () => {
    roots.p1 = new Error('VOCAREUM-ERROR: heavy traffic');
    await writeFiles('lab1/part1', { 'asnlib/grader.py': 'v2' });
    const config = makeConfig(['asnlib'], history({ [key('asnlib')]: OTHER_HASH }, { [key('asnlib')]: 'push' }));
    const run = await push(config);
    expect(uploads).toEqual([]);
    expect(run.history?.content_state?.[key('asnlib')]).toBe(PUSH_INCOMPLETE_MARKER);
    expect(run.history?.content_source).toEqual({ [key('asnlib')]: 'push' });
  });

  it('asnlib refused with no stored value → stays new (no value, no source)', async () => {
    roots.p1 = new Error('VOCAREUM-ERROR: heavy traffic');
    await writeFiles('lab1/part1', { 'asnlib/grader.py': 'v2', 'startercode/a.py': '1' });
    const config = makeConfig(['asnlib', 'startercode'], history({ [key('startercode')]: 'b'.repeat(64) }, { [key('startercode')]: 'push' }));
    const run = await push(config);
    expect(run.history?.content_state ?? {}).not.toHaveProperty(key('asnlib'));
    expect(run.history?.content_source ?? {}).not.toHaveProperty(key('asnlib'));
  });

  it('Review Focus 1: dry run with an untrusted changed dir → downloadContent called, config file unchanged', async () => {
    remote.scripts = { 'run.sh': 'v1' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2' });
    const before = await fs.readFile(path.join(root, 'vocareum.yaml'), 'utf8');
    const config = makeConfig(['scripts'], history({ [key('scripts')]: remoteHash('scripts') }));
    const run = await push(config, { dryRun: true });
    expect(m.downloadContent).toHaveBeenCalledTimes(1);
    expect(uploads).toEqual([]);
    expect(run.applyConfigUpdate).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(root, 'vocareum.yaml'), 'utf8')).toBe(before);
  });

  it('Review Focus 3: 1.6 history without content_source, push one dir → new entry content_source has only that key; other content_state keys carried', async () => {
    remote.scripts = { 'run.sh': 'v1' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2', 'startercode/a.py': '1' });
    const config = makeConfig(['scripts', 'startercode'], history({
      [key('scripts')]: remoteHash('scripts'),
      [key('startercode')]: await localHash('startercode'),
      'old/part1/scripts': OTHER_HASH,
    }));
    const run = await push(config);
    expect(uploadedDirs()).toEqual(['scripts']);
    expect(run.history?.content_source).toEqual({ [key('scripts')]: 'push' });
    expect(run.history?.content_state).toEqual({
      [key('scripts')]: await localHash('scripts'),
      [key('startercode')]: await localHash('startercode'),
      'old/part1/scripts': OTHER_HASH,
    });
  });

  it('sources of keys this run did not write are carried, and an entry with no sources omits content_source', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2' });
    // A source-less run that still writes history: settings only.
    const bare = await push(makeConfig(['scripts'], history({ [key('scripts')]: await localHash('scripts') }), { syncSettings: true, name: 'New name' }));
    expect(bare.history).toBeDefined();
    expect(bare.history).not.toHaveProperty('content_source');

    const carried = await push(makeConfig(['scripts'], history(
      { [key('scripts')]: await localHash('scripts'), 'old/part1/x': OTHER_HASH },
      { 'old/part1/x': 'elite' },
    ), { syncSettings: true, name: 'New name' }));
    expect(carried.history?.content_source).toEqual({ 'old/part1/x': 'elite' });
  });

  it('S24 (execution): syncDirectory gets the intent architecture and source, not the labtype guess', async () => {
    m.listParts.mockResolvedValue([{ id: 'p1', seqnum: '0', name: 'p1', deleted: '0', labtype: 'VM Lab' }]);
    m.getPart.mockImplementation(async (_c: unknown, _course: string, aid: string, pid: string) => (
      { id: pid, name: 'p1', seqnum: '0', deleted: '0', assignmentid: aid, courseid: 'c1', labtype: 'VM Lab' }
    ));
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2' });
    const config = makeConfig(['scripts'], history({ [key('scripts')]: OTHER_HASH }, { [key('scripts')]: 'push' }), { labtype: 'VM Lab' });
    const run = await push(config, { syncDeletes: true, deferDeleteResolution: true });
    expect(intentPart(run.plan)).toMatchObject({ apiArchitecture: 'elite', layoutSource: 'part' });
    expect(m.syncDirectory).toHaveBeenCalledTimes(1);
    expect(m.syncDirectory.mock.calls[0][6]).toMatchObject({ architecture: 'elite', layoutSource: 'part' });
    // The deferred listing inside syncDirectory reads the same fields.
    expect(m.listFiles).toHaveBeenCalledWith(client, 'c1', 'a1', 'p1', 'scripts', 'elite', 'part');
  });

  it('S24 (execution): an intent whose layout changed after planning is refused (fingerprint)', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2' });
    const config = makeConfig(['scripts'], history({ [key('scripts')]: OTHER_HASH }, { [key('scripts')]: 'push' }));
    const ctx = {
      persistedConfig: config, effectiveConfig: config, configPath: path.join(root, 'vocareum.yaml'), workspaceRoot: root,
      events: { emit: (): void => {} }, prompter: new NonInteractivePrompter(), client,
      partLayouts: createPartLayoutResolver(lister as unknown as (a: string, p: string) => Promise<RootListing>),
    };
    const plan = await planPush(ctx, { nonInteractive: true });
    intentPart(plan).apiArchitecture = 'container';
    const session = { applyConfigUpdate: vi.fn() } as unknown as LockedSession;
    await expect(executePush(session, ctx, { nonInteractive: true }, plan)).rejects.toThrow(/intent changed/);
    expect(uploads).toEqual([]);
  });

  it('the executor refuses a directory the intent lists as blocked, whatever the reason', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2' });
    const config = makeConfig(['scripts'], history({ [key('scripts')]: OTHER_HASH }, { [key('scripts')]: 'push' }));
    const events: ServiceEvent[] = [];
    const ctx = {
      persistedConfig: config, effectiveConfig: config, configPath: path.join(root, 'vocareum.yaml'), workspaceRoot: root,
      events: { emit: (e: ServiceEvent): void => { events.push(e); } }, prompter: new NonInteractivePrompter(), client,
      partLayouts: createPartLayoutResolver(lister as unknown as (a: string, p: string) => Promise<RootListing>),
    };
    const plan = await planPush(ctx, { nonInteractive: true });
    // An inconsistent intent (planned and blocked at once), fingerprinted as such.
    const { semanticFingerprint } = await import('../../src/core/services/plan-fingerprint');
    intentPart(plan).blockedDirectories = [{ dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'x' }];
    plan.semanticFingerprint = semanticFingerprint(plan.intent);
    let written: PublishHistory | undefined;
    const session = { applyConfigUpdate: vi.fn(async (u: { publish_history?: PublishHistory[] }) => { written = u.publish_history?.[0]; }) } as unknown as LockedSession;
    const result = await executePush(session, ctx, { nonInteractive: true }, plan);
    expect(uploads).toEqual([]);
    expect(result.success).toBe(false);
    expect(written?.content_state?.[key('scripts')]).toBe(OTHER_HASH);
    expect(written?.content_source).toEqual({ [key('scripts')]: 'push' });
  });
});

// ── create path ───────────────────────────────────────────────────────────────

describe('push execution: create', () => {
  beforeEach(() => {
    m.listAssignments.mockResolvedValue([]);
    m.listParts.mockResolvedValue([]);
    m.copyAssignment.mockResolvedValue({ assignment_id: 'a9', parts: [{ part_id: 'p9', seqnum: '0' }] });
    // Listed only after the copy, by the hidden-files guard (U7).
    roots = { p9: CONTAINER };
  });

  it('S23: create with retained history (container / push / none) → every dir uploaded, source push; layoutSource unproven; the new part is listed only after the copy, for the hidden-files guard', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': '1', 'startercode/a.py': '1', 'lib/l.py': '1' });
    const config = makeConfig(['scripts', 'startercode', 'lib'], history(
      {
        [key('scripts')]: OTHER_HASH,
        [key('startercode')]: await localHash('startercode'),
        [key('lib')]: 'b'.repeat(64),
      },
      { [key('scripts')]: 'container', [key('startercode')]: 'push' },
    ), { create: true });
    const run = await push(config);

    expect(intentPart(run.plan)).toMatchObject({ partId: null, layoutSource: 'unproven', apiArchitecture: 'container' });
    expect(uploadedDirs().sort()).toEqual(['lib', 'scripts', 'startercode']);
    expect(uploads.every((u) => u.partId === 'p9')).toBe(true);
    // Planning lists nothing for the new part; the guard lists its root once
    // after the copy and reads each directory with that proven layout (U7).
    expect(lister.mock.calls).toEqual([['a9', 'p9']]);
    expect(m.copyAssignment.mock.invocationCallOrder[0]).toBeLessThan(lister.mock.invocationCallOrder[0]);
    expect(m.downloadContent).toHaveBeenCalledTimes(3);
    expect(m.syncDirectory.mock.calls[0][6]).toMatchObject({ architecture: 'container', layoutSource: 'unproven' });
    expect(run.history?.content_source).toEqual({
      [key('scripts')]: 'push', [key('startercode')]: 'push', [key('lib')]: 'push',
    });
  });

  it('S23 + U7: the new part\'s root listing fails after the copy → every dir refused hidden-check-incomplete; retained values dropped; assignment created', async () => {
    roots = { p9: new Error('VOCAREUM-ERROR: heavy traffic') };
    await writeFiles('lab1/part1', { 'scripts/run.sh': '1', 'startercode/a.py': '1' });
    const config = makeConfig(['scripts', 'startercode'], history(
      { [key('scripts')]: OTHER_HASH, [key('startercode')]: await localHash('startercode') },
      { [key('scripts')]: 'container', [key('startercode')]: 'push' },
    ), { create: true });
    const run = await push(config);

    expect(lister.mock.calls).toEqual([['a9', 'p9']]);
    expect(m.downloadContent).not.toHaveBeenCalled();
    expect(uploads).toEqual([]);
    expect(run.result.success).toBe(false);
    expect(run.result.created).toEqual([{ type: 'assignment', id: 'a9', parts: ['p9'] }]);
    expect(run.history?.content_state ?? {}).toEqual({});
    expect(run.history?.content_source ?? {}).toEqual({});
  });

  it('S23: create with a retained incomplete-pull → that dir not uploaded', async () => {
    await writeFiles('lab1/part1', { 'scripts/run.sh': '1', 'startercode/a.py': '1' });
    const config = makeConfig(['scripts', 'startercode'], history({ [key('scripts')]: INCOMPLETE_PULL_MARKER }), { create: true });
    const run = await push(config);
    expect(uploadedDirs()).toEqual(['startercode']);
    expect(run.history?.content_state?.[key('scripts')]).toBe(INCOMPLETE_PULL_MARKER);
    expect(run.history?.content_source).toEqual({ [key('startercode')]: 'push' });
  });

  it('S64: create with architecture elite on a container-guess labtype → intent elite/config; deferred deletion listing uses /resource (spy)', async () => {
    roots = { p9: ELITE };
    await writeFiles('lab1/part1', { 'scripts/run.sh': '1' });
    const config = makeConfig(['scripts'], undefined, { create: true, architecture: 'elite', labtype: 'VM Lab' });
    const run = await push(config, { syncDeletes: true });
    expect(intentPart(run.plan)).toMatchObject({ apiArchitecture: 'elite', layoutSource: 'config' });
    expect(intentPart(run.plan).reconcileDeleteDirectories).toEqual(['scripts']);
    expect(m.listFiles).toHaveBeenCalledWith(client, 'c1', 'a9', 'p9', 'scripts', 'elite', 'config');
    const { toApiDirPath } = await vi.importActual<typeof import('../../src/api/content')>('../../src/api/content');
    expect(toApiDirPath('scripts', m.listFiles.mock.calls[0][5])).toBe('/resource/scripts');
    // Only the after-creation guard lists the new part's root.
    expect(lister.mock.calls).toEqual([['a9', 'p9']]);
  });
});
