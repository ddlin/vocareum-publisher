/**
 * #30: a directory where the drift check skipped a path (a symlink out of the
 * part, a local symlink whose content differs, a dangling link outside the
 * part) is not proven to match Vocareum. When it also has changes to pull,
 * apply keeps its stored hash, drops its source, records a failure and counts
 * the skip as not written. A skip alone stays a warning.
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

  it('local_symlink with the same content + another change → no skip, hash stored, success', async () => {
    await put('asn1/target.txt', 'SAME');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../target.txt', path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    mockDownloadContent.mockResolvedValue({
      'startercode/a.py': Buffer.from('new'),
      'startercode/linked.txt': Buffer.from('SAME'),
    });
    const config = withHistory(makeConfig(['startercode']), OLD);
    const run = await driftCheck(config);
    expect(skipCodes(run)).toEqual([]);
    expect(run.drift[0].partsDrift[0].fileDiffs).toEqual([{ filePath: 'startercode/a.py', status: 'modified' }]);
    expect(Object.keys(run.drift[0].partsDrift[0].remoteFiles)).not.toContain('startercode/linked.txt');

    const applied = await applyDrift(config, run);
    expect(applied.result.filesNotWritten).toBe(0);
    expect(applied.entry?.status).toBe('success');
    expect(applied.entry?.content_state['asn1/startercode']).not.toBe('OLD-SC');
    expect((await fs.lstat(path.join(workspaceRoot, 'asn1/startercode/linked.txt'))).isSymbolicLink()).toBe(true);
  });

  it('local_symlink with the same content and nothing else → no drift, no warning', async () => {
    await put('asn1/target.txt', 'SAME');
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('../target.txt', path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    mockDownloadContent.mockResolvedValue({ 'startercode/linked.txt': Buffer.from('SAME') });
    const run = await driftCheck(withHistory(makeConfig(['startercode']), OLD));
    expect(skipCodes(run)).toEqual([]);
    expect(run.drift).toEqual([]);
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
    expect(run.drift[0].partsDrift[0].unsyncedSkips).toEqual([{ path: 'startercode/out.txt', reason: 'escapes_part' }]);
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

  it('an escaping subdirectory + another change in the same directory → hash kept, failure', async () => {
    await put('outside/dir/x.txt', 'OUT');
    await put('asn1/startercode/a.py', 'old');
    await fs.symlink('../../outside/dir', path.join(workspaceRoot, 'asn1/startercode/sub'));
    mockDownloadContent.mockResolvedValue({ 'startercode/a.py': Buffer.from('new') });
    const config = withHistory(makeConfig(['startercode']), OLD);
    const run = await driftCheck(config);
    expect(skipCodes(run)).toEqual([expect.objectContaining({ path: 'startercode/sub', reason: 'escapes_part' })]);
    const applied = await applyDrift(config, run);
    expect(await read('outside/dir/x.txt')).toBe('OUT');
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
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
    await applyDrift(config, await driftCheck(config));
    // The user replaces the link with a regular file.
    await fs.unlink(path.join(workspaceRoot, 'asn1/startercode/linked.txt'));
    await put('asn1/startercode/linked.txt', 'LOCAL');
    const run = await driftCheck(config);
    expect(skipCodes(run)).toEqual([]);
    const applied = await applyDrift(config, run);
    expect(await read('asn1/startercode/linked.txt')).toBe('REMOTE');
    expect(applied.entry?.status).toBe('success');
    expect(applied.entry?.content_state['asn1/startercode']).not.toBe('OLD-SC');
  });
});
