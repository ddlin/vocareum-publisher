/**
 * The hidden-files guard for parts created in this push (spec U7, scenario
 * H10). A template copy can bring dot paths (`.jupyter/`), and the first
 * upload's `reset: 1` would delete them. Planning cannot list a part that does
 * not exist yet, so it records "guard after creation"; execution reads each
 * such directory after `copyAssignment` and before its upload.
 *
 * The real reconcile -> planPush -> executePush path, the real guard and the
 * real `readRemoteDirectory` run against a workspace on disk. Only the API
 * modules and git are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Config, PublishHistory, Assignment, DirectoryType } from '../../src/types/config';
import type { VocareumClient } from '../../src/api/client';
import type { FileMap } from '../../src/types/api';
import type { ServiceEvent } from '../../src/core/services/event-sink';
import type { PushIntent, PushPlan, PushRequest } from '../../src/core/services/types';
import type { PublishResult } from '../../src/types/state';
import type { LockedSession } from '../../src/core/session';
import { NonInteractivePrompter } from '../../src/core/services/context';
import { planPush, executePush } from '../../src/core/services/push-service';
import { semanticFingerprint } from '../../src/core/services/plan-fingerprint';
import { createPartLayoutResolver } from '../../src/core/part-layout';
import type { RootListing } from '../../src/core/course-architecture';

const m = vi.hoisted(() => ({
  getCourse: vi.fn(),
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
  copyAssignment: vi.fn(),
  listParts: vi.fn(),
  getPart: vi.fn(),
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
vi.mock('../../src/api/rubrics', () => ({ listRubrics: vi.fn(), createRubrics: vi.fn(), updateRubrics: vi.fn() }));
vi.mock('../../src/api/content', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/api/content')>()),
  uploadContent: m.uploadContent,
  downloadContent: m.downloadContent,
}));
vi.mock('../../src/utils/git', () => ({
  commitChanges: vi.fn(),
  getCommitSha: vi.fn().mockResolvedValue('abc123'),
  getGitUserName: vi.fn().mockResolvedValue('tester'),
}));

const client = {
  request: vi.fn(async () => { throw new Error('unexpected request'); }),
  events: { emit: vi.fn() },
} as unknown as VocareumClient;

let root: string;
/** What the template copy brings: directory → relative path → bytes. Empty until copyAssignment runs. */
let template: Record<string, Record<string, string>>;
let remote: Record<string, Record<string, string>>;
let copied: boolean;
/** Throws for a directory's read, when set. */
let readFault: Partial<Record<DirectoryType, Error>>;
let reads: Array<{ partId: string; dir: string; hidden: boolean; afterCopy: boolean }>;
/** The new part's root listing (after the copy), or the error listing it throws. */
let partRoot: RootListing | Error;
let rootListings: Array<{ assignmentId: string; partId: string; afterCopy: boolean }>;
let uploads: Array<{ partId: string; dir: string }>;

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
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-push-hidden-create-')));
  await fs.writeFile(path.join(root, 'vocareum.yaml'), 'placeholder: true\n');
  template = {
    startercode: { 'a.py': 'template', '.jupyter/x': 'cfg' },
    scripts: { 'run.sh': 'template' },
  };
  remote = {};
  copied = false;
  readFault = {};
  reads = [];
  uploads = [];
  partRoot = { rawPages: [['resource/', 'work/']], complete: true };
  rootListings = [];
  m.getCourse.mockResolvedValue({ id: 'c1', name: 'Course' });
  m.listAssignments.mockResolvedValue([]);
  m.listParts.mockResolvedValue([]);
  m.copyAssignment.mockImplementation(async () => {
    copied = true;
    remote = structuredClone(template);
    return { assignment_id: 'a1', parts: [{ part_id: 'p1', seqnum: '0' }] };
  });
  m.getAssignment.mockImplementation(async (_c: unknown, _course: string, id: string) => ({ id, name: id, courseid: 'c1' }));
  m.getPart.mockImplementation(async (_c: unknown, _course: string, aid: string, pid: string) => (
    { id: pid, name: pid, seqnum: '0', deleted: '0', assignmentid: aid, courseid: 'c1', labtype: 'Vocareum Elite' }
  ));
  m.downloadContent.mockImplementation(async (
    _c: unknown, _course: string, _a: string, partId: string, dirs: DirectoryType[],
    _arch: unknown, _source: unknown, options: { hidden?: boolean } = {},
  ) => {
    const out: FileMap = {};
    for (const d of dirs) {
      reads.push({ partId, dir: d, hidden: options.hidden === true, afterCopy: copied });
      const fault = readFault[d];
      if (fault !== undefined) { throw fault; }
      for (const [rel, body] of Object.entries(remote[d] ?? {})) {
        if (options.hidden === true || !isDotPath(rel)) { out[`${d}/${rel}`] = Buffer.from(body); }
      }
    }
    return out;
  });
  m.uploadContent.mockImplementation(async (
    _c: unknown, _course: string, _a: string, partId: string, dir: string, files: FileMap,
  ) => {
    uploads.push({ partId, dir });
    return { succeeded: Object.keys(files), failed: [], directoryHash: '' };
  });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function makeConfig(
  dirs: DirectoryType[],
  opts: { architecture?: 'elite' | 'container'; history?: PublishHistory } = {},
): Config {
  const architecture = opts.architecture ?? null;
  return {
    version: '1.0',
    vocareum: {
      org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com',
      ...(architecture !== null ? { architecture } : {}),
    },
    assignments: [{
      assignment_id: null, name: 'Lab One', path: 'lab1', create_from_template: true,
      template_assignment_id: 'tmpl-1',
      parts: [{ part_id: null, path: 'part1', directories: dirs }],
    }] as unknown as Assignment[],
    publish_history: opts.history ? [opts.history] : [],
    publish_options: {
      on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false,
      sync_settings: false, sync_rubrics: false, exclude_patterns: [],
    },
  } as unknown as Config;
}

