/**
 * The hidden-files guard in push planning for existing parts (spec U1, U3, U4,
 * the round-trip matrix; scenarios H1–H9, H12). Push must never plan a
 * `reset: 1` upload while Vocareum holds a dot path the upload lacks.
 *
 * The real reconcile -> planPush -> executePush path, the real guard and the
 * real `readRemoteDirectory` run against a workspace on disk. Only the API
 * modules and git are faked: `downloadContent` serves Vocareum's copy and can
 * fill the read's sinks exactly as content.ts does for each failure cause (the
 * causes themselves are produced end to end in layout-verification.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Config, PublishHistory, Assignment, DirectoryType, Part } from '../../src/types/config';
import type { VocareumClient } from '../../src/api/client';
import type { DownloadFailure } from '../../src/api/content';
import type { FileMap } from '../../src/types/api';
import type { ServiceEvent } from '../../src/core/services/event-sink';
import type { PushIntent, PushPlan, PushRequest } from '../../src/core/services/types';
import type { PublishResult } from '../../src/types/state';
import type { LockedSession } from '../../src/core/session';
import type { RootListing } from '../../src/core/course-architecture';
import { NonInteractivePrompter } from '../../src/core/services/context';
import { planPush, executePush } from '../../src/core/services/push-service';
import { semanticFingerprint } from '../../src/core/services/plan-fingerprint';
import { createPartLayoutResolver } from '../../src/core/part-layout';
import { reconcile, type LayoutCheck } from '../../src/core/reconciler';
import { hashFileMap } from '../../src/utils/files';
import { publishExcludePatterns } from '../../src/core/local-scan';

const m = vi.hoisted(() => ({
  getCourse: vi.fn(),
  listAssignments: vi.fn(),
  getAssignment: vi.fn(),
  listParts: vi.fn(),
  getPart: vi.fn(),
  updatePart: vi.fn(),
  listRubrics: vi.fn(),
  uploadContent: vi.fn(),
  downloadContent: vi.fn(),
  listFiles: vi.fn(),
  probeRemoteDirectory: vi.fn(),
}));

vi.mock('../../src/api/courses', () => ({ getCourse: m.getCourse, updateCourse: vi.fn() }));
vi.mock('../../src/api/assignments', () => ({
  listAssignments: m.listAssignments,
  getAssignment: m.getAssignment,
  copyAssignment: vi.fn(),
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

/** The sinks `downloadContent` fills; a fault writes into them as content.ts would. */
interface ReadOptions {
  zipOnly?: { notUsed: Map<DirectoryType, string> };
  failures?: DownloadFailure[];
  managedLinks?: string[];
  absentDirectories?: DirectoryType[];
  walkFetchedDirectories?: Set<DirectoryType>;
  hidden?: boolean;
  zipState?: unknown;
}
type Fault = (dir: DirectoryType, o: ReadOptions) => void;

