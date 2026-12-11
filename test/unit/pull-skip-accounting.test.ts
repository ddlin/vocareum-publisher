/**
 * #30: a directory where the drift check skipped a path (a symlink out of the
 * part, a local file symlink, a dangling link outside the part, an unreadable
 * subdirectory) is not proven to match Vocareum. When it also has changes to
 * pull, apply keeps its stored hash (or marks it incomplete-pull when there
 * was none), drops its source, records a failure and counts it. A skip alone
 * stays a warning.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

const {
  mockDownloadContent, mockReconcile, mockGetAssignment, mockListParts, mockGetPart,
} = vi.hoisted(() => ({
  mockDownloadContent: vi.fn(),
  mockReconcile: vi.fn(),
  mockGetAssignment: vi.fn(),
  mockListParts: vi.fn(),
  mockGetPart: vi.fn(),
}));
vi.mock('../../src/api/content', async () => {
  const actual = await vi.importActual<typeof import('../../src/api/content')>('../../src/api/content');
  return { ...actual, downloadContent: mockDownloadContent };
});
vi.mock('../../src/core/reconciler', () => ({ reconcile: mockReconcile }));
vi.mock('../../src/api/assignments', () => ({ getAssignment: mockGetAssignment }));
vi.mock('../../src/api/parts', () => ({ listParts: mockListParts, getPart: mockGetPart }));

import { detectContentDrift, applyPull } from '../../src/core/services/pull-service';
import type { PullResolver, PullInspection, PullResult } from '../../src/core/services/pull-service';
import type { Assignment, Config } from '../../src/types/config';
import { CollectingEventSink } from '../../src/core/services/event-sink';
import type { ServiceEvent } from '../../src/core/services/event-sink';
import { NonInteractivePrompter } from '../../src/core/services/context';
import type { PullContext } from '../../src/core/services/context';
import type { LockedSession } from '../../src/core/session';
import { isPathConfinedToBase } from '../../src/utils/path-security';
import { INCOMPLETE_PULL_MARKER } from '../../src/core/local-scan';
import { serializePullInspection } from '../../src/commands/pull';

let workspaceRoot: string;

beforeEach(async () => {
  workspaceRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-pull-skip-accounting-')));
  mockReconcile.mockResolvedValue({ orphanedInVocareum: [], staleInConfig: [] });
});
afterEach(async () => {
  await fs.rm(workspaceRoot, { recursive: true, force: true });
  vi.restoreAllMocks();
  mockDownloadContent.mockReset();
  mockGetAssignment.mockReset();
  mockListParts.mockReset();
  mockGetPart.mockReset();
});

async function put(rel: string, content: string): Promise<void> {
  const abs = path.join(workspaceRoot, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

async function read(rel: string): Promise<string> {
  return fs.readFile(path.join(workspaceRoot, rel), 'utf8');
}

const NAME = 'Asn One';

function makeConfig(directories: string[] = ['startercode', 'scripts'], assignments?: Assignment[]): Config {
  return {
    version: '1.0',
    vocareum: { org_id: '1', course_id: 'C1', architecture: 'container', excluded_assignments: [] },
    publish_options: { sync_settings: false, sync_rubrics: false, exclude_patterns: [] },
    assignments: assignments ?? [{
      assignment_id: 'A1', name: NAME, path: 'asn1',
      parts: [{ part_id: 'P1', name: 'Part 1', path: '.', directories }],
    } as unknown as Assignment],
  } as unknown as Config;
}

function makeCtx(config: Config): { ctx: PullContext; events: CollectingEventSink } {
  const events = new CollectingEventSink();
  const ctx: PullContext = {
    persistedConfig: config,
    effectiveConfig: config,
    configPath: `${workspaceRoot}/vocareum.yaml`,
    workspaceRoot,
    events,
    prompter: new NonInteractivePrompter(),
    client: {} as never,
  };
  return { ctx, events };
}

function resolver(over: Partial<Record<keyof PullResolver, unknown>> = {}): PullResolver {
  return {
    resolveOrphanAction: vi.fn().mockResolvedValue('import'),
    resolveStaleAction: vi.fn().mockResolvedValue('skip'),
    resolveSettingsDriftAction: vi.fn().mockResolvedValue('skip'),
    resolveContentDriftAction: vi.fn().mockResolvedValue('pull'),
    resolveImportPath: vi.fn().mockImplementation((_i: unknown, s: string) => Promise.resolve(s)),
    ...over,
  } as unknown as PullResolver;
}

interface DriftRun {
  drift: Awaited<ReturnType<typeof detectContentDrift>>;
  codes: Array<{ code: string; data: Record<string, unknown> }>;
}

async function driftCheck(config: Config): Promise<DriftRun> {
  const codes: DriftRun['codes'] = [];
  const drift = await detectContentDrift(
    config, {} as never, new Set<string>(), workspaceRoot,
    (_m, d) => { if (d !== undefined) { codes.push(d as DriftRun['codes'][number]); } },
  );
  return { drift, codes };
}

interface HistoryEntry {
  status: string;
  content_state: Record<string, string>;
  failed?: Array<{ type: string; id: string; error: string }>;
}

interface ApplyRun {
  events: readonly ServiceEvent[];
  result: PullResult;
  entry: HistoryEntry | undefined;
}

function historyEntry(applyConfigUpdate: ReturnType<typeof vi.fn>): HistoryEntry | undefined {
  const update = applyConfigUpdate.mock.calls[0]?.[0] as { publish_history?: HistoryEntry[] } | undefined;
  return update?.publish_history?.[0];
}

async function applyDrift(config: Config, run: DriftRun): Promise<ApplyRun> {
  const { ctx, events } = makeCtx(config);
  const applyConfigUpdate = vi.fn().mockResolvedValue(undefined);
  const inspection: PullInspection = { orphans: [], stale: [], settingsDrift: [], contentDrift: run.drift };
  const result = await applyPull({ applyConfigUpdate } as LockedSession, ctx,
    { batch: true, verbose: false, skipContent: false }, inspection, resolver());
  return { events: events.drain(), result, entry: historyEntry(applyConfigUpdate) };
}

/** A history whose newest entry stored `stored` for each directory. */
function withHistory(config: Config, stored: Record<string, string>): Config {
  return {
    ...config,
    publish_history: [{
      timestamp: '2026-12-01T00:00:00Z', commit_sha: 'x', published_by: 'push', status: 'success',
      content_state: stored,
    }],
  } as unknown as Config;
}