const key = (dir: string): string => path.join('lab1', 'part1', dir);

interface Run {
  plan: PushPlan;
  result: PublishResult;
  events: ServiceEvent[];
  history: PublishHistory | undefined;
  assignments: Assignment[] | undefined;
}

function context(config: Config, events: ServiceEvent[]) {
  return {
    persistedConfig: config,
    effectiveConfig: config,
    configPath: path.join(root, 'vocareum.yaml'),
    workspaceRoot: root,
    events: { emit: (e: ServiceEvent) => { events.push(e); } },
    prompter: new NonInteractivePrompter(),
    client,
    partLayouts: createPartLayoutResolver(async (assignmentId: string, partId: string) => {
      rootListings.push({ assignmentId, partId, afterCopy: copied });
      if (partRoot instanceof Error) { throw partRoot; }
      return partRoot;
    }),
  };
}

async function push(config: Config, req: PushRequest = {}): Promise<Run> {
  const events: ServiceEvent[] = [];
  const ctx = context(config, events);
  const fullReq: PushRequest = { nonInteractive: true, ...req };
  const p = await planPush(ctx, fullReq);
  let written: PublishHistory | undefined;
  let assignments: Assignment[] | undefined;
  const session = {
    applyConfigUpdate: vi.fn(async (u: { publish_history?: PublishHistory[]; assignments?: Assignment[] }) => {
      written = u.publish_history?.[0];
      assignments = u.assignments;
    }),
  } as unknown as LockedSession;
  const result = await executePush(session, ctx, fullReq, p);
  return { plan: p, result, events, history: written, assignments };
}

const uploadedDirs = (): string[] => uploads.map((u) => `${u.partId}/${u.dir}`);
const blocks = (events: ServiceEvent[]): Array<Record<string, unknown>> =>
  events.filter((e) => e.code === 'directory_blocked').map((e) => e.data as Record<string, unknown>);
const messages = (events: ServiceEvent[]): string[] =>
  events.map((e) => (typeof e.message === 'string' ? e.message : ''));

