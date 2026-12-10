/**
 * Pull never writes, overwrites or deletes a local dot path (P1) and never
 * truncates or follows an existing .gitkeep (P3).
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

import {
  detectContentDrift, applyPull, inspectPull, skipContentExcludePatterns,
} from '../../src/core/services/pull-service';
import type { PullResolver, PullInspection, ContentDriftSkip } from '../../src/core/services/pull-service';
import type { Assignment, Config, DirectoryType } from '../../src/types/config';
import { CollectingEventSink } from '../../src/core/services/event-sink';
import { NonInteractivePrompter } from '../../src/core/services/context';
import type { PullContext } from '../../src/core/services/context';
import type { PullRequest } from '../../src/core/services/types';
import type { LockedSession } from '../../src/core/session';
import { calculateDirectoryHash, compileExcludedPathMatcher } from '../../src/utils/files';
import { FakeVocareumTree, install } from '../helpers/fake-vocareum-tree';

let workspaceRoot: string;

beforeEach(async () => {
  workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vocgit-pull-hidden-'));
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

const assignment = (): Assignment => ({
  assignment_id: 'A1',
  name: 'Asn One',
  path: 'asn1',
  parts: [{ part_id: 'P1', name: 'Part 1', path: '.', directories: ['data'] }],
} as unknown as Assignment);

function makeConfig(patterns: string[], extra: Partial<Config> = {}): Config {
  return {
    version: '1.0',
    vocareum: { org_id: '1', course_id: 'C1', architecture: 'container', excluded_assignments: [] },
    publish_options: { sync_settings: false, sync_rubrics: false, exclude_patterns: patterns },
    assignments: [assignment()],
    ...extra,
  } as unknown as Config;
}

function makeCtx(config: Config, client: unknown = {}): { ctx: PullContext; events: CollectingEventSink } {
  const events = new CollectingEventSink();
  const ctx: PullContext = {
    persistedConfig: config,
    effectiveConfig: config,
    configPath: `${workspaceRoot}/vocareum.yaml`,
    workspaceRoot,
    events,
    prompter: new NonInteractivePrompter(),
    client: client as never,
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
  warnings: string[];
  skipped: ContentDriftSkip[];
  debug: string[];
}

async function driftCheck(patterns: string[], client: unknown = {}): Promise<DriftRun> {
  const warnings: string[] = [];
  const skipped: ContentDriftSkip[] = [];
  const debug: string[] = [];
  const drift = await detectContentDrift(
    makeConfig(patterns),
    client as never,
    new Set<string>(),
    workspaceRoot,
    (m) => { warnings.push(m); },
    undefined,
    skipped,
    undefined,
    (m) => { debug.push(m); },
  );
  return { drift, warnings, skipped, debug };
}

function diffsOf(run: DriftRun): Array<{ filePath: string; status: string }> {
  return run.drift.flatMap((d) => d.partsDrift.flatMap((p) => p.fileDiffs));
}

function downloadOptions(call: number): { excludePatterns?: string[]; zip?: unknown } {
  return mockDownloadContent.mock.calls[call][7] as { excludePatterns?: string[]; zip?: unknown };
}

async function applyDrift(config: Config, run: DriftRun): Promise<ReturnType<typeof vi.fn>> {
  const { ctx } = makeCtx(config);
  const applyConfigUpdate = vi.fn().mockResolvedValue(undefined);
  const inspection: PullInspection = { orphans: [], stale: [], settingsDrift: [], contentDrift: run.drift };
  await applyPull({ applyConfigUpdate } as LockedSession, ctx, { batch: true, verbose: false, skipContent: false },
    inspection, resolver());
  return applyConfigUpdate;
}


const ORPHAN = { type: 'assignment' as const, id: 'A9', name: 'Orphan Nine', message: '' };

describe('pull never touches local dot paths', () => {
  it('H16: local .env, remote read without it: no delete planned; intact after apply and --batch', async () => {
    await put('asn1/data/a.txt', 'old');
    await put('asn1/data/.env', 'SECRET');
    await put('asn1/data/sub/.n', 'NESTED');
    mockDownloadContent.mockResolvedValue({ 'data/a.txt': Buffer.from('new') });
    const run = await driftCheck([]);
    expect(diffsOf(run)).toEqual([{ filePath: 'data/a.txt', status: 'modified' }]);
    expect(run.warnings).toEqual([]);
    await applyDrift(makeConfig([]), run);
    expect(await fs.readFile(path.join(workspaceRoot, 'asn1/data/a.txt'), 'utf8')).toBe('new');
    expect(await fs.readFile(path.join(workspaceRoot, 'asn1/data/.env'), 'utf8')).toBe('SECRET');
    expect(await fs.readFile(path.join(workspaceRoot, 'asn1/data/sub/.n'), 'utf8')).toBe('NESTED');
  });

  it('H16b: a remote map holding a dot key plans no add or change for it', async () => {
    await put('asn1/data/.env', 'LOCAL');
    mockDownloadContent.mockResolvedValue({ 'data/.env': Buffer.from('REMOTE'), 'data/.git/HEAD': Buffer.from('x') });
    const run = await driftCheck([]);
    expect(diffsOf(run)).toEqual([]);
    expect(run.warnings).toEqual([]);
  });

  it('H17a: import with an injected remote .env leaves a different local .env unchanged', async () => {
    await put('target/data/.env', 'LOCAL');
    mockGetAssignment.mockResolvedValue({ id: 'A9', name: 'Orphan Nine' });
    mockListParts.mockResolvedValue([{ id: 'P9', name: 'Part 1', seqnum: '1', deleted: '0' }]);
    mockGetPart.mockResolvedValue({ id: 'P9', name: 'Part 1', seqnum: '1', deleted: '0' });
    mockDownloadContent.mockResolvedValue({ 'data/.env': Buffer.from('REMOTE'), 'data/a.txt': Buffer.from('A') });
    const config = makeConfig([], { assignments: [] } as Partial<Config>);
    const { ctx } = makeCtx(config);
    const inspection: PullInspection = { orphans: [ORPHAN], stale: [], settingsDrift: [], contentDrift: [] };
    await applyPull({ applyConfigUpdate: vi.fn().mockResolvedValue(undefined) } as LockedSession, ctx,
      { batch: false, verbose: false, skipContent: false }, inspection,
      resolver({ resolveImportPath: vi.fn().mockResolvedValue('target') }));
    expect(await fs.readFile(path.join(workspaceRoot, 'target/data/.env'), 'utf8')).toBe('LOCAL');
    expect(await fs.readFile(path.join(workspaceRoot, 'target/data/a.txt'), 'utf8')).toBe('A');
  });

  async function scaffold(): Promise<void> {
    const config = makeConfig([]);
    const { ctx } = makeCtx(config);
    mockDownloadContent.mockResolvedValue({});
    const inspection: PullInspection = { orphans: [ORPHAN], stale: [], settingsDrift: [], contentDrift: [] };
    mockGetAssignment.mockResolvedValue({ id: 'A9', name: 'Orphan Nine' });
    mockListParts.mockResolvedValue([{ id: 'P9', name: 'Part 1', seqnum: '1', deleted: '0' }]);
    mockGetPart.mockResolvedValue({ id: 'P9', name: 'Part 1', seqnum: '1', deleted: '0' });
    await applyPull({ applyConfigUpdate: vi.fn().mockResolvedValue(undefined) } as LockedSession, ctx,
      { batch: false, verbose: false, skipContent: false }, inspection,
      resolver({ resolveImportPath: vi.fn().mockResolvedValue('target') }));
  }

  it('H20: a directory whose only entry is a .gitkeep with content is not truncated', async () => {
    await put('target/docs/.gitkeep', 'KEEP ME');
    await scaffold();
    expect(await fs.readFile(path.join(workspaceRoot, 'target/docs/.gitkeep'), 'utf8')).toBe('KEEP ME');
  });

  it('H20: a .gitkeep symlink to a dotfile is not written through', async () => {
    await put('target/.secret', 'TARGET');
    await fs.mkdir(path.join(workspaceRoot, 'target/docs'), { recursive: true });
    await fs.symlink('../.secret', path.join(workspaceRoot, 'target/docs/.gitkeep'));
    await scaffold();
    expect(await fs.readFile(path.join(workspaceRoot, 'target/.secret'), 'utf8')).toBe('TARGET');
    expect((await fs.lstat(path.join(workspaceRoot, 'target/docs/.gitkeep'))).isSymbolicLink()).toBe(true);
  });

  it('Review focus 4: a part under .course/a1 has its normal files written and compared', async () => {
    await put('.course/a1/data/a.txt', 'old');
    await put('.course/a1/data/gone.txt', 'local only');
    await put('.course/a1/data/.env', 'SECRET');
    const config = makeConfig([], {
      assignments: [{ ...assignment(), path: '.course/a1' }],
    } as Partial<Config>);
    mockDownloadContent.mockResolvedValue({ 'data/a.txt': Buffer.from('new') });
    const drift = await detectContentDrift(config, {} as never, new Set<string>(), workspaceRoot, () => undefined);
    const diffs = drift.flatMap((d) => d.partsDrift.flatMap((p) => p.fileDiffs));
    expect(diffs).toEqual(expect.arrayContaining([
      { filePath: 'data/a.txt', status: 'modified' },
      { filePath: 'data/gone.txt', status: 'deleted' },
    ]));
    expect(diffs).toHaveLength(2);
  });
});