function skipCodes(run: DriftRun): Array<Record<string, unknown>> {
  return run.codes.filter((c) => c.code === 'symlink_skipped').map((c) => c.data);
}

const OLD = { 'asn1/startercode': 'OLD-SC', 'asn1/scripts': 'OLD-SCR' };

describe('isPathConfinedToBase follows dangling links (#30)', () => {
  it('a dangling link to a missing file outside the base is not confined; one inside is', async () => {
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('../../outside/missing.txt', path.join(workspaceRoot, 'asn1/startercode/out.txt'));
    await fs.symlink('../scripts/missing.txt', path.join(workspaceRoot, 'asn1/startercode/in.txt'));
    const base = path.join(workspaceRoot, 'asn1');
    expect(await isPathConfinedToBase(base, path.join(base, 'startercode/out.txt'))).toBe(false);
    expect(await isPathConfinedToBase(base, path.join(base, 'startercode/in.txt'))).toBe(true);
    expect(await isPathConfinedToBase(base, path.join(base, 'startercode/new/file.txt'))).toBe(true);
  });

  it('fails closed when a dangling link cannot be resolved (an unreachable target)', async () => {
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('/unreachable-vocgit-test/x', path.join(workspaceRoot, 'asn1/startercode/out.txt'));
    const realRealpath = fs.realpath.bind(fs);
    const unreachable = new Set(['/unreachable-vocgit-test/x', '/unreachable-vocgit-test', path.parse(workspaceRoot).root]);
    vi.spyOn(fs, 'realpath').mockImplementation((async (p: string) => {
      if (unreachable.has(p)) { throw Object.assign(new Error('unreachable'), { code: 'ENOENT' }); }
      return realRealpath(p);
    }) as typeof fs.realpath);
    const base = path.join(workspaceRoot, 'asn1');
    expect(await isPathConfinedToBase(base, path.join(base, 'startercode/out.txt'))).toBe(false);
  });
});