describe('push: parts created from a template are checked for dot paths after the copy (U7)', () => {
  it('H10: created part; .jupyter/ appears only after copyAssignment → startercode refused, no upload for it; scripts uploads; plan shows guard after creation', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': 'mine', 'scripts/run.sh': 'mine' });
    const run = await push(makeConfig(['startercode', 'scripts']));

    // Planning recorded the marker, sorted; nothing was read before the copy.
    expect(run.plan.intent.assignments[0].parts[0].guardAfterCreate).toEqual(['scripts', 'startercode']);
    expect(run.plan.execution.reconciliation.assignments[0].parts[0].guardAfterCreate).toEqual(['scripts', 'startercode']);
    expect(reads.every((r) => r.afterCopy && r.hidden && r.partId === 'p1')).toBe(true);
    expect(reads.map((r) => r.dir).sort()).toEqual(['scripts', 'startercode']);

    expect(uploadedDirs()).toEqual(['p1/scripts']);
    expect(blocks(run.events)).toEqual([
      { part_id: 'p1', directory: 'startercode', reason: 'hidden-files', paths: ['.jupyter/'], count: 1 },
    ]);
    const blocked = run.events.find((e) => e.code === 'directory_blocked');
    expect(blocked?.level).toBe('error');
    expect(blocked?.message).toMatch(/^Not pushing lab1\/part1\/startercode: Vocareum holds dot-named files/);
    expect(blocked?.message).not.toContain('--replace-hidden');
    expect(blocked?.message).toMatch(/push again now that the part exists/);
    // The read layout comes from the new part's own root, listed once after the copy
    // (no vocareum.architecture configured); uploads keep the planned layout.
    expect(run.plan.intent.assignments[0].parts[0].layoutSource).toBe('unproven');
    expect(rootListings).toEqual([{ assignmentId: 'a1', partId: 'p1', afterCopy: true }]);
    expect(run.result.success).toBe(false);
    expect(run.result.failed).toEqual([expect.objectContaining({ type: 'file', id: key('startercode') })]);

    // The creation counts: IDs recorded, the other directory's value advances.
    expect(run.result.created).toEqual([{ type: 'assignment', id: 'a1', parts: ['p1'] }]);
    expect(run.assignments?.[0]).toMatchObject({ assignment_id: 'a1', parts: [expect.objectContaining({ part_id: 'p1' })] });
    expect(run.history?.content_state ?? {}).not.toHaveProperty(key('startercode'));
    expect(run.history?.content_state?.[key('scripts')]).toEqual(expect.any(String));
    expect(run.history?.status).toBe('failed');
  });

  it('H10: the dry run shows guard after creation for each directory and reads nothing', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': 'mine', 'scripts/run.sh': 'mine' });
    const run = await push(makeConfig(['startercode', 'scripts']), { dryRun: true });
    expect(m.copyAssignment).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    const lines = messages(run.events).filter((msg) => msg.includes('guard after creation'));
    expect(lines).toEqual([expect.stringContaining('startercode')]);
    expect(lines[0]).toContain('scripts');
  });

  it('H10 fingerprint: guardAfterCreate is in the fingerprint, order-insensitive', () => {
    const intent = (guard?: DirectoryType[]): PushIntent => ({
      assignments: [{
        path: 'lab1', name: 'Lab One', assignmentId: null, templateAssignmentId: 'tmpl-1', action: 'create',
        parts: [{
          partId: null, path: 'part1', contentHashes: { startercode: 'h1', scripts: 'h2' },
          apiArchitecture: 'elite', layoutSource: 'config',
          ...(guard !== undefined ? { guardAfterCreate: guard } : {}),
        }],
      }],
    });
    const both = semanticFingerprint(intent(['scripts', 'startercode']));
    expect(semanticFingerprint(intent(['startercode', 'scripts']))).toBe(both);
    expect(semanticFingerprint(intent(['scripts']))).not.toBe(both);
    expect(semanticFingerprint(intent())).not.toBe(both);
  });

  it('created part with a remote read failure → hidden-check-incomplete, assignment still created', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': 'mine', 'scripts/run.sh': 'mine' });
    readFault.startercode = new Error('Request failed with status code 500');
    const run = await push(makeConfig(['startercode', 'scripts']));

    expect(uploadedDirs()).toEqual(['p1/scripts']);
    expect(blocks(run.events)).toEqual([
      { part_id: 'p1', directory: 'startercode', reason: 'hidden-check-incomplete' },
    ]);
    expect(run.events.find((e) => e.code === 'directory_blocked')?.message)
      .toMatch(/could not finish checking Vocareum's copy for dot-named files \(.*500/);
    expect(run.events.find((e) => e.code === 'directory_blocked')?.message).not.toContain('--replace-hidden');
    expect(run.result.success).toBe(false);
    expect(run.result.created).toEqual([{ type: 'assignment', id: 'a1', parts: ['p1'] }]);
    expect(run.history?.content_state ?? {}).not.toHaveProperty(key('startercode'));
  });

  it('created part whose root listing fails after the copy → unproven: every directory refused hidden-check-incomplete, no read, assignment created', async () => {
    template = { startercode: { 'a.py': 'template' }, scripts: { 'run.sh': 'template' } };
    partRoot = new Error('VOCAREUM-ERROR: heavy traffic');
    await writeFiles('lab1/part1', { 'startercode/a.py': 'mine', 'scripts/run.sh': 'mine' });
    const run = await push(makeConfig(['startercode', 'scripts']));

    expect(rootListings).toEqual([{ assignmentId: 'a1', partId: 'p1', afterCopy: true }]);
    expect(reads).toEqual([]);
    expect(uploads).toEqual([]);
    expect(blocks(run.events).map((b) => [b.directory, b.reason])).toEqual([
      ['startercode', 'hidden-check-incomplete'], ['scripts', 'hidden-check-incomplete'],
    ]);
    expect(run.result.created).toEqual([{ type: 'assignment', id: 'a1', parts: ['p1'] }]);
    expect(run.result.success).toBe(false);
  });

  it('created part: the root listing decides even with vocareum.architecture set; a directory the template lacks counts as empty', async () => {
    template = { scripts: { 'run.sh': 'template' } };
    m.downloadContent.mockImplementation(async (
      _c: unknown, _course: string, _a: string, partId: string, dirs: DirectoryType[],
      _arch: unknown, _source: unknown, options: { absentDirectories?: DirectoryType[] } = {},
    ) => {
      const out: FileMap = {};
      for (const d of dirs) {
        reads.push({ partId, dir: d, hidden: true, afterCopy: copied });
        if (remote[d] === undefined) { options.absentDirectories?.push(d); continue; }
        for (const [rel, body] of Object.entries(remote[d])) { out[`${d}/${rel}`] = Buffer.from(body); }
      }
      return out;
    });
    await writeFiles('lab1/part1', { 'startercode/a.py': 'mine', 'scripts/run.sh': 'mine' });
    const run = await push(makeConfig(['startercode', 'scripts'], { architecture: 'elite' }));

    expect(run.plan.intent.assignments[0].parts[0].layoutSource).toBe('config');
    expect(rootListings).toEqual([{ assignmentId: 'a1', partId: 'p1', afterCopy: true }]);
    expect(blocks(run.events)).toEqual([]);
    expect(uploadedDirs()).toEqual(['p1/startercode', 'p1/scripts']);
    expect(run.result.success).toBe(true);
  });

  it('created part: a template without dot paths passes and every directory uploads', async () => {
    template = { startercode: { 'a.py': 'template' }, scripts: { 'run.sh': 'template' } };
    await writeFiles('lab1/part1', { 'startercode/a.py': 'mine', 'scripts/run.sh': 'mine' });
    const run = await push(makeConfig(['startercode', 'scripts']));
    expect(blocks(run.events)).toEqual([]);
    expect(uploadedDirs()).toEqual(['p1/startercode', 'p1/scripts']);
    expect(run.result.success).toBe(true);
  });

  it('created part: an empty upload map is not read and not refused', async () => {
    await writeFiles('lab1/part1', { 'startercode/.gitkeep': '', 'scripts/run.sh': 'mine' });
    const run = await push(makeConfig(['startercode', 'scripts']));
    expect(reads.map((r) => r.dir)).toEqual(['scripts']);
    expect(blocks(run.events)).toEqual([]);
    expect(run.result.success).toBe(true);
  });

  it('created part with abortOnError: the refusal stops the assignment; the creation is still recorded', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': 'mine', 'scripts/run.sh': 'mine' });
    const run = await push(makeConfig(['startercode', 'scripts']), { abortOnError: true });
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([expect.objectContaining({ directory: 'startercode', reason: 'hidden-files' })]);
    expect(run.result.success).toBe(false);
    expect(run.result.created).toEqual([{ type: 'assignment', id: 'a1', parts: ['p1'] }]);
    expect(run.assignments?.[0]).toMatchObject({ assignment_id: 'a1' });
  });

  it('created part: a value retained from an earlier history is removed for a refused directory, so the next push plans it again', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': 'mine', 'scripts/run.sh': 'mine' });
    const history = {
      timestamp: '2026-11-01T00:00:00Z', commit_sha: 'x', published_by: 't', status: 'success',
      content_state: { [key('startercode')]: 'a'.repeat(64) },
      content_source: { [key('startercode')]: 'push' },
    } as PublishHistory;
    const run = await push(makeConfig(['startercode', 'scripts'], { history }));
    expect(blocks(run.events)).toEqual([expect.objectContaining({ directory: 'startercode', reason: 'hidden-files' })]);
    expect(run.history?.content_state ?? {}).not.toHaveProperty(key('startercode'));
    expect(run.history?.content_source ?? {}).not.toHaveProperty(key('startercode'));
  });
});