let root: string;
let roots: Record<string, RootListing | Error>;
/** Vocareum's copy per part, then directory: directory-relative path → bytes. */
let remote: Record<string, Record<string, Record<string, string>>>;
/** A fault per `<partId>/<dir>`, applied on every read of it. */
let faults: Record<string, Fault>;
let reads: Array<{ partId: string; dir: string; hidden: boolean; zipState: unknown }>;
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
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-push-hidden-')));
  await fs.writeFile(path.join(root, 'vocareum.yaml'), 'placeholder: true\n');
  roots = { p1: ELITE, p2: ELITE };
  remote = { p1: {}, p2: {} };
  faults = {};
  reads = [];
  uploads = [];
  m.getCourse.mockResolvedValue({ id: 'c1', name: 'Course' });
  m.listAssignments.mockResolvedValue([{ id: 'a1', name: 'Lab One' }]);
  m.listParts.mockResolvedValue([REMOTE_P1]);
  m.getAssignment.mockImplementation(async (_c: unknown, _course: string, id: string) => ({ id, name: id, courseid: 'c1' }));
  m.getPart.mockImplementation(async (_c: unknown, _course: string, aid: string, pid: string) => (
    { id: pid, name: pid, seqnum: pid === 'p1' ? '0' : '1', deleted: '0', assignmentid: aid, courseid: 'c1', labtype: 'Vocareum Elite' }
  ));
  m.updatePart.mockResolvedValue({});
  m.listRubrics.mockResolvedValue([]);
  m.listFiles.mockResolvedValue([]);
  m.probeRemoteDirectory.mockResolvedValue('absent');
  m.downloadContent.mockImplementation(async (
    _c: unknown, _course: string, _a: string, partId: string, dirs: DirectoryType[],
    _arch: unknown, _source: unknown, options: ReadOptions = {},
  ) => {
    const out: FileMap = {};
    for (const d of dirs) {
      reads.push({ partId, dir: d, hidden: options.hidden === true, zipState: options.zipState });
      faults[`${partId}/${d}`]?.(d, options);
      for (const [rel, body] of Object.entries(remote[partId]?.[d] ?? {})) {
        // The API leaves dot paths out unless includeHidden is sent.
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

// ── config & history ──────────────────────────────────────────────────────────

interface Opts {
  architecture?: 'elite' | 'container';
  /** Also configure part2 (p2) with these directories. */
  part2?: DirectoryType[];
}

function makeConfig(dirs: DirectoryType[], hist: PublishHistory | undefined, opts: Opts = {}): Config {
  const parts: Part[] = [{ part_id: 'p1', path: 'part1', directories: dirs } as Part];
  if (opts.part2 !== undefined) { parts.push({ part_id: 'p2', path: 'part2', directories: opts.part2 } as Part); }
  return {
    version: '1.0',
    vocareum: {
      org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com',
      ...(opts.architecture !== undefined ? { architecture: opts.architecture } : {}),
    },
    assignments: [{
      assignment_id: 'a1', name: 'Lab One', path: 'lab1', create_from_template: false, parts,
    }] as Assignment[],
    publish_history: hist ? [hist] : [],
    publish_options: {
      on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false,
      sync_settings: false, sync_rubrics: false, exclude_patterns: [],
    },
  } as unknown as Config;
}

const key = (dir: string, part = 'part1'): string => path.join('lab1', part, dir);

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
  history: PublishHistory | undefined;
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
    partLayouts: createPartLayoutResolver(async (_a: string, p: string) => {
      const r = roots[p];
      if (r === undefined) { throw new Error(`no root fixture for ${p}`); }
      if (r instanceof Error) { throw r; }
      return r;
    }),
  };
}

async function plan(config: Config, req: PushRequest = {}): Promise<{ plan: PushPlan; events: ServiceEvent[] }> {
  const events: ServiceEvent[] = [];
  const p = await planPush(context(config, events), { nonInteractive: true, ...req });
  return { plan: p, events };
}

async function push(config: Config, req: PushRequest = {}): Promise<Run> {
  const events: ServiceEvent[] = [];
  const ctx = context(config, events);
  const fullReq: PushRequest = { nonInteractive: true, ...req };
  const p = await planPush(ctx, fullReq);
  let written: PublishHistory | undefined;
  const session = {
    applyConfigUpdate: vi.fn(async (u: { publish_history?: PublishHistory[] }) => { written = u.publish_history?.[0]; }),
  } as unknown as LockedSession;
  const result = await executePush(session, ctx, fullReq, p);
  return { plan: p, result, events, history: written };
}

const uploadedDirs = (): string[] => uploads.map((u) => `${u.partId}/${u.dir}`);
const blocks = (events: ServiceEvent[]): Array<Record<string, unknown>> =>
  events.filter((e) => e.code === 'directory_blocked').map((e) => e.data as Record<string, unknown>);
const verifications = (events: ServiceEvent[]): ServiceEvent[] =>
  events.filter((e) => typeof e.message === 'string' && e.message.startsWith("Checking Vocareum's copy"));
const planBlocks = (p: PushPlan) => p.execution.reconciliation.assignments[0].parts[0].blockedDirectories ?? [];

// ── refusals (U5) ─────────────────────────────────────────────────────────────

describe('push planning: the hidden-files guard refuses uploads that would delete dot paths', () => {
  it('H1: no publish_history, remote startercode/.cred → no upload, hidden-files, exit 6', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 'secret' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const run = await push(makeConfig(['startercode'], undefined));

    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([
      { part_id: 'p1', directory: 'startercode', reason: 'hidden-files', paths: ['.cred'], count: 1 },
    ]);
    expect(run.result.success).toBe(false);
    expect(run.result.failed).toEqual([expect.objectContaining({ type: 'file', id: key('startercode') })]);
    // Nothing uploaded: the stored value does not advance.
    expect(run.history?.content_state?.[key('startercode')]).toBeUndefined();
    // The guard read asks for hidden names.
    expect(reads).toEqual([expect.objectContaining({ partId: 'p1', dir: 'startercode', hidden: true })]);
  });

  it('H2: trusted push source, remote .jupyter/x, local edit → no upload, paths include ".jupyter/"', async () => {
    remote.p1.startercode = { 'a.py': '1', '.jupyter/x': 'cfg', '.jupyter/y': 'cfg' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const config = makeConfig(['startercode'], history(
      { [key('startercode')]: hashFileMap({ 'a.py': '1' }) }, { [key('startercode')]: 'push' },
    ));
    const run = await push(config);

    expect(verifications(run.events)).toEqual([]);
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([
      expect.objectContaining({ directory: 'startercode', reason: 'hidden-files', paths: ['.jupyter/'], count: 1 }),
    ]);
    expect(run.result.success).toBe(false);
    expect(run.history?.content_state?.[key('startercode')]).toBe(hashFileMap({ 'a.py': '1' }));
  });

  it('H3: remote .env and local regular .env → upload made; the uploaded zip contains .env', async () => {
    remote.p1.startercode = { 'a.py': '1', '.env': 'old' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2', 'startercode/.env': 'new' });
    const run = await push(makeConfig(['startercode'], undefined));

    expect(blocks(run.events)).toEqual([]);
    expect(uploadedDirs()).toEqual(['p1/startercode']);
    expect(uploads[0].files['.env'].toString()).toBe('new');
    expect(run.result.success).toBe(true);
  });

  // Spec R7: a dot-named key brought in by a link never reaches the guard;
  // the walk refuses the directory (R2, `dot-key`), naming the link.
  it('H4: local .env is a symlink, remote has .env → no upload; refused as symlink dot-key (R7)', async () => {
    remote.p1.startercode = { 'a.py': '1', '.env': 'old' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    await writeFiles('elsewhere', { 'env.real': 'x' });
    await fs.symlink(path.join(root, 'elsewhere', 'env.real'), path.join(root, 'lab1/part1/startercode/.env'));
    const { plan: p } = await plan(makeConfig(['startercode'], undefined));

    expect(planBlocks(p)).toEqual([{ dir: 'startercode', reason: 'symlink', detail: 'dot-key: .env' }]);
    expect(p.execution.reconciliation.assignments[0].parts[0].changedDirectories ?? []).not.toContain('startercode');
    expect(p.intent.assignments[0].parts[0].contentHashes ?? {}).not.toHaveProperty('startercode');
    // Refused before the guard: Vocareum's copy is never read for it.
    expect(reads).toEqual([]);

    const run = await push(makeConfig(['startercode'], undefined));
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([
      { part_id: 'p1', directory: 'startercode', reason: 'symlink', detail: 'dot-key: .env' },
    ]);
  });

  it('H5: remote dot path only nested (sub/.n), local has sub/a only → no upload; paths [sub/.n]', async () => {
    remote.p1.startercode = { 'sub/a': '1', 'sub/.n': 'x' };
    await writeFiles('lab1/part1', { 'startercode/sub/a': '2' });
    const run = await push(makeConfig(['startercode'], undefined));
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([expect.objectContaining({ reason: 'hidden-files', paths: ['sub/.n'], count: 1 })]);
  });

  it('H6: remote non-dot directory old/ absent locally, containing old/.x → no upload', async () => {
    remote.p1.startercode = { 'a.py': '1', 'old/keep.txt': 'k', 'old/.x': 'x' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const run = await push(makeConfig(['startercode'], undefined));
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([expect.objectContaining({ reason: 'hidden-files', paths: ['old/.x'], count: 1 })]);
  });

  it('H6 (matrix): a remote .git/ tree is reported once as .git/', async () => {
    remote.p1.startercode = { 'a.py': '1', '.git/HEAD': 'ref', '.git/objects/ab/cd': 'obj' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const run = await push(makeConfig(['startercode'], undefined));
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([expect.objectContaining({ reason: 'hidden-files', paths: ['.git/'], count: 1 })]);
  });

  it('matrix: remote lacks d, local has d → uploads d', async () => {
    remote.p1.startercode = { 'a.py': '1' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '1', 'startercode/.env': 'new' });
    const run = await push(makeConfig(['startercode'], undefined));
    expect(uploadedDirs()).toEqual(['p1/startercode']);
    expect(Object.keys(uploads[0].files).sort()).toEqual(['.env', 'a.py']);
    expect(run.result.success).toBe(true);
  });

  it('matrix: d removed on Vocareum after a refusal → the next push passes the guard', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const config = makeConfig(['startercode'], undefined);
    const first = await push(config);
    expect(uploads).toEqual([]);

    delete remote.p1.startercode['.cred'];
    const second = await push({ ...config, publish_history: first.history ? [first.history] : [] });
    expect(uploadedDirs()).toEqual(['p1/startercode']);
    expect(second.result.success).toBe(true);
  });

  it('an empty upload map (only .gitkeep) → no guard read and no refusal: nothing is sent, so nothing is reset', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/.gitkeep': '' });
    const run = await push(makeConfig(['startercode'], undefined));
    expect(m.downloadContent).not.toHaveBeenCalled();
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([]);
    expect(run.result.success).toBe(true);
  });

  it('FW5: planned with an empty upload map, a file added before execute → not uploaded, failed, no stored value', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    remote.p1.scripts = { 'run.sh': '1' };
    await writeFiles('lab1/part1', { 'startercode/.gitkeep': '', 'scripts/run.sh': '2' });
    // First push (no history): every directory is planned (Grok #3).
    const config = makeConfig(['startercode', 'scripts'], undefined);
    const events: ServiceEvent[] = [];
    const ctx = context(config, events);
    const req: PushRequest = { nonInteractive: true };
    const p = await planPush(ctx, req);
    expect(p.intent.assignments[0].parts[0].contentHashes).toHaveProperty('startercode');
    expect(p.intent.assignments[0].parts[0].emptyAtPlan).toEqual(['startercode']);
    // The marker decides what execution may upload, so it is identity (#15).
    const withMarker = { assignments: [{ ...p.intent.assignments[0], parts: [{ ...p.intent.assignments[0].parts[0] }] }] } as PushIntent;
    const without = { assignments: [{ ...p.intent.assignments[0], parts: [{ ...p.intent.assignments[0].parts[0], emptyAtPlan: undefined }] }] } as PushIntent;
    expect(semanticFingerprint(withMarker)).not.toBe(semanticFingerprint(without));
    expect(m.downloadContent).not.toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.anything(), 'p1', ['startercode'],
      expect.anything(), expect.anything(), expect.anything(),
    );

    // While "Proceed with push?" waits, a file appears in the directory.
    await writeFiles('lab1/part1', { 'startercode/new.py': 'x' });

    let written: PublishHistory | undefined;
    const session = {
      applyConfigUpdate: vi.fn(async (u: { publish_history?: PublishHistory[] }) => { written = u.publish_history?.[0]; }),
    } as unknown as LockedSession;
    events.length = 0;
    const result = await executePush(session, ctx, req, p);

    expect(uploadedDirs()).toEqual(['p1/scripts']);
    expect(blocks(events)).toEqual([{ part_id: 'p1', directory: 'startercode', reason: 'changed-since-plan' }]);
    expect(result.success).toBe(false);
    expect(result.failed).toEqual([expect.objectContaining({
      type: 'file', id: key('startercode'), error: expect.stringMatching(/changed after.*planned.*push again/i),
    })]);
    expect(written?.status).toBe('failed');
    expect(written?.content_state?.[key('startercode')]).toBeUndefined();
    expect(written?.content_state?.[key('scripts')]).toBeDefined();
  });

  it('H13b: remote .gitkeep and a local .gitkeep, local edit elsewhere → refused (a push-excluded name never enters U)', async () => {
    remote.p1.startercode = { 'a.py': '1', '.gitkeep': '' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2', 'startercode/.gitkeep': '' });
    const run = await push(makeConfig(['startercode'], undefined));
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([expect.objectContaining({ reason: 'hidden-files', paths: ['.gitkeep'], count: 1 })]);
  });

  it('matrix: no local change → no guard read and no upload', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '1' });
    const config = makeConfig(['startercode'], history(
      { [key('startercode')]: hashFileMap({ 'a.py': '1' }) }, { [key('startercode')]: 'push' },
    ));
    const run = await push(config);
    expect(m.downloadContent).not.toHaveBeenCalled();
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([]);
    expect(run.result.success).toBe(true);
  });
});