describe('pull --json does not print apply bookkeeping (#30)', () => {
  it('serializePullInspection drops unsyncedSkips', async () => {
    await put('asn1/target.txt', 'LOCAL');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../target.txt', path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    mockDownloadContent.mockResolvedValue({
      'startercode/a.py': Buffer.from('new'),
      'startercode/linked.txt': Buffer.from('REMOTE'),
    });
    const run = await driftCheck(withHistory(makeConfig(['startercode']), OLD));
    expect(run.drift[0].partsDrift[0].unsyncedSkips).toHaveLength(1);
    const doc = serializePullInspection({ orphans: [], stale: [], settingsDrift: [], contentDrift: run.drift }) as
      { contentDrift: Array<{ partsDrift: Array<Record<string, unknown>> }> };
    expect(doc.contentDrift[0].partsDrift[0]).not.toHaveProperty('unsyncedSkips');
  });
});

describe('pull keeps the hash of a directory with a skipped path (#30)', () => {
  it('local_symlink with different content + another change in the same directory → hash kept, source dropped, failure, not written 1', async () => {
    await put('asn1/target.txt', 'LOCAL');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../target.txt', path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    await put('asn1/scripts/run.sh', 'old');
    mockDownloadContent.mockResolvedValue({
      'startercode/a.py': Buffer.from('new'),
      'startercode/linked.txt': Buffer.from('REMOTE'),
      'scripts/run.sh': Buffer.from('new'),
    });
    const base = withHistory(makeConfig(), OLD);
    const config = {
      ...base,
      publish_history: [{ ...base.publish_history![0], content_source: { 'asn1/startercode': 'push' } }],
    } as Config;
    const run = await driftCheck(config);
    expect(skipCodes(run)).toEqual([expect.objectContaining({ path: 'startercode/linked.txt', reason: 'local_symlink' })]);

    const applied = await applyDrift(config, run);
    expect(await read('asn1/startercode/a.py')).toBe('new');
    expect(await read('asn1/target.txt')).toBe('LOCAL');
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
    expect(applied.entry?.content_state['asn1/scripts']).not.toBe('OLD-SCR');
    expect(applied.entry?.failed).toEqual([expect.objectContaining({ type: 'file', id: 'asn1/startercode' })]);
    // Trust dropped: the next push verifies Vocareum's copy before replacing it.
    expect((applied.entry as { content_source?: Record<string, string> } | undefined)?.content_source?.['asn1/startercode']).toBeUndefined();
  });

  it('local_symlink with the same content + another change → still skipped: hash kept, failure (hashes ignore symlinks, #34)', async () => {
    await put('asn1/target.txt', 'SAME');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../target.txt', path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    mockDownloadContent.mockResolvedValue({
      'startercode/a.py': Buffer.from('new'),
      'startercode/linked.txt': Buffer.from('SAME'),
    });
    const config = withHistory(makeConfig(['startercode']), OLD);
    const run = await driftCheck(config);
    expect(skipCodes(run)).toEqual([expect.objectContaining({ path: 'startercode/linked.txt', reason: 'local_symlink' })]);
    const applied = await applyDrift(config, run);
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.result.directoriesNotSynced).toBe(1);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
    expect((await fs.lstat(path.join(workspaceRoot, 'asn1/startercode/linked.txt'))).isSymbolicLink()).toBe(true);
  });

  it('a skip alone (nothing else to pull anywhere) → warning only, no drift entry, nothing written', async () => {
    await put('asn1/target.txt', 'LOCAL');
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('../target.txt', path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    mockDownloadContent.mockResolvedValue({ 'startercode/linked.txt': Buffer.from('REMOTE') });
    const run = await driftCheck(withHistory(makeConfig(['startercode']), OLD));
    expect(skipCodes(run)).toEqual([expect.objectContaining({ reason: 'local_symlink' })]);
    expect(run.drift).toEqual([]);
  });

  it('a skip in one directory, a change only in another → the changed one is hashed, the skipped one untouched, success', async () => {
    await put('asn1/target.txt', 'LOCAL');
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('../target.txt', path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    await put('asn1/scripts/run.sh', 'old');
    mockDownloadContent.mockResolvedValue({
      'startercode/linked.txt': Buffer.from('REMOTE'),
      'scripts/run.sh': Buffer.from('new'),
    });
    const config = withHistory(makeConfig(), OLD);
    const applied = await applyDrift(config, await driftCheck(config));
    expect(applied.result.filesNotWritten).toBe(0);
    expect(applied.entry?.status).toBe('success');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
    expect(applied.entry?.content_state['asn1/scripts']).not.toBe('OLD-SCR');
  });

  it('escapes_part (a link to an existing file outside the part) + another change → hash kept, failure', async () => {
    await put('outside/secret.txt', 'OUT');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../../outside/secret.txt', path.join(workspaceRoot, 'asn1/startercode/out.txt'));
    mockDownloadContent.mockResolvedValue({
      'startercode/a.py': Buffer.from('new'),
      'startercode/out.txt': Buffer.from('REMOTE'),
    });
    const config = withHistory(makeConfig(['startercode']), OLD);
    const run = await driftCheck(config);
    expect(skipCodes(run)).toContainEqual(expect.objectContaining({ path: 'startercode/out.txt', reason: 'escapes_part' }));
    expect(run.drift[0].partsDrift[0].unsyncedSkips).toEqual([{ path: 'startercode/out.txt', reason: 'escapes_part', remote: true }]);
    const applied = await applyDrift(config, run);
    expect(await read('outside/secret.txt')).toBe('OUT');
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
  });

  it('a dangling link to a missing file outside the part is escapes_part at planning; with another change → hash kept, nothing created outside', async () => {
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../../outside/missing.txt', path.join(workspaceRoot, 'asn1/startercode/out.txt'));
    mockDownloadContent.mockResolvedValue({
      'startercode/a.py': Buffer.from('new'),
      'startercode/out.txt': Buffer.from('REMOTE'),
    });
    const config = withHistory(makeConfig(['startercode']), OLD);
    const run = await driftCheck(config);
    expect(skipCodes(run)).toContainEqual(expect.objectContaining({ path: 'startercode/out.txt', reason: 'escapes_part' }));
    expect(Object.keys(run.drift[0].partsDrift[0].remoteFiles)).not.toContain('startercode/out.txt');
    const applied = await applyDrift(config, run);
    await expect(fs.stat(path.join(workspaceRoot, 'outside/missing.txt'))).rejects.toThrow();
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
  });

  it('a local-only escaping subdirectory + another change → hash kept, failure; not counted as a file not written', async () => {
    await put('outside/dir/x.txt', 'OUT');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../../outside/dir', path.join(workspaceRoot, 'asn1/startercode/sub'));
    mockDownloadContent.mockResolvedValue({ 'startercode/a.py': Buffer.from('new') });
    const config = withHistory(makeConfig(['startercode']), OLD);
    const run = await driftCheck(config);
    expect(skipCodes(run)).toEqual([expect.objectContaining({ path: 'startercode/sub', reason: 'escapes_part' })]);
    const applied = await applyDrift(config, run);
    expect(await read('outside/dir/x.txt')).toBe('OUT');
    expect(applied.result.filesNotWritten).toBe(0);
    expect(applied.result.directoriesNotSynced).toBe(1);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
  });

  it('an escaping subdirectory with remote files under it counts each remote file once, not the subdirectory again', async () => {
    await put('outside/dir/x.txt', 'OUT');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../../outside/dir', path.join(workspaceRoot, 'asn1/startercode/sub'));
    mockDownloadContent.mockResolvedValue({
      'startercode/a.py': Buffer.from('new'),
      'startercode/sub/x.txt': Buffer.from('R1'),
      'startercode/sub/y.txt': Buffer.from('R2'),
    });
    const config = withHistory(makeConfig(['startercode']), OLD);
    const run = await driftCheck(config);
    expect(run.drift[0].partsDrift[0].unsyncedSkips?.map((u) => u.path).sort())
      .toEqual(['startercode/sub/x.txt', 'startercode/sub/y.txt']);
    const applied = await applyDrift(config, run);
    expect(await read('outside/dir/x.txt')).toBe('OUT');
    expect(applied.result.filesNotWritten).toBe(2);
    expect(applied.result.directoriesNotSynced).toBe(1);
  });

  it('a link into a dot path and a local_symlink in one directory → source dropped, both counted, one failure entry', async () => {
    await put('asn1/.private/key', 'SECRET');
    await put('asn1/target.txt', 'LOCAL');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../.private', path.join(workspaceRoot, 'asn1/startercode/alias'));
    await fs.symlink('../target.txt', path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    mockDownloadContent.mockResolvedValue({
      'startercode/a.py': Buffer.from('new'),
      'startercode/alias/key': Buffer.from('R1'),
      'startercode/linked.txt': Buffer.from('R2'),
    });
    const base = withHistory(makeConfig(['startercode']), OLD);
    const config = {
      ...base,
      publish_history: [{ ...base.publish_history![0], content_source: { 'asn1/startercode': 'push' } }],
    } as Config;
    const applied = await applyDrift(config, await driftCheck(config));
    expect(await read('asn1/.private/key')).toBe('SECRET');
    expect(await read('asn1/startercode/a.py')).toBe('new');
    expect(applied.result.filesNotWritten).toBe(2);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
    expect((applied.entry as { content_source?: Record<string, string> } | undefined)?.content_source?.['asn1/startercode']).toBeUndefined();
    expect(applied.entry?.failed?.filter((f) => f.id === 'asn1/startercode')).toHaveLength(1);
  });

  it('no stored value for the directory + a skip + another change → marked incomplete-pull, so push refuses it', async () => {
    await put('asn1/target.txt', 'LOCAL');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../target.txt', path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    mockDownloadContent.mockResolvedValue({
      'startercode/a.py': Buffer.from('new'),
      'startercode/linked.txt': Buffer.from('REMOTE'),
    });
    const config = makeConfig(['startercode']);
    const applied = await applyDrift(config, await driftCheck(config));
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe(INCOMPLETE_PULL_MARKER);
  });

  it('a directory marked incomplete-pull with a local-only escaping subdirectory stays incomplete (not reported as completed)', async () => {
    await put('outside/dir/x.txt', 'OUT');
    await put('asn1/startercode/a.py', 'same');
    await fs.symlink('../../outside/dir', path.join(workspaceRoot, 'asn1/startercode/sub'));
    mockDownloadContent.mockResolvedValue({ 'startercode/a.py': Buffer.from('same') });
    const config = withHistory(makeConfig(['startercode']), { 'asn1/startercode': INCOMPLETE_PULL_MARKER });
    const run = await driftCheck(config);
    const part = run.drift[0].partsDrift[0];
    expect(part.incompleteDirectories ?? []).toEqual([]);
    expect(part.stillIncompleteDirectories).toEqual(['startercode']);
    const applied = await applyDrift(config, run);
    expect(applied.result.contentPulled).toBe(0);
    expect(applied.entry?.content_state['asn1/startercode']).toBe(INCOMPLETE_PULL_MARKER);
  });

  it('once the link is fixed, the next pull stores the hash and succeeds', async () => {
    await put('asn1/target.txt', 'LOCAL');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../target.txt', path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    mockDownloadContent.mockResolvedValue({
      'startercode/a.py': Buffer.from('new'),
      'startercode/linked.txt': Buffer.from('REMOTE'),
    });
    const config = withHistory(makeConfig(['startercode']), OLD);
    const first = await applyDrift(config, await driftCheck(config));
    // The next pull starts from the history the failed run wrote.
    const after = { ...config, publish_history: [first.entry] } as unknown as Config;
    expect(first.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
    // The user replaces the link with a regular file.
    await fs.unlink(path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    await put('asn1/startercode/linked.txt', 'LOCAL');
    const run = await driftCheck(after);
    expect(skipCodes(run)).toEqual([]);
    const applied = await applyDrift(after, run);
    expect(await read('asn1/startercode/linked.txt')).toBe('REMOTE');
    expect(applied.entry?.status).toBe('success');
    expect(applied.entry?.content_state['asn1/startercode']).not.toBe('OLD-SC');
  });
});
