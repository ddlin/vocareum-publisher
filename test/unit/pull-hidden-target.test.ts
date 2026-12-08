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
import type { PullResolver, PullInspection } from '../../src/core/services/pull-service';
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

async function applyDrift(config: Config, run: DriftRun): Promise<readonly ServiceEvent[]> {
  const { ctx, events } = makeCtx(config);
  const inspection: PullInspection = { orphans: [], stale: [], settingsDrift: [], contentDrift: run.drift };
  await applyPull({ applyConfigUpdate: vi.fn().mockResolvedValue(undefined) } as LockedSession, ctx,
    { batch: true, verbose: false, skipContent: false }, inspection, resolver());
  return events.drain();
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

    const events = await applyDrift(config, run);
    expect(await read('asn1/.private/key')).toBe('SECRET');
    expect(await read('asn1/scripts/run.sh')).toBe('new');
    expect(hiddenSkips(events)).toContainEqual({ assignment: NAME, path: 'startercode/alias/key', reason: 'hidden_target' });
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

    const events = await applyDrift(config, run);
    expect(await read('asn1/.private/old.txt')).toBe('SECRET');
    expect(await read('asn1/scripts/run.sh')).toBe('new');
    expect(hiddenSkips(events)).toContainEqual({ assignment: NAME, path: 'startercode/alias/old.txt', reason: 'hidden_target' });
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
    const orphan = { type: 'assignment' as const, id: 'A9', name: 'Orphan Nine', message: '' };
    const inspection: PullInspection = { orphans: [orphan], stale: [], settingsDrift: [], contentDrift: [] };
    await applyPull({ applyConfigUpdate: vi.fn().mockResolvedValue(undefined) } as LockedSession, ctx,
      { batch: false, verbose: false, skipContent: false }, inspection,
      resolver({ resolveImportPath: vi.fn().mockResolvedValue('target') }));

    expect((await fs.readdir(path.join(workspaceRoot, 'target/.private'))).sort()).toEqual(['key']);
    expect(await read('target/.private/key')).toBe('SECRET');
    expect(await read('target/scripts/run.sh')).toBe('RUN');
    expect(hiddenSkips(events.drain())).toEqual(expect.arrayContaining([
      { assignment: 'Orphan Nine', path: 'startercode/key', reason: 'hidden_target' },
      { assignment: 'Orphan Nine', path: 'startercode/new.txt', reason: 'hidden_target' },
    ]));
  });
});