// ── incomplete reads (U4) ─────────────────────────────────────────────────────

const causes: Array<{ name: string; fault: Fault | 'throw' | 'listing-500'; detail: string; architecture?: 'elite' }> = [
  { name: 'listing 500 (a throw out of the listing)', fault: 'listing-500', detail: 'Request failed with status code 500' },
  {
    name: 'budget (zip not used: listing over budget)',
    fault: (d, o) => { o.zipOnly?.notUsed.set(d, 'listing_over_budget'); },
    detail: 'listing_over_budget',
  },
  {
    name: 'budget (the walk counted more than VOCAREUM_MAX_DOWNLOAD_FILES)',
    fault: (d, o) => {
      o.zipOnly?.notUsed.set(d, 'Download limit exceeded: more than 1 files while downloading startercode/b.py ' +
        '(raise it with VOCAREUM_MAX_DOWNLOAD_FILES)');
    },
    detail: 'Download limit exceeded: more than 1 files while downloading startercode/b.py (raise it with VOCAREUM_MAX_DOWNLOAD_FILES)',
  },
  {
    name: 'depth cut (a recorded failure)',
    fault: (_d, o) => {
      o.failures?.push({
        path: 'startercode/.git/a/b/c/d/e/f/g/h/i/j',
        reason: 'directory nesting exceeds the 10-level download limit; it and anything below it were NOT downloaded',
      });
    },
    detail: 'directory nesting exceeds the 10-level download limit; it and anything below it were NOT downloaded',
  },
  {
    name: 'walk-fetched (a file downloaded one at a time)',
    fault: (d, o) => { o.walkFetchedDirectories?.add(d); },
    detail: 'a file had to be downloaded one at a time',
  },
  { name: 'throw', fault: 'throw', detail: 'unexpected end of central directory' },
  {
    name: 'absent where not allowed (config layout)',
    fault: (d, o) => { o.absentDirectories?.push(d); },
    detail: 'absent',
    architecture: 'elite',
  },
  {
    name: 'a managed link other than lib/publicdata and asnlib/publicdata',
    fault: (_d, o) => { o.managedLinks?.push('startercode/link'); },
    detail: 'startercode/link is a link Vocareum manages',
  },
];

