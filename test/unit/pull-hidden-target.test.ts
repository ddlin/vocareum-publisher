/**
 * Pull never writes or unlinks THROUGH a link whose resolved parent chain has
 * a dot segment relative to the part directory (P2): `startercode/alias ->
 * ../.private` must not let a pull overwrite or delete `.private/key`. The
 * rule is checked at planning and again immediately before each write/unlink.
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
import { resolvesToHiddenTarget } from '../../src/utils/path-security';

let workspaceRoot: string;

beforeEach(async () => {
  workspaceRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-pull-hidden-target-')));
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

function hiddenSkips(events: readonly ServiceEvent[]): unknown[] {
  return events.filter((e) => e.code === 'symlink_skipped').map((e) => e.data);
}

describe('resolvesToHiddenTarget', () => {
  it('is false for an ordinary path, true through a link into a dot directory', async () => {
    await put('asn1/.private/key', 'SECRET');
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('../.private', path.join(workspaceRoot, 'asn1/startercode/alias'));
    const base = path.join(workspaceRoot, 'asn1');
    expect(await resolvesToHiddenTarget(base, 'startercode/a.txt')).toBe(false);
    expect(await resolvesToHiddenTarget(base, 'startercode/new/deeper/a.txt')).toBe(false);
    expect(await resolvesToHiddenTarget(base, 'startercode/alias/key')).toBe(true);
    expect(await resolvesToHiddenTarget(base, 'startercode/alias/missing/x')).toBe(true);
  });

  it('judges only the part-relative portion: a part under .course/a1 is not hidden', async () => {
    await put('.course/a1/startercode/a.txt', 'x');
    expect(await resolvesToHiddenTarget(path.join(workspaceRoot, '.course/a1'), 'startercode/a.txt')).toBe(false);
  });

  it('FW6: a dangling link into a dot directory (alias -> .private/not-yet) is hidden, not fail-open', async () => {
    await fs.mkdir(path.join(workspaceRoot, 'asn1/.private'), { recursive: true });
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('../.private/not-yet', path.join(workspaceRoot, 'asn1/startercode/alias'));
    const base = path.join(workspaceRoot, 'asn1');
    expect(await resolvesToHiddenTarget(base, 'startercode/alias/key')).toBe(true);
    expect(await resolvesToHiddenTarget(base, 'startercode/alias/deeper/key')).toBe(true);
    // A dangling link to an ordinary missing path is not hidden.
    await fs.symlink('../plain/not-yet', path.join(workspaceRoot, 'asn1/startercode/plain'));
    expect(await resolvesToHiddenTarget(base, 'startercode/plain/key')).toBe(false);
    // Chained: a dangling link whose target goes through another link into a dot path.
    await fs.symlink('alias', path.join(workspaceRoot, 'asn1/startercode/chain'));
    expect(await resolvesToHiddenTarget(base, 'startercode/chain/key')).toBe(true);
  });

  it('FW6: a link cycle is not followed forever', async () => {
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('b', path.join(workspaceRoot, 'asn1/startercode/a'));
    await fs.symlink('a', path.join(workspaceRoot, 'asn1/startercode/b'));
    expect(await resolvesToHiddenTarget(path.join(workspaceRoot, 'asn1'), 'startercode/a/key')).toBe(false);
  });

  it('FW6: a dangling link resolves against its real directory, not its lexical one', async () => {
    // startercode -> deep/.hidden/inner, and inner/alias -> ../y (dangling).
    // The OS resolves ../y from the link's real parent: deep/.hidden/y.
    await fs.mkdir(path.join(workspaceRoot, 'asn1/deep/.hidden/inner'), { recursive: true });
    await fs.symlink('deep/.hidden/inner', path.join(workspaceRoot, 'asn1/startercode'));
    await fs.symlink('../y', path.join(workspaceRoot, 'asn1/deep/.hidden/inner/alias'));
    expect(await resolvesToHiddenTarget(path.join(workspaceRoot, 'asn1'), 'startercode/alias/key')).toBe(true);
  });

  it('FW6: a link cycle inside a folder that resolves into a dot path is still hidden', async () => {
    await fs.mkdir(path.join(workspaceRoot, 'asn1/.private'), { recursive: true });
    await fs.symlink('.private', path.join(workspaceRoot, 'asn1/startercode'));
    await fs.symlink('b', path.join(workspaceRoot, 'asn1/.private/a'));
    await fs.symlink('a', path.join(workspaceRoot, 'asn1/.private/b'));
    expect(await resolvesToHiddenTarget(path.join(workspaceRoot, 'asn1'), 'startercode/a/key')).toBe(true);
  });

  it('FW6: an absolute dangling link target into a dot directory is hidden', async () => {
    await fs.mkdir(path.join(workspaceRoot, 'asn1/.private'), { recursive: true });
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink(path.join(workspaceRoot, 'asn1/.private/not-yet'), path.join(workspaceRoot, 'asn1/startercode/alias'));
    expect(await resolvesToHiddenTarget(path.join(workspaceRoot, 'asn1'), 'startercode/alias/key')).toBe(true);
  });

  it('FW6: a dangling target with `..` after a link is resolved by the OS, not cleaned up as text', async () => {
    // evil -> ../.hidden/deeper; alias -> evil/../y. The OS follows evil first,
    // so `..` climbs out of .hidden/deeper: the real target is .hidden/y.
    await fs.mkdir(path.join(workspaceRoot, 'asn1/.hidden/deeper'), { recursive: true });
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('../.hidden/deeper', path.join(workspaceRoot, 'asn1/startercode/evil'));
    await fs.symlink('evil/../y', path.join(workspaceRoot, 'asn1/startercode/alias'));
    expect(await resolvesToHiddenTarget(path.join(workspaceRoot, 'asn1'), 'startercode/alias/key')).toBe(true);
  });

  it('FW6: a cycle reached through a dangling link into a dot directory is judged where it was reached', async () => {
    await fs.mkdir(path.join(workspaceRoot, 'asn1/.p'), { recursive: true });
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('d', path.join(workspaceRoot, 'asn1/.p/c'));
    await fs.symlink('c', path.join(workspaceRoot, 'asn1/.p/d'));
    await fs.symlink('../.p/c', path.join(workspaceRoot, 'asn1/startercode/alias'));
    expect(await resolvesToHiddenTarget(path.join(workspaceRoot, 'asn1'), 'startercode/alias/key')).toBe(true);
  });

  it('FW6: a dangling link to a path outside the part is not hidden', async () => {
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('../../.outside/x', path.join(workspaceRoot, 'asn1/startercode/out'));
    expect(await resolvesToHiddenTarget(path.join(workspaceRoot, 'asn1'), 'startercode/out/key')).toBe(false);
  });

  it('is false when the part base does not exist', async () => {
    expect(await resolvesToHiddenTarget(path.join(workspaceRoot, 'nope'), 'startercode/a.txt')).toBe(false);
  });
});

describe('pull never writes or unlinks through a link into a dot path (P2)', () => {
  it('H18: startercode -> .private, remote startercode empty → .private/* untouched; symlink_skipped hidden_target', async () => {
    await put('asn1/.private/key', 'SECRET');
    await fs.symlink('.private', path.join(workspaceRoot, 'asn1/startercode'));
    await put('asn1/scripts/run.sh', 'old');
    mockDownloadContent.mockResolvedValue({ 'scripts/run.sh': Buffer.from('new') });

    const config = makeConfig();
    const run = await driftCheck(config);
    const diffs = run.drift.flatMap((d) => d.partsDrift.flatMap((p) => p.fileDiffs));
    expect(diffs).toEqual([{ filePath: 'scripts/run.sh', status: 'modified' }]);
    expect(run.codes).toContainEqual({
      code: 'symlink_skipped', data: { assignment: NAME, path: 'startercode/key', reason: 'hidden_target' },
    });

    await applyDrift(config, run);
    expect(await read('asn1/.private/key')).toBe('SECRET');
    expect(await read('asn1/scripts/run.sh')).toBe('new');
  });

  it('H19: alias -> .private in startercode, remote alias/key differs → .private/key bytes unchanged on disk, no throw, other dirs applied', async () => {
    await put('asn1/.private/key', 'SECRET');
    await put('asn1/startercode/a.txt', 'a-old');
    await fs.symlink('../.private', path.join(workspaceRoot, 'asn1/startercode/alias'));
    await put('asn1/scripts/run.sh', 'old');
    mockDownloadContent.mockResolvedValue({
      'startercode/a.txt': Buffer.from('a-new'),
      'startercode/alias/key': Buffer.from('REMOTE'),
      'scripts/run.sh': Buffer.from('new'),
    });

    const config = makeConfig();
    const run = await driftCheck(config);
    const part = run.drift[0].partsDrift[0];
    expect(part.fileDiffs.map((d) => d.filePath).sort()).toEqual(['scripts/run.sh', 'startercode/a.txt']);
    expect(Object.keys(part.remoteFiles)).not.toContain('startercode/alias/key');
    expect(run.codes).toContainEqual({
      code: 'symlink_skipped', data: { assignment: NAME, path: 'startercode/alias/key', reason: 'hidden_target' },
    });

    await applyDrift(config, run);
    expect(await read('asn1/.private/key')).toBe('SECRET');
    expect(await read('asn1/startercode/a.txt')).toBe('a-new');
    expect(await read('asn1/scripts/run.sh')).toBe('new');
  });

  it('H19b: alias swapped to a .private symlink between plan and apply → .private/key unchanged', async () => {
    await put('asn1/.private/key', 'SECRET');
    await put('asn1/startercode/alias/key', 'plain-old');
    await put('asn1/scripts/run.sh', 'old');
    mockDownloadContent.mockResolvedValue({
      'startercode/alias/key': Buffer.from('REMOTE'),
      'scripts/run.sh': Buffer.from('new'),
    });

    const config = makeConfig();
    const run = await driftCheck(config);
    expect(run.drift[0].partsDrift[0].fileDiffs).toContainEqual({ filePath: 'startercode/alias/key', status: 'modified' });

    // The swap, while the confirmation prompt was open.
    await fs.rm(path.join(workspaceRoot, 'asn1/startercode/alias'), { recursive: true });
    await fs.symlink('../.private', path.join(workspaceRoot, 'asn1/startercode/alias'));

    const applied = await applyDrift(withHistory(config, { 'asn1/startercode': 'OLD-SC', 'asn1/scripts': 'OLD-SCR' }), run);
    expect(await read('asn1/.private/key')).toBe('SECRET');
    expect(await read('asn1/scripts/run.sh')).toBe('new');
    expect(hiddenSkips(applied.events)).toContainEqual({ assignment: NAME, path: 'startercode/alias/key', reason: 'hidden_target' });
    // The skipped directory's hash is not advanced; the run is partial.
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
    expect(applied.entry?.content_state['asn1/scripts']).not.toBe('OLD-SCR');
    expect(applied.entry?.failed).toContainEqual(expect.objectContaining({ type: 'file', id: 'asn1/startercode' }));
  });

  it('H19b: a planned delete under alias swapped to a .private symlink before apply → .private file not unlinked', async () => {
    await put('asn1/.private/old.txt', 'SECRET');
    await put('asn1/startercode/alias/old.txt', 'plain');
    await put('asn1/scripts/run.sh', 'old');
    mockDownloadContent.mockResolvedValue({ 'scripts/run.sh': Buffer.from('new') });

    const config = makeConfig();
    const run = await driftCheck(config);
    expect(run.drift[0].partsDrift[0].fileDiffs).toContainEqual({ filePath: 'startercode/alias/old.txt', status: 'deleted' });

    await fs.rm(path.join(workspaceRoot, 'asn1/startercode/alias'), { recursive: true });
    await fs.symlink('../.private', path.join(workspaceRoot, 'asn1/startercode/alias'));

    const applied = await applyDrift(withHistory(config, { 'asn1/startercode': 'OLD-SC' }), run);
    expect(await read('asn1/.private/old.txt')).toBe('SECRET');
    expect(await read('asn1/scripts/run.sh')).toBe('new');
    expect(hiddenSkips(applied.events)).toContainEqual({ assignment: NAME, path: 'startercode/alias/old.txt', reason: 'hidden_target' });
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
  });

  it('H19b: a phase-3 write (blocked by a deleted path) swapped into .private before apply → not written, partial', async () => {
    // `sub/key` is a local file the remote deleted, and the remote now has a
    // directory of that name, so the write of `sub/key/x` waits for the
    // unlink (phase 3). Between plan and apply, `sub` becomes a link to
    // `.private`: both the unlink and the phase-3 write would land there.
    await put('asn1/.private/key/x', 'SECRET');
    await put('asn1/startercode/sub/key', 'local file, deleted on remote');
    await put('asn1/scripts/run.sh', 'old');
    mockDownloadContent.mockResolvedValue({
      'startercode/sub/key/x': Buffer.from('REMOTE'),
      'scripts/run.sh': Buffer.from('new'),
    });

    const config = makeConfig();
    const run = await driftCheck(config);
    const diffs = run.drift[0].partsDrift[0].fileDiffs;
    expect(diffs).toContainEqual({ filePath: 'startercode/sub/key', status: 'deleted' });
    expect(diffs).toContainEqual({ filePath: 'startercode/sub/key/x', status: 'added' });

    await fs.rm(path.join(workspaceRoot, 'asn1/startercode/sub'), { recursive: true });
    await fs.symlink('../.private', path.join(workspaceRoot, 'asn1/startercode/sub'));

    const applied = await applyDrift(withHistory(config, { 'asn1/startercode': 'OLD-SC' }), run);
    expect(await read('asn1/.private/key/x')).toBe('SECRET');
    expect(await read('asn1/scripts/run.sh')).toBe('new');
    expect(hiddenSkips(applied.events)).toEqual(expect.arrayContaining([
      { assignment: NAME, path: 'startercode/sub/key', reason: 'hidden_target' },
      { assignment: NAME, path: 'startercode/sub/key/x', reason: 'hidden_target' },
    ]));
    expect(applied.result.filesNotWritten).toBe(2);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
  });

  it('FW1a: only a protected alias differs (ordinary stored hash) → a drift entry, not clean; not written, hash kept, failed', async () => {
    await put('asn1/.private/key', 'SECRET');
    await put('asn1/startercode/a.txt', 'same');
    await fs.symlink('../.private', path.join(workspaceRoot, 'asn1/startercode/alias'));
    mockDownloadContent.mockResolvedValue({
      'startercode/a.txt': Buffer.from('same'),
      'startercode/alias/key': Buffer.from('REMOTE'),
    });

    const config = withHistory(makeConfig(['startercode']), { 'asn1/startercode': 'OLD-SC' });
    const run = await driftCheck(config);
    // The check must reach apply: an empty drift list prints "No sync issues found".
    expect(run.drift).toHaveLength(1);
    const part = run.drift[0].partsDrift[0];
    expect(part.fileDiffs).toEqual([]);
    expect(part.hiddenTargetSkipped).toEqual(['startercode/alias/key']);

    const applied = await applyDrift(config, run);
    expect(await read('asn1/.private/key')).toBe('SECRET');
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
    expect(applied.entry?.failed).toContainEqual(expect.objectContaining({ type: 'file', id: 'asn1/startercode' }));
  });

  it('FW1a: a declined drift with a planning-time skip still counts the file as not written', async () => {
    await put('asn1/.private/key', 'SECRET');
    await fs.mkdir(path.join(workspaceRoot, 'asn1/startercode'), { recursive: true });
    await fs.symlink('../.private', path.join(workspaceRoot, 'asn1/startercode/alias'));
    mockDownloadContent.mockResolvedValue({ 'startercode/alias/key': Buffer.from('REMOTE') });

    const config = withHistory(makeConfig(['startercode']), { 'asn1/startercode': 'OLD-SC' });
    const run = await driftCheck(config);
    const { ctx } = makeCtx(config);
    const applyConfigUpdate = vi.fn().mockResolvedValue(undefined);
    const inspection: PullInspection = { orphans: [], stale: [], settingsDrift: [], contentDrift: run.drift };
    const result = await applyPull({ applyConfigUpdate } as LockedSession, ctx,
      { batch: false, verbose: false, skipContent: false }, inspection,
      resolver({ resolveContentDriftAction: vi.fn().mockResolvedValue('skip') }));
    expect(result.filesNotWritten).toBe(1);
    // A skipped check writes nothing on its own.
    expect(applyConfigUpdate).not.toHaveBeenCalled();
    expect(await read('asn1/.private/key')).toBe('SECRET');
  });

  it('FW1b: alias + an ordinary changed file in one directory, accepted → a.txt written, hash NOT advanced, failed', async () => {
    await put('asn1/.private/key', 'SECRET');
    await put('asn1/startercode/a.txt', 'OLD');
    await fs.symlink('../.private', path.join(workspaceRoot, 'asn1/startercode/alias'));
    await put('asn1/scripts/run.sh', 'old');
    mockDownloadContent.mockResolvedValue({
      'startercode/a.txt': Buffer.from('NEW'),
      'startercode/alias/key': Buffer.from('REMOTE'),
      'scripts/run.sh': Buffer.from('new'),
    });

    const config = withHistory(makeConfig(), { 'asn1/startercode': 'OLD-SC', 'asn1/scripts': 'OLD-SCR' });
    const run = await driftCheck(config);
    const applied = await applyDrift(config, run);
    expect(await read('asn1/.private/key')).toBe('SECRET');
    expect(await read('asn1/startercode/a.txt')).toBe('NEW');
    expect(await read('asn1/scripts/run.sh')).toBe('new');
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
    expect(applied.entry?.content_state['asn1/scripts']).toMatch(/^[0-9a-f]{64}$/);
    expect(applied.entry?.failed).toContainEqual(expect.objectContaining({ type: 'file', id: 'asn1/startercode' }));
  });

  it('FW1c: startercode -> .private, deletion only → .private file kept, not clean, hash kept, failed', async () => {
    await put('asn1/.private/key', 'SECRET');
    await fs.symlink('.private', path.join(workspaceRoot, 'asn1/startercode'));
    mockDownloadContent.mockResolvedValue({});

    const config = withHistory(makeConfig(['startercode']), { 'asn1/startercode': 'OLD-SC' });
    const run = await driftCheck(config);
    expect(run.drift).toHaveLength(1);
    expect(run.drift[0].partsDrift[0].hiddenTargetSkipped).toEqual(['startercode/key']);
    expect(run.drift[0].partsDrift[0].fileDiffs).toEqual([]);

    const applied = await applyDrift(config, run);
    expect(await read('asn1/.private/key')).toBe('SECRET');
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.entry?.status).toBe('failed');
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
  });

  it('FW6: alias -> .private/not-yet with .private existing → nothing created under .private; symlink_skipped hidden_target', async () => {
    await fs.mkdir(path.join(workspaceRoot, 'asn1/.private'), { recursive: true });
    await put('asn1/startercode/a.txt', 'OLD');
    await fs.symlink('../.private/not-yet', path.join(workspaceRoot, 'asn1/startercode/alias'));
    await put('asn1/scripts/run.sh', 'old');
    mockDownloadContent.mockResolvedValue({
      'startercode/a.txt': Buffer.from('NEW'),
      'startercode/alias/key': Buffer.from('REMOTE'),
      'scripts/run.sh': Buffer.from('new'),
    });

    const config = withHistory(makeConfig(), { 'asn1/startercode': 'OLD-SC' });
    const run = await driftCheck(config);
    expect(run.codes).toContainEqual({
      code: 'symlink_skipped', data: { assignment: NAME, path: 'startercode/alias/key', reason: 'hidden_target' },
    });
    expect(Object.keys(run.drift[0].partsDrift[0].remoteFiles)).not.toContain('startercode/alias/key');

    const applied = await applyDrift(config, run);
    expect(await fs.readdir(path.join(workspaceRoot, 'asn1/.private'))).toEqual([]);
    expect(await read('asn1/startercode/a.txt')).toBe('NEW');
    expect(await read('asn1/scripts/run.sh')).toBe('new');
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.entry?.content_state['asn1/startercode']).toBe('OLD-SC');
  });

  it('FW6: the same link appearing between plan and apply → the write-time check skips it; nothing under .private', async () => {
    await fs.mkdir(path.join(workspaceRoot, 'asn1/.private'), { recursive: true });
    await put('asn1/startercode/alias/key', 'plain-old');
    await put('asn1/scripts/run.sh', 'old');
    mockDownloadContent.mockResolvedValue({
      'startercode/alias/key': Buffer.from('REMOTE'),
      'scripts/run.sh': Buffer.from('new'),
    });
    const config = withHistory(makeConfig(), { 'asn1/startercode': 'OLD-SC' });
    const run = await driftCheck(config);

    await fs.rm(path.join(workspaceRoot, 'asn1/startercode/alias'), { recursive: true });
    await fs.symlink('../.private/not-yet', path.join(workspaceRoot, 'asn1/startercode/alias'));

    const applied = await applyDrift(config, run);
    expect(await fs.readdir(path.join(workspaceRoot, 'asn1/.private'))).toEqual([]);
    expect(await read('asn1/scripts/run.sh')).toBe('new');
    expect(hiddenSkips(applied.events)).toContainEqual({ assignment: NAME, path: 'startercode/alias/key', reason: 'hidden_target' });
    expect(applied.result.filesNotWritten).toBe(1);
    expect(applied.entry?.status).toBe('failed');
  });

  it('H17b: import into a tree where startercode -> .private → nothing created under .private', async () => {
    await put('target/.private/key', 'SECRET');
    await fs.symlink('.private', path.join(workspaceRoot, 'target/startercode'));
    mockGetAssignment.mockResolvedValue({ id: 'A9', name: 'Orphan Nine' });
    mockListParts.mockResolvedValue([{ id: 'P9', name: 'Part 1', seqnum: '1', deleted: '0' }]);
    mockGetPart.mockResolvedValue({ id: 'P9', name: 'Part 1', seqnum: '1', deleted: '0' });
    mockDownloadContent.mockResolvedValue({
      'startercode/key': Buffer.from('REMOTE'),
      'startercode/new.txt': Buffer.from('NEW'),
      'scripts/run.sh': Buffer.from('RUN'),
    });
    const config = makeConfig(undefined, []);
    const { ctx, events } = makeCtx(config);
    const applyConfigUpdate = vi.fn().mockResolvedValue(undefined);
    const orphan = { type: 'assignment' as const, id: 'A9', name: 'Orphan Nine', message: '' };
    const inspection: PullInspection = { orphans: [orphan], stale: [], settingsDrift: [], contentDrift: [] };
    const result = await applyPull({ applyConfigUpdate } as LockedSession, ctx,
      { batch: false, verbose: false, skipContent: false }, inspection,
      resolver({ resolveImportPath: vi.fn().mockResolvedValue('target') }));

    // startercode is recorded as incomplete-pull, not hashed as complete.
    const entry = historyEntry(applyConfigUpdate);
    expect(entry?.content_state['target/startercode']).toBe('incomplete-pull');
    expect(entry?.content_state['target/scripts']).toMatch(/^[0-9a-f]{64}$/);
    expect(entry?.status).toBe('failed');
    expect(result.filesNotWritten).toBe(2);
    expect(result.filesNotDownloaded).toBe(0);
    const partLine = events.drain().find((e) => typeof e.message === 'string' && e.message.includes('Part 1/1'));
    expect(partLine?.message).toContain('wrote 1 file, 2 NOT written');

    expect((await fs.readdir(path.join(workspaceRoot, 'target/.private'))).sort()).toEqual(['key']);
    expect(await read('target/.private/key')).toBe('SECRET');
    expect(await read('target/scripts/run.sh')).toBe('RUN');
    expect(hiddenSkips(events.drain())).toEqual(expect.arrayContaining([
      { assignment: 'Orphan Nine', path: 'startercode/key', reason: 'hidden_target' },
      { assignment: 'Orphan Nine', path: 'startercode/new.txt', reason: 'hidden_target' },
    ]));
  });
});