describe('push planning: an incomplete guard read refuses hidden-check-incomplete (U4)', () => {
  for (const c of causes) {
    it(`H7: ${c.name} → startercode refused hidden-check-incomplete; scripts still uploads`, async () => {
      remote.p1.startercode = { 'a.py': '1' };
      remote.p1.scripts = { 'run.sh': '1' };
      await writeFiles('lab1/part1', { 'startercode/a.py': '2', 'scripts/run.sh': '2' });
      if (c.fault === 'throw' || c.fault === 'listing-500') {
        const message = c.detail;
        faults['p1/startercode'] = () => { throw new Error(message); };
      } else {
        faults['p1/startercode'] = c.fault;
      }
      const run = await push(makeConfig(['startercode', 'scripts'], undefined, { architecture: c.architecture }));

      expect(uploadedDirs()).toEqual(['p1/scripts']);
      const block = planBlocks(run.plan).find((b) => b.dir === 'startercode');
      // The raw read reason reaches the message unchanged (it picks the advice).
      expect(block).toEqual({ dir: 'startercode', reason: 'hidden-check-incomplete', detail: c.detail });
      expect(blocks(run.events)).toEqual([
        { part_id: 'p1', directory: 'startercode', reason: 'hidden-check-incomplete' },
      ]);
      expect(run.result.success).toBe(false);
      expect(run.history?.content_state?.[key('startercode')]).toBeUndefined();
    });
  }

  it('H7: absent under a part layout counts as empty → the guard passes and the directory uploads', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    faults['p1/startercode'] = (d, o) => { o.absentDirectories?.push(d); };
    const run = await push(makeConfig(['startercode'], undefined));
    expect(uploadedDirs()).toEqual(['p1/startercode']);
    expect(run.result.success).toBe(true);
  });

  it('H7: an unproven layout → every planned directory refused hidden-check-incomplete, no read, no upload', async () => {
    roots.p1 = new Error('VOCAREUM-ERROR: heavy traffic');
    await writeFiles('lab1/part1', { 'startercode/a.py': '2', 'scripts/run.sh': '2' });
    const run = await push(makeConfig(['startercode', 'scripts'], undefined));
    expect(m.downloadContent).not.toHaveBeenCalled();
    expect(uploads).toEqual([]);
    expect(planBlocks(run.plan).map((b) => [b.dir, b.reason])).toEqual([
      ['startercode', 'hidden-check-incomplete'], ['scripts', 'hidden-check-incomplete'],
    ]);
    expect(run.result.success).toBe(false);
  });

  it('H7 abort: with abortOnError the same refusal stops the assignment', async () => {
    remote.p1.startercode = { 'a.py': '1' };
    remote.p1.scripts = { 'run.sh': '1' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2', 'scripts/run.sh': '2' });
    faults['p1/startercode'] = () => { throw new Error('Request failed with status code 500'); };
    const run = await push(makeConfig(['startercode', 'scripts'], undefined), { abortOnError: true });
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([expect.objectContaining({ reason: 'hidden-check-incomplete' })]);
    expect(run.result.success).toBe(false);
  });

  it('Review focus 5: listing throw for part A refuses only A; part B plans and uploads', async () => {
    remote.p1.startercode = { 'a.py': '1' };
    remote.p2.startercode = { 'a.py': '1' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    await writeFiles('lab1/part2', { 'startercode/a.py': '2' });
    m.listParts.mockResolvedValue([REMOTE_P1, REMOTE_P2]);
    faults['p1/startercode'] = () => { throw new Error('Request failed with status code 500'); };
    const run = await push(makeConfig(['startercode'], undefined, { part2: ['startercode'] }));
    expect(uploadedDirs()).toEqual(['p2/startercode']);
    expect(blocks(run.events)).toEqual([
      { part_id: 'p1', directory: 'startercode', reason: 'hidden-check-incomplete' },
    ]);
    expect(run.result.success).toBe(false);
  });

  it('Review focus 5: a throw out of the guard step itself never escapes planning', async () => {
    await writeFiles('lab1/part1', { 'startercode/a.py': '2', 'scripts/run.sh': '2' });
    const config = makeConfig(['startercode', 'scripts'], undefined);
    const resolver = createPartLayoutResolver(async () => ELITE);
    const layoutCheck: LayoutCheck = {
      resolver,
      verify: async () => { throw new Error('not expected'); },
      readRemote: async (args) => {
        if (args.dir === 'startercode') { throw new Error('guard read exploded'); }
        return { ok: true, files: {} };
      },
      pushExcludePatterns: publishExcludePatterns(config),
    };
    const recon = await reconcile(config, client, undefined, { workspaceRoot: root, layoutCheck, events: { emit: () => undefined } });
    const part = recon.assignments[0].parts[0];
    expect(part.changedDirectories).toEqual(['scripts']);
    expect(part.blockedDirectories).toEqual([
      { dir: 'startercode', reason: 'hidden-check-incomplete', detail: 'guard read exploded' },
    ]);
    expect(part.dirHashes ?? {}).not.toHaveProperty('startercode');
  });

  it('without layoutCheck (callers other than push) no guard runs', async () => {
    remote.p1.startercode = { 'a.py': '1', '.cred': 's' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const recon = await reconcile(makeConfig(['startercode'], undefined), client, undefined, {
      workspaceRoot: root, events: { emit: () => undefined },
    });
    expect(m.downloadContent).not.toHaveBeenCalled();
    expect(recon.assignments[0].parts[0].changedDirectories).toEqual(['startercode']);
    expect(recon.assignments[0].parts[0].blockedDirectories).toBeUndefined();
  });
});

// ── reuse of verification's read (H8), managed links (H9) ─────────────────────

describe('push planning: the guard reuses verification and ignores the managed links', () => {
  it('H8: an untrusted directory verified this plan → one read for it, not two', async () => {
    remote.p1.scripts = { 'run.sh': 'v1' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2' });
    const run = await push(makeConfig(['scripts'], history({ [key('scripts')]: hashFileMap({ 'run.sh': 'v1' }) })));
    expect(verifications(run.events)).toHaveLength(1);
    expect(reads).toEqual([expect.objectContaining({ dir: 'scripts', hidden: true })]);
    expect(uploadedDirs()).toEqual(['p1/scripts']);
  });

  it('H8: the reused names still refuse (a verified dot path the local tree dropped)', async () => {
    remote.p1.scripts = { 'run.sh': 'v1', '.env': 'e' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v1' });
    const run = await push(makeConfig(['scripts'], history({ [key('scripts')]: hashFileMap({ 'run.sh': 'v1', '.env': 'e' }) })));
    expect(verifications(run.events)).toHaveLength(1);
    expect(reads).toHaveLength(1);
    expect(uploads).toEqual([]);
    expect(blocks(run.events)).toEqual([expect.objectContaining({ directory: 'scripts', reason: 'hidden-files', paths: ['.env'] })]);
  });

  it('H8: the gate and the guard share one zip state per part', async () => {
    remote.p1.scripts = { 'run.sh': 'v1' };
    remote.p1.startercode = { 'a.py': '1' };
    await writeFiles('lab1/part1', { 'scripts/run.sh': 'v2', 'startercode/a.py': '2' });
    // scripts is verified by the gate; startercode has no history and is read by the guard.
    await push(makeConfig(['scripts', 'startercode'], history({ [key('scripts')]: hashFileMap({ 'run.sh': 'v1' }) })));
    expect(reads.map((r) => r.dir)).toEqual(['scripts', 'startercode']);
    expect(reads[0].zipState).toBeDefined();
    expect(reads[1].zipState).toBe(reads[0].zipState);
  });

  it('H9: lib/publicdata managed link ignored → upload; another managed link → incomplete', async () => {
    remote.p1.lib = { 'util.py': '1' };
    await writeFiles('lab1/part1', { 'lib/util.py': '2' });
    faults['p1/lib'] = (_d, o) => { o.managedLinks?.push('lib/publicdata'); };
    const ok = await push(makeConfig(['lib'], undefined));
    expect(uploadedDirs()).toEqual(['p1/lib']);
    expect(ok.result.success).toBe(true);

    uploads = [];
    faults['p1/lib'] = (_d, o) => { o.managedLinks?.push('lib/otherlink'); };
    const refused = await push(makeConfig(['lib'], undefined));
    expect(uploads).toEqual([]);
    expect(planBlocks(refused.plan)).toEqual([
      { dir: 'lib', reason: 'hidden-check-incomplete', detail: 'lib/otherlink is a link Vocareum manages' },
    ]);
  });
});

// ── plan, dry run and fingerprint (H12) ───────────────────────────────────────

describe('push planning: the refusal is part of the plan (H12)', () => {
  it('H12: dry run shows the refusal; fingerprint differs when the remote dot path appears', async () => {
    remote.p1.startercode = { 'a.py': '1' };
    await writeFiles('lab1/part1', { 'startercode/a.py': '2' });
    const config = makeConfig(['startercode'], undefined);

    const clean = await plan(config, { dryRun: true });
    const again = await plan(config, { dryRun: true });
    expect(again.plan.semanticFingerprint).toBe(clean.plan.semanticFingerprint);

    remote.p1.startercode['.cred'] = 's';
    const dirty = await plan(config, { dryRun: true });
    expect(dirty.plan.semanticFingerprint).not.toBe(clean.plan.semanticFingerprint);
    const shown = dirty.events.filter((e) => typeof e.message === 'string' && e.message.startsWith('Blocked (hidden-files)'));
    expect(shown).toHaveLength(1);
    expect(shown[0].message).toContain('.cred');
    expect(uploads).toEqual([]);
  });
});
