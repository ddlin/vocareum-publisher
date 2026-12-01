/**
 * Unit tests for pull-service.ts — applyPull resolver contract
 *
 * These tests exercise the per-item resolver dispatch inside applyPull using a
 * STUB resolver (no real prompts) and a stub LockedSession that records calls to
 * applyConfigUpdate. importAssignment's low-level I/O dependencies (assignments
 * API, parts API, content API, files, git, local-scan) are all mocked so the
 * test runs without touching the filesystem or network.
 *
 * Test cases:
 *   1. "import first, skip rest" — two orphans; stub resolver returns 'import'
 *      for index 0 and 'skip' for index 1. Asserts: (a) applyConfigUpdate is
 *      called once with a new assignment for the first orphan, (b)
 *      resolveImportPath was called with the computed suggested path, (c) the
 *      second orphan is counted as skipped (not imported).
 *
 *   2. "inspectPull is read-only" — drives inspectPull via a RecordingClient
 *      (reconcile + empty lists) and asserts that applyConfigUpdate is NOT called
 *      during inspection (no writes), and that the stub resolver methods are
 *      never invoked (no prompts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── hoisted mock functions (must be declared before vi.mock factories) ────────
const {
  mockReconcile,
  mockGetAssignment,
  mockListParts,
  mockGetPart,
  mockDownloadContent,
  mockListRubrics,
} = vi.hoisted(() => ({
  mockReconcile: vi.fn(),
  mockGetAssignment: vi.fn(),
  mockListParts: vi.fn(),
  mockGetPart: vi.fn(),
  mockDownloadContent: vi.fn(),
  mockListRubrics: vi.fn(),
}));

// ── mock local-scan (assertConfinedToWorkspace) ────────────────────────────────
vi.mock('../../src/core/local-scan', async () => {
  const actual = await vi.importActual<typeof import('../../src/core/local-scan')>('../../src/core/local-scan');
  return {
    assertConfinedToWorkspace: vi.fn().mockResolvedValue(undefined),
    INCOMPLETE_PULL_MARKER: 'incomplete-pull',
    // Pure pattern helpers: the real ones.
    publishExcludePatterns: actual.publishExcludePatterns,
    userExcludePatterns: actual.userExcludePatterns,
    pullZipFor: actual.pullZipFor,
    excludePatternDiagnostics: actual.excludePatternDiagnostics,
  };
});

// ── mock reconciler (used by inspectPull) ──────────────────────────────────────
vi.mock('../../src/core/reconciler', () => ({
  reconcile: mockReconcile,
}));

// ── mock assignments API ───────────────────────────────────────────────────────
vi.mock('../../src/api/assignments', () => ({
  getAssignment: mockGetAssignment,
}));

// ── mock parts API ─────────────────────────────────────────────────────────────
vi.mock('../../src/api/parts', () => ({
  listParts: mockListParts,
  getPart: mockGetPart,
}));

// ── mock content API ───────────────────────────────────────────────────────────
vi.mock('../../src/api/content', () => ({
  downloadContent: mockDownloadContent,
  // The part root listing behind each part's layout: a Container root, so
  // nothing here is unproven and no layout_unproven warning joins the events.
  listDirectoryBounded: vi.fn().mockResolvedValue({ rawPages: [['resource/', 'voc/', 'work/']], complete: true }),
}));

// ── mock rubrics API ───────────────────────────────────────────────────────────
vi.mock('../../src/api/rubrics', () => ({
  listRubrics: mockListRubrics,
}));

// ── mock files utilities ───────────────────────────────────────────────────────
vi.mock('../../src/utils/files', () => ({
  pathExists: vi.fn().mockResolvedValue(false),
  ensureDirectory: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  writeFileUnderBase: vi.fn().mockResolvedValue(undefined),
  calculateDirectoryHash: vi.fn().mockResolvedValue('hash-abc123'),
  hashFileMap: vi.fn().mockReturnValue('read-hash'),
  validatePath: vi.fn(),
  readDirectory: vi.fn().mockResolvedValue({}),
  compileExcludedPathMatcher: vi.fn(() => () => false),
}));

// ── mock path-security (used in content drift path; not exercised here but imported) ──
vi.mock('../../src/utils/path-security', () => ({
  isPathConfinedToBase: vi.fn().mockResolvedValue(true),
}));

// ── mock git utilities ─────────────────────────────────────────────────────────
vi.mock('../../src/utils/git', () => ({
  getCommitSha: vi.fn().mockResolvedValue('abc1234abc1234abc1234abc1234abc1234abc1234'),
  getGitUserName: vi.fn().mockResolvedValue('test-user'),
}));

// ── mock settings utilities ────────────────────────────────────────────────────
vi.mock('../../src/utils/settings', () => ({
  mapAssignmentSettings: vi.fn().mockReturnValue({}),
  mapPartSettings: vi.fn().mockReturnValue({}),
}));

// ── imports (after mocks) ──────────────────────────────────────────────────────
import { inspectPull, applyPull } from '../../src/core/services/pull-service';
import type {
  PullResolver,
  PullInspection,
  PullIssueOrphan,
  PullIssueStale,
  PullIssueSettingsDrift,
  PullIssueContentDrift,
  OrphanAction,
  StaleAction,
  SettingsDriftAction,
  ContentDriftAction,
} from '../../src/core/services/pull-service';
import { CollectingEventSink } from '../../src/core/services/event-sink';
import { NonInteractivePrompter } from '../../src/core/services/context';
import type { PullContext } from '../../src/core/services/context';
import type { PullRequest } from '../../src/core/services/types';
import type { LockedSession } from '../../src/core/session';
import type { OrphanedEntity } from '../../src/types/state';
import type { Config, ConfigUpdates, Rubric } from '../../src/types/config';
import type { VocareumRubricResponse } from '../../src/types/api';
import { mapPartSettings, mapAssignmentSettings } from '../../src/utils/settings';
import { ForbiddenError } from '../../src/api/client';

// ── Shared fixtures ────────────────────────────────────────────────────────────

const COURSE_ID = 'course-unit-test';
const ORG_ID = 'org-unit-test';
const WORKSPACE_ROOT = '/tmp/vocgit-unit-test';

const BASE_CONFIG: Config = {
  vocareum: {
    course_id: COURSE_ID,
    api_base_url: 'https://api.vocareum.com',
    org_id: ORG_ID,
  },
  assignments: [],
};

/** Build a minimal PullContext with the given config, stub client, and fresh EventSink */
function makeCtx(
  config: Config = BASE_CONFIG,
  client: { request: ReturnType<typeof vi.fn> } = { request: vi.fn() }
): { ctx: PullContext; events: CollectingEventSink } {
  const events = new CollectingEventSink();
  const ctx: PullContext = {
    persistedConfig: config,
    effectiveConfig: config,
    configPath: `${WORKSPACE_ROOT}/vocareum.yaml`,
    workspaceRoot: WORKSPACE_ROOT,
    events,
    prompter: new NonInteractivePrompter(),
    client: client as never,
  };
  return { ctx, events };
}

/** Build a stub LockedSession that records applyConfigUpdate calls */
function makeSession(): { session: LockedSession; applyConfigUpdate: ReturnType<typeof vi.fn> } {
  const applyConfigUpdate = vi.fn().mockResolvedValue(undefined);
  const session: LockedSession = { applyConfigUpdate };
  return { session, applyConfigUpdate };
}

/**
 * Build a minimal stub PullResolver. All methods default to safe no-ops;
 * override individual methods per test.
 */
function makeStubResolver(overrides: Partial<PullResolver> = {}): PullResolver & {
  resolveOrphanAction: ReturnType<typeof vi.fn>;
  resolveStaleAction: ReturnType<typeof vi.fn>;
  resolveSettingsDriftAction: ReturnType<typeof vi.fn>;
  resolveContentDriftAction: ReturnType<typeof vi.fn>;
  resolveImportPath: ReturnType<typeof vi.fn>;
} {
  return {
    resolveOrphanAction: vi.fn<[PullIssueOrphan], Promise<OrphanAction>>().mockResolvedValue('skip'),
    resolveStaleAction: vi.fn<[PullIssueStale], Promise<StaleAction>>().mockResolvedValue('skip'),
    resolveSettingsDriftAction: vi.fn<[PullIssueSettingsDrift], Promise<SettingsDriftAction>>().mockResolvedValue('skip'),
    resolveContentDriftAction: vi.fn<[PullIssueContentDrift], Promise<ContentDriftAction>>().mockResolvedValue('skip'),
    resolveImportPath: vi.fn<[PullIssueOrphan, string], Promise<string>>().mockImplementation(
      (_issue, suggested) => Promise.resolve(suggested)
    ),
    ...overrides,
  };
}

/** Two orphaned entities for use across tests */
const ORPHAN_1: OrphanedEntity = {
  type: 'assignment',
  id: 'asn-orphan-1',
  name: 'Orphan Alpha',
  message: 'exists in Vocareum but not in config',
};
const ORPHAN_2: OrphanedEntity = {
  type: 'assignment',
  id: 'asn-orphan-2',
  name: 'Orphan Beta',
  message: 'exists in Vocareum but not in config',
};

/** Pre-built PullInspection with two orphans, no stale/drift */
const INSPECTION_TWO_ORPHANS: PullInspection = {
  orphans: [ORPHAN_1, ORPHAN_2],
  stale: [],
  settingsDrift: [],
  contentDrift: [],
};

/** API response shapes expected by importAssignment */
function enqueueImportResponses(client: { request: ReturnType<typeof vi.fn> }): void {
  // getAssignment
  mockGetAssignment.mockResolvedValueOnce({
    assignments: [{ id: ORPHAN_1.id, name: ORPHAN_1.name, nosubmit: false }],
  });
  // listParts
  mockListParts.mockResolvedValueOnce([
    { id: 'part-alpha-1', name: 'Part 1', seqnum: '1', deleted: '0' },
  ]);
  // getPart
  mockGetPart.mockResolvedValueOnce({
    parts: [{ id: 'part-alpha-1', name: 'Part 1', seqnum: '1', deleted: '0', submission_filters: {} }],
  });
  // downloadContent — return empty file map (no actual files to write)
  mockDownloadContent.mockResolvedValueOnce({});
  // suppress unused parameter warning
  void client;
}

// ─────────────────────────────────────────────────────────────────────────────
describe('applyPull resolver contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default reconcile mock (used only in inspectPull tests)
    mockReconcile.mockResolvedValue({
      config: BASE_CONFIG,
      course: { type: 'skip' },
      assignments: [],
      summary: {
        coursesToUpdate: 0,
        assignmentsToCreate: 0,
        assignmentsToUpdate: 0,
        assignmentsWithDiscoveredIds: 0,
        assignmentsToSkip: 0,
        partsToCreate: 0,
        partsToUpdate: 0,
        estimatedApiCalls: 0,
      },
      orphanedInVocareum: [],
      staleInConfig: [],
    });
  });

  // ── Test 1: import first orphan, skip second ─────────────────────────────────
  describe('import first orphan, skip second', () => {
    it('calls applyConfigUpdate with the imported assignment', async () => {
      const { ctx } = makeCtx();
      const { session, applyConfigUpdate } = makeSession();
      const clientMock = { request: vi.fn() };
      (ctx as PullContext & { client: typeof clientMock }).client = clientMock as never;

      // Enqueue API responses for importAssignment (only first orphan is imported)
      enqueueImportResponses(clientMock);

      const resolver = makeStubResolver({
        resolveOrphanAction: vi.fn<[PullIssueOrphan], Promise<OrphanAction>>()
          .mockImplementation(async (issue) => {
            // import first orphan (index 0), skip all others
            return issue.index === 0 ? 'import' : 'skip';
          }),
        // resolveImportPath echoes the suggested path (default implementation above)
      });

      const req: PullRequest = { batch: false, verbose: false, skipContent: false };
      const result = await applyPull(session, ctx, req, INSPECTION_TWO_ORPHANS, resolver);

      // (a) Only the first orphan was imported, second was skipped
      expect(result.imported).toBe(1);
      expect(result.skipped).toBe(1);

      // (c) applyConfigUpdate was called exactly once (to persist the new assignment)
      expect(applyConfigUpdate).toHaveBeenCalledTimes(1);

      // The update must include a new assignment for ORPHAN_1's directory
      const updateCall = applyConfigUpdate.mock.calls[0][0] as {
        assignments?: Array<{ assignment_id?: string }>;
      };
      expect(updateCall.assignments).toBeDefined();
      expect(updateCall.assignments!.length).toBeGreaterThanOrEqual(1);
      const importedAsn = updateCall.assignments!.find(
        (a) => a.assignment_id === ORPHAN_1.id
      );
      expect(importedAsn).toBeDefined();
    });

    it('calls resolveImportPath with the computed suggested path', async () => {
      const { ctx } = makeCtx();
      const { session } = makeSession();
      const clientMock = { request: vi.fn() };
      (ctx as PullContext & { client: typeof clientMock }).client = clientMock as never;

      enqueueImportResponses(clientMock);

      const resolveImportPath = vi.fn<[PullIssueOrphan, string], Promise<string>>()
        .mockImplementation((_issue, suggested) => Promise.resolve(suggested));

      const resolver = makeStubResolver({
        resolveOrphanAction: vi.fn<[PullIssueOrphan], Promise<OrphanAction>>()
          .mockImplementation(async (issue) => (issue.index === 0 ? 'import' : 'skip')),
        resolveImportPath,
      });

      const req: PullRequest = { batch: false, verbose: false, skipContent: false };
      await applyPull(session, ctx, req, INSPECTION_TWO_ORPHANS, resolver);

      // (b) resolveImportPath was called once (for the first orphan)
      expect(resolveImportPath).toHaveBeenCalledTimes(1);

      // The suggested path must be a slugified form of the orphan's name
      const [_issuePassed, suggestedPath] = resolveImportPath.mock.calls[0] as [PullIssueOrphan, string];
      // slugify('Orphan Alpha') === 'orphan-alpha'
      expect(suggestedPath).toBe('orphan-alpha');
    });

    it('does NOT call resolveImportPath for the skipped (second) orphan', async () => {
      const { ctx } = makeCtx();
      const { session } = makeSession();
      const clientMock = { request: vi.fn() };
      (ctx as PullContext & { client: typeof clientMock }).client = clientMock as never;

      enqueueImportResponses(clientMock);

      const resolveImportPath = vi.fn<[PullIssueOrphan, string], Promise<string>>()
        .mockImplementation((_issue, suggested) => Promise.resolve(suggested));

      const resolver = makeStubResolver({
        resolveOrphanAction: vi.fn<[PullIssueOrphan], Promise<OrphanAction>>()
          .mockImplementation(async (issue) => (issue.index === 0 ? 'import' : 'skip')),
        resolveImportPath,
      });

      const req: PullRequest = { batch: false, verbose: false, skipContent: false };
      await applyPull(session, ctx, req, INSPECTION_TWO_ORPHANS, resolver);

      // resolveImportPath called exactly once — only for index 0
      expect(resolveImportPath).toHaveBeenCalledTimes(1);
      const issuePassed = resolveImportPath.mock.calls[0][0] as PullIssueOrphan;
      expect(issuePassed.index).toBe(0);
      expect(issuePassed.orphan.id).toBe(ORPHAN_1.id);
    });
  });

  // ── Test 2: all-skip resolver ─────────────────────────────────────────────────
  describe('all-skip resolver', () => {
    it('does not call applyConfigUpdate when every orphan is skipped', async () => {
      const { ctx } = makeCtx();
      const { session, applyConfigUpdate } = makeSession();

      const resolver = makeStubResolver();   // defaults to 'skip' for everything

      const req: PullRequest = { batch: false, verbose: false, skipContent: false };
      const result = await applyPull(session, ctx, req, INSPECTION_TWO_ORPHANS, resolver);

      expect(result.imported).toBe(0);
      expect(result.skipped).toBe(2);
      expect(applyConfigUpdate).not.toHaveBeenCalled();
    });

    it('never calls resolveImportPath when action is skip', async () => {
      const { ctx } = makeCtx();
      const { session } = makeSession();

      const resolver = makeStubResolver();
      const req: PullRequest = { batch: false, verbose: false, skipContent: false };
      await applyPull(session, ctx, req, INSPECTION_TWO_ORPHANS, resolver);

      expect(resolver.resolveImportPath).not.toHaveBeenCalled();
    });
  });

  // ── Test 3: batch mode skips resolveImportPath ────────────────────────────────
  describe('batch mode (req.batch = true)', () => {
    it('uses the suggested path directly without calling resolveImportPath', async () => {
      const { ctx } = makeCtx();
      const { session, applyConfigUpdate } = makeSession();
      const clientMock = { request: vi.fn() };
      (ctx as PullContext & { client: typeof clientMock }).client = clientMock as never;

      // Enqueue import responses for BOTH orphans (batch imports all)
      enqueueImportResponses(clientMock);
      // Enqueue a second set for orphan 2
      mockGetAssignment.mockResolvedValueOnce({
        assignments: [{ id: ORPHAN_2.id, name: ORPHAN_2.name, nosubmit: false }],
      });
      mockListParts.mockResolvedValueOnce([
        { id: 'part-beta-1', name: 'Part 1', seqnum: '1', deleted: '0' },
      ]);
      mockGetPart.mockResolvedValueOnce({
        parts: [{ id: 'part-beta-1', name: 'Part 1', seqnum: '1', deleted: '0', submission_filters: {} }],
      });
      mockDownloadContent.mockResolvedValueOnce({});

      const resolver = makeStubResolver({
        // batch=true means applyPull doesn't call resolveImportPath;
        // resolver still needs to return 'import' for both
        resolveOrphanAction: vi.fn<[PullIssueOrphan], Promise<OrphanAction>>()
          .mockResolvedValue('import'),
      });

      const req: PullRequest = { batch: true, verbose: false, skipContent: false };
      const result = await applyPull(session, ctx, req, INSPECTION_TWO_ORPHANS, resolver);

      expect(result.imported).toBe(2);
      // resolveImportPath must NOT be called in batch mode
      expect(resolver.resolveImportPath).not.toHaveBeenCalled();
      // Config must have been written
      expect(applyConfigUpdate).toHaveBeenCalledTimes(1);
    });
  });

  // ── Test 4: empty inspection ──────────────────────────────────────────────────
  describe('empty inspection', () => {
    it('does not call applyConfigUpdate or any resolver method', async () => {
      const { ctx } = makeCtx();
      const { session, applyConfigUpdate } = makeSession();
      const resolver = makeStubResolver();

      const emptyInspection: PullInspection = {
        orphans: [],
        stale: [],
        settingsDrift: [],
        contentDrift: [],
      };

      const req: PullRequest = { batch: false, verbose: false, skipContent: false };
      const result = await applyPull(session, ctx, req, emptyInspection, resolver);

      expect(result.imported).toBe(0);
      expect(result.skipped).toBe(0);
      expect(applyConfigUpdate).not.toHaveBeenCalled();
      expect(resolver.resolveOrphanAction).not.toHaveBeenCalled();
      expect(resolver.resolveImportPath).not.toHaveBeenCalled();
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('inspectPull is read-only (no writes, no prompts)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not call applyConfigUpdate during inspectPull', async () => {
    const { session, applyConfigUpdate } = makeSession();
    const { ctx } = makeCtx();

    // reconcile returns empty — no orphans, no stale
    mockReconcile.mockResolvedValue({
      config: BASE_CONFIG,
      course: { type: 'skip' },
      assignments: [],
      summary: {
        coursesToUpdate: 0,
        assignmentsToCreate: 0,
        assignmentsToUpdate: 0,
        assignmentsWithDiscoveredIds: 0,
        assignmentsToSkip: 0,
        partsToCreate: 0,
        partsToUpdate: 0,
        estimatedApiCalls: 0,
      },
      orphanedInVocareum: [],
      staleInConfig: [],
    });

    const req: PullRequest = { batch: false, verbose: false, skipContent: false, content: false };
    const inspection = await inspectPull(ctx, req);

    // inspect returns a PullInspection shape
    expect(inspection).toHaveProperty('orphans');
    expect(inspection).toHaveProperty('stale');
    expect(inspection).toHaveProperty('settingsDrift');
    expect(inspection).toHaveProperty('contentDrift');

    // inspectPull does NO writes — applyConfigUpdate must never be called
    expect(applyConfigUpdate).not.toHaveBeenCalled();

    // suppress unused warning
    void session;
  });

  it('does not invoke any resolver method during inspectPull', async () => {
    const { ctx } = makeCtx();
    const resolver = makeStubResolver();

    mockReconcile.mockResolvedValue({
      config: BASE_CONFIG,
      course: { type: 'skip' },
      assignments: [],
      summary: {
        coursesToUpdate: 0,
        assignmentsToCreate: 0,
        assignmentsToUpdate: 0,
        assignmentsWithDiscoveredIds: 0,
        assignmentsToSkip: 0,
        partsToCreate: 0,
        partsToUpdate: 0,
        estimatedApiCalls: 0,
      },
      orphanedInVocareum: [ORPHAN_1, ORPHAN_2],  // orphans present but inspect never calls resolver
      staleInConfig: [],
    });

    const req: PullRequest = { batch: false, verbose: false, skipContent: false, content: false };
    await inspectPull(ctx, req);

    // inspectPull only detects issues — it must NOT call any resolver method
    expect(resolver.resolveOrphanAction).not.toHaveBeenCalled();
    expect(resolver.resolveStaleAction).not.toHaveBeenCalled();
    expect(resolver.resolveSettingsDriftAction).not.toHaveBeenCalled();
    expect(resolver.resolveContentDriftAction).not.toHaveBeenCalled();
    expect(resolver.resolveImportPath).not.toHaveBeenCalled();
  });

  it('returns the orphans detected by reconcile without acting on them', async () => {
    const { ctx } = makeCtx();

    mockReconcile.mockResolvedValue({
      config: BASE_CONFIG,
      course: { type: 'skip' },
      assignments: [],
      summary: {
        coursesToUpdate: 0,
        assignmentsToCreate: 0,
        assignmentsToUpdate: 0,
        assignmentsWithDiscoveredIds: 0,
        assignmentsToSkip: 0,
        partsToCreate: 0,
        partsToUpdate: 0,
        estimatedApiCalls: 0,
      },
      orphanedInVocareum: [ORPHAN_1, ORPHAN_2],
      staleInConfig: [],
    });

    const req: PullRequest = { batch: false, verbose: false, skipContent: false, content: false };
    const inspection = await inspectPull(ctx, req);

    expect(inspection.orphans).toHaveLength(2);
    expect(inspection.orphans[0].id).toBe(ORPHAN_1.id);
    expect(inspection.orphans[1].id).toBe(ORPHAN_2.id);
    // No stale or drift detected
    expect(inspection.stale).toHaveLength(0);
    expect(inspection.settingsDrift).toHaveLength(0);
    expect(inspection.contentDrift).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ── detectSettingsDrift — rubrics ──────────────────────────────────────────────

const RUBRIC_ASSIGNMENT_ID = 'asn-rubric-1';
const RUBRIC_PART_ID = 'part-rubric-1';

/** Default reconcile result: no orphans, no stale assignments. */
function emptyReconcileResult(config: Config): {
  config: Config;
  course: { type: 'skip' };
  assignments: [];
  summary: {
    coursesToUpdate: number;
    assignmentsToCreate: number;
    assignmentsToUpdate: number;
    assignmentsWithDiscoveredIds: number;
    assignmentsToSkip: number;
    partsToCreate: number;
    partsToUpdate: number;
    estimatedApiCalls: number;
  };
  orphanedInVocareum: [];
  staleInConfig: [];
} {
  return {
    config,
    course: { type: 'skip' },
    assignments: [],
    summary: {
      coursesToUpdate: 0,
      assignmentsToCreate: 0,
      assignmentsToUpdate: 0,
      assignmentsWithDiscoveredIds: 0,
      assignmentsToSkip: 0,
      partsToCreate: 0,
      partsToUpdate: 0,
      estimatedApiCalls: 0,
    },
    orphanedInVocareum: [],
    staleInConfig: [],
  };
}

interface RubricCtxOptions {
  /** Rubrics already in the config part. Default: none. */
  localRubrics?: Rubric[];
  /** Extra remote part settings, to test settings + rubric drift together. */
  remoteSessionLength?: string;
  /** Overrides merged into config.publish_options. Default: {}. */
  publishOptions?: { sync_settings?: boolean; sync_rubrics?: boolean };
}

/**
 * Local rubric baked into the config part when a test omits `opts` entirely
 * (as opposed to passing `{ localRubrics: undefined }`, which explicitly means
 * "no rubrics in config" — the `in` check below distinguishes the two).
 */
const DEFAULT_LOCAL_RUBRICS: Rubric[] = [
  { name: 'A', seqnum: '1', maxscore: '10', auto: true, exclude: false },
];

/** Build a one-assignment, one-part config wired up for rubric-drift tests. */
function buildRubricConfig(opts: RubricCtxOptions): Config {
  const localRubrics = 'localRubrics' in opts ? opts.localRubrics : DEFAULT_LOCAL_RUBRICS;
  return {
    ...BASE_CONFIG,
    publish_options: opts.publishOptions,
    assignments: [
      {
        assignment_id: RUBRIC_ASSIGNMENT_ID,
        name: 'Rubric Assignment',
        path: 'rubric-assignment',
        create_from_template: false,
        settings: {},
        parts: [
          {
            part_id: RUBRIC_PART_ID,
            path: '.',
            name: 'A',
            settings: {},
            rubrics: localRubrics,
          },
        ],
      },
    ],
  } as Config;
}

/** Wire up mocks so the single assignment/part above is visited by detectSettingsDrift. */
function primeAssignmentAndPartMocks(config: Config, opts: RubricCtxOptions): void {
  mockReconcile.mockResolvedValue(emptyReconcileResult(config));
  mockGetAssignment.mockResolvedValueOnce({ id: RUBRIC_ASSIGNMENT_ID });
  mockListParts.mockResolvedValueOnce([{ id: RUBRIC_PART_ID, name: 'A', seqnum: '1', deleted: '0' }]);
  mockGetPart.mockResolvedValueOnce({ id: RUBRIC_PART_ID, name: 'A' });

  if (opts.remoteSessionLength !== undefined) {
    vi.mocked(mapPartSettings).mockReturnValueOnce({ session_length: opts.remoteSessionLength });
  }
}

/**
 * Build a PullContext with one assignment/part whose rubric fetch resolves to
 * `remoteRubrics` (raw API rows, as `listRubrics` would return them).
 */
function ctxWithRubrics(
  remoteRubrics: VocareumRubricResponse[],
  opts: RubricCtxOptions = {}
): PullContext {
  const config = buildRubricConfig(opts);
  primeAssignmentAndPartMocks(config, opts);
  mockListRubrics.mockResolvedValueOnce(remoteRubrics);
  return makeCtx(config).ctx;
}

/** Build a PullContext whose rubric fetch is rejected with a ForbiddenError. */
function ctxWithForbiddenRubrics(opts: RubricCtxOptions = {}): PullContext {
  const config = buildRubricConfig(opts);
  primeAssignmentAndPartMocks(config, opts);
  mockListRubrics.mockRejectedValueOnce(new ForbiddenError('Access Forbidden', 'part'));
  return makeCtx(config).ctx;
}

describe('detectSettingsDrift — rubrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports drift when a remote rubric maxscore differs from config', async () => {
    // config part has maxscore '10'; remote returns '12'
    const inspection = await inspectPull(ctxWithRubrics([
      { id: '1', name: 'A', seqnum: '1', maxscore: '12', auto: true, exclude: false },
    ]), { });

    const partDrift = inspection.settingsDrift[0].partsDrift[0];
    expect(partDrift.rubricsDrift?.changes.changed).toEqual(['A']);
    expect(partDrift.rubricsDrift?.remote[0].maxscore).toBe('12');
  });

  it('reports drift when the part has rubrics remotely and none in config', async () => {
    const inspection = await inspectPull(ctxWithRubrics([
      { id: '1', name: 'A', seqnum: '1', maxscore: '10' },
    ], { localRubrics: undefined }), { });

    const partDrift = inspection.settingsDrift[0].partsDrift[0];
    expect(partDrift.rubricsDrift?.changes.added).toEqual(['A']);
  });

  it('reports no drift when config and remote rubrics match', async () => {
    const inspection = await inspectPull(ctxWithRubrics([
      { id: '1', name: 'A', seqnum: '1', maxscore: '10', auto: true, exclude: false },
    ], { localRubrics: [{ name: 'A', seqnum: '1', maxscore: '10', auto: true, exclude: false }] }), { });

    expect(inspection.settingsDrift).toEqual([]);
  });

  it('still reports settings drift when the rubric fetch is forbidden', async () => {
    // token lacks the rubrics scope: settings drift must survive intact
    const inspection = await inspectPull(ctxWithForbiddenRubrics({ remoteSessionLength: '120' }), { });

    expect(inspection.settingsDrift[0].partsDrift[0].diffs.map(d => d.key)).toContain('session_length');
    expect(inspection.settingsDrift[0].partsDrift[0].rubricsDrift).toBeUndefined();
  });
});

describe('rubric fetching is gated by sync_settings as well', () => {
  beforeEach(() => {
    // Clear call history left by the previous describe block's tests so this
    // block's `not.toHaveBeenCalled()` assertion isn't tripped by a call
    // recorded before this test ever ran.
    vi.clearAllMocks();
  });

  afterEach(() => {
    // ctxWithRubrics queues mockReconcile/mockGetAssignment/mockListParts/
    // mockGetPart/mockListRubrics via primeAssignmentAndPartMocks. Because
    // sync_settings: false makes detectSettingsDrift bail out before the
    // assignment/part loop, those queued values are never consumed here — a
    // plain vi.clearAllMocks() (as used by sibling describes) clears call
    // history but leaves queued `...Once` implementations queued, which would
    // otherwise leak into the next describe block's mocks. Reset just these
    // (not vi.resetAllMocks(), which would also wipe unrelated module-level
    // mock defaults set up elsewhere in this file).
    mockReconcile.mockReset();
    mockGetAssignment.mockReset();
    mockListParts.mockReset();
    mockGetPart.mockReset();
    mockListRubrics.mockReset();
  });

  it('fetches no rubrics when sync_settings is false, even with sync_rubrics true', async () => {
    // detectSettingsDrift continues past the assignment before reaching the part
    // loop (src/core/services/pull-service.ts:696), so the fetcher is never called.
    const inspection = await inspectPull(
      ctxWithRubrics([{ id: '1', name: 'A', seqnum: '1', maxscore: '10' }], {
        publishOptions: { sync_settings: false, sync_rubrics: true },
      }),
      {}
    );

    expect(inspection.settingsDrift).toEqual([]);
    expect(mockListRubrics).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ── applyPull — rubrics ─────────────────────────────────────────────────────

interface ApplyPullRubricOptions {
  /** Rubrics already in the config part. Omitted means none in config (forces "added" drift). */
  local?: Rubric[];
  /** Raw rubric rows as `listRubrics` would return them. `id` defaults to a placeholder when omitted. */
  remote: Array<Omit<VocareumRubricResponse, 'id'> & { id?: string }>;
  /** Extra remote part settings, to test settings + rubric drift together. */
  remoteSettings?: { session_length?: string };
  /** Resolver's answer to the settings-drift prompt. */
  action: SettingsDriftAction;
}

/**
 * Drive inspectPull + applyPull over the single-assignment/single-part config
 * from `buildRubricConfig`, with rubric drift and a fixed resolver `action`.
 * Returns the `ConfigUpdates` captured from the mocked
 * `LockedSession.applyConfigUpdate` (undefined if it was never called, e.g.
 * when the user keeps local).
 */
async function applyPullWithRubricDrift(
  opts: ApplyPullRubricOptions
): Promise<{ configUpdates: ConfigUpdates | undefined; events: CollectingEventSink }> {
  const remoteRubrics: VocareumRubricResponse[] = opts.remote.map((r, i) => ({
    id: r.id ?? `rubric-${i}`,
    ...r,
  }));

  // Always forward the `localRubrics` key (even when `opts.local` is undefined)
  // so buildRubricConfig treats "no local given" as "no rubrics in config",
  // not as its own DEFAULT_LOCAL_RUBRICS fallback.
  const ctx = ctxWithRubrics(remoteRubrics, {
    localRubrics: opts.local,
    remoteSessionLength: opts.remoteSettings?.session_length,
  });

  const req: PullRequest = { batch: false, verbose: false, skipContent: false, content: false };
  const inspection = await inspectPull(ctx, req);

  const { session, applyConfigUpdate } = makeSession();
  const resolver = makeStubResolver({
    resolveSettingsDriftAction: vi.fn<[PullIssueSettingsDrift], Promise<SettingsDriftAction>>()
      .mockResolvedValue(opts.action),
  });

  await applyPull(session, ctx, req, inspection, resolver);

  return {
    configUpdates: applyConfigUpdate.mock.calls[0]?.[0] as ConfigUpdates | undefined,
    events: ctx.events as CollectingEventSink,
  };
}

/** Messages emitted by a CollectingEventSink, in order. */
function messagesOf(events: CollectingEventSink): string[] {
  const messages: string[] = [];
  events.flushTo({ emit: (e) => { if (e.message) { messages.push(e.message); } } });
  return messages;
}

describe('applyPull — rubrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('writes pulled rubrics to the part in config', async () => {
    const { configUpdates } = await applyPullWithRubricDrift({
      remote: [{ name: 'A', seqnum: '1', maxscore: '10', auto: true, exclude: false }],
      action: 'pull',
    });

    const part = configUpdates!.assignments![0].parts![0];
    expect(part.rubrics).toEqual([{ name: 'A', seqnum: '1', maxscore: '10', auto: true, exclude: false }]);
  });

  it('removes the rubrics key when the remote part has none left', async () => {
    const { configUpdates } = await applyPullWithRubricDrift({
      local: [{ name: 'A', seqnum: '1', maxscore: '10' }],
      remote: [],
      action: 'pull',
    });

    expect(configUpdates!.assignments![0].parts![0]).not.toHaveProperty('rubrics');
  });

  it('leaves config untouched when the user keeps local', async () => {
    const { configUpdates } = await applyPullWithRubricDrift({
      local: [{ name: 'A', seqnum: '1', maxscore: '10' }],
      remote: [{ name: 'A', seqnum: '1', maxscore: '99' }],
      action: 'keep',
    });

    expect(configUpdates).toBeUndefined();
  });

  it('applies settings and rubrics together without one clobbering the other', async () => {
    const { configUpdates } = await applyPullWithRubricDrift({
      remote: [{ name: 'A', seqnum: '1', maxscore: '10' }],
      remoteSettings: { session_length: '120' },
      action: 'pull',
    });

    const part = configUpdates!.assignments![0].parts![0];
    expect(part.rubrics).toHaveLength(1);
    expect(part.settings!.session_length).toBe('120');
  });

  it('preserves existing rubrics when only settings drift (no rubric drift) is pulled', async () => {
    // Local and remote rubrics match exactly, so there is no rubricsDrift for
    // this part — updates.partRubrics has no entry for it. Only the settings
    // diff (remoteSessionLength) should be written; the part's existing
    // rubrics must survive untouched (via the `{ ...nextPart, settings }`
    // spread), not be dropped because a settings-only update was applied.
    const { configUpdates } = await applyPullWithRubricDrift({
      local: DEFAULT_LOCAL_RUBRICS,
      remote: [{ name: 'A', seqnum: '1', maxscore: '10', auto: true, exclude: false }],
      remoteSettings: { session_length: '120' },
      action: 'pull',
    });

    const part = configUpdates!.assignments![0].parts![0];
    expect(part.rubrics).toEqual(DEFAULT_LOCAL_RUBRICS);
    expect(part.settings!.session_length).toBe('120');
  });

  it('qualifies the keep message when the drift was rubric-only (FIX E / FIX 5)', async () => {
    // The keep-result message must warn that push WILL act on the kept local
    // rubric config: push now creates/updates rubric criteria to match, which
    // can change the part's derived points — but it must not overpromise: push
    // never deletes a remote-only criterion or reorders, so a kept local
    // deletion or reordering will not be honoured.
    const { events } = await applyPullWithRubricDrift({
      local: [{ name: 'A', seqnum: '1', maxscore: '10' }],
      remote: [{ name: 'A', seqnum: '1', maxscore: '99' }],
      action: 'keep',
    });

    const messages = messagesOf(events);
    expect(messages.some((m) =>
      m.includes('Keeping local settings') &&
      m.includes('creates/updates apply') &&
      m.includes('never deletes a remote-only criterion or reorders')
    )).toBe(true);
  });

  it('does not append the rubric qualifier when the drift is settings-only (FIX E)', async () => {
    const { events } = await applyPullWithRubricDrift({
      local: DEFAULT_LOCAL_RUBRICS,
      remote: [{ name: 'A', seqnum: '1', maxscore: '10', auto: true, exclude: false }],
      remoteSettings: { session_length: '120' },
      action: 'keep',
    });

    const messages = messagesOf(events);
    const keepMessage = messages.find((m) => m.includes('Keeping local settings'));
    expect(keepMessage).toBeDefined();
    expect(keepMessage).not.toContain('creates/updates apply');
    expect(keepMessage).toBe('  Keeping local settings (will push to Vocareum on next publish)');
  });
});

/**
 * Import ORPHAN_1 (one assignment, one part — via enqueueImportResponses)
 * through applyPull, with the rubric fetch for that part resolving to
 * `remoteRubrics`. Returns the config update handed to
 * `session.applyConfigUpdate`.
 */
async function importOrphanWithRubrics(
  remoteRubrics: VocareumRubricResponse[]
): Promise<{ configUpdates: ConfigUpdates }> {
  const { ctx } = makeCtx();
  const { session, applyConfigUpdate } = makeSession();
  const clientMock = { request: vi.fn() };
  (ctx as PullContext & { client: typeof clientMock }).client = clientMock as never;

  enqueueImportResponses(clientMock);
  mockListRubrics.mockResolvedValueOnce(remoteRubrics);

  const resolver = makeStubResolver({
    resolveOrphanAction: vi.fn<[PullIssueOrphan], Promise<OrphanAction>>().mockResolvedValue('import'),
  });

  const inspection: PullInspection = { orphans: [ORPHAN_1], stale: [], settingsDrift: [], contentDrift: [] };
  const req: PullRequest = { batch: false, verbose: false, skipContent: false };
  await applyPull(session, ctx, req, inspection, resolver);

  return { configUpdates: applyConfigUpdate.mock.calls[0][0] as ConfigUpdates };
}

/** Same as `importOrphanWithRubrics`, but the rubric fetch is forbidden. */
async function importOrphanWithForbiddenRubrics(): Promise<{ configUpdates: ConfigUpdates }> {
  const { ctx } = makeCtx();
  const { session, applyConfigUpdate } = makeSession();
  const clientMock = { request: vi.fn() };
  (ctx as PullContext & { client: typeof clientMock }).client = clientMock as never;

  enqueueImportResponses(clientMock);
  mockListRubrics.mockRejectedValueOnce(new ForbiddenError('Access Forbidden', 'part'));

  const resolver = makeStubResolver({
    resolveOrphanAction: vi.fn<[PullIssueOrphan], Promise<OrphanAction>>().mockResolvedValue('import'),
  });

  const inspection: PullInspection = { orphans: [ORPHAN_1], stale: [], settingsDrift: [], contentDrift: [] };
  const req: PullRequest = { batch: false, verbose: false, skipContent: false };
  await applyPull(session, ctx, req, inspection, resolver);

  return { configUpdates: applyConfigUpdate.mock.calls[0][0] as ConfigUpdates };
}

describe('importAssignment — rubrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('records each part\'s rubrics on import', async () => {
    const { configUpdates } = await importOrphanWithRubrics([
      { id: '1', name: 'Prompts were run', seqnum: '1', maxscore: '10', auto: true, exclude: false },
      { id: '2', name: 'Models compared', seqnum: '2', maxscore: '5', auto: true, exclude: false },
    ]);

    expect(configUpdates.assignments![0].parts![0].rubrics).toEqual([
      { name: 'Prompts were run', seqnum: '1', maxscore: '10', auto: true, exclude: false },
      { name: 'Models compared', seqnum: '2', maxscore: '5', auto: true, exclude: false },
    ]);
  });

  it('omits the rubrics key for a part with none', async () => {
    const { configUpdates } = await importOrphanWithRubrics([]);

    expect(configUpdates.assignments![0].parts![0]).not.toHaveProperty('rubrics');
  });

  it('imports successfully when rubrics are forbidden', async () => {
    const { configUpdates } = await importOrphanWithForbiddenRubrics();

    expect(configUpdates.assignments![0].parts![0].part_id).toBeDefined();
    expect(configUpdates.assignments![0].parts![0]).not.toHaveProperty('rubrics');
  });
});

// ── Derived point fields: the reclassification round-trip ────────────────────
// max_points / total_points moved from _unknown_settings to _observed_settings.
// The transition every existing user hits is the migration row: a config written
// by the OLD code, pulled by the NEW code. AGENTS.md "Feature Development
// Discipline" item 1 requires each row of the matrix to have a test.
describe('derived point fields — round-trip matrix', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => {
    for (const m of [mockReconcile, mockGetAssignment, mockListParts, mockGetPart, mockListRubrics]) {
      m.mockReset();
    }
    // Drain any unconsumed mockReturnValueOnce, then restore the module mock's
    // factory default ({}). A bare mockReset() would leave these returning undefined
    // for every later test in the file.
    for (const m of [vi.mocked(mapAssignmentSettings), vi.mocked(mapPartSettings)]) {
      m.mockReset();
      m.mockReturnValue({} as never);
    }
  });

  /** Config in the shape the OLD code wrote: derived fields under _unknown_settings. */
  const legacyConfig = (): Config => ({
    ...BASE_CONFIG,
    assignments: [{
      assignment_id: RUBRIC_ASSIGNMENT_ID,
      name: 'Rubric Assignment',
      path: 'rubric-assignment',
      create_from_template: false,
      settings: { _unknown_settings: { total_points: '25' } },
      parts: [{
        part_id: RUBRIC_PART_ID,
        path: '.',
        name: 'A',
        settings: { _unknown_settings: { max_points: '25' } },
      }],
    }],
  } as Config);

  /** Config in the shape the NEW code writes. */
  const currentConfig = (): Config => ({
    ...BASE_CONFIG,
    assignments: [{
      assignment_id: RUBRIC_ASSIGNMENT_ID,
      name: 'Rubric Assignment',
      path: 'rubric-assignment',
      create_from_template: false,
      settings: { _observed_settings: { total_points: '25' } },
      parts: [{
        part_id: RUBRIC_PART_ID,
        path: '.',
        name: 'A',
        settings: { _observed_settings: { max_points: '25' } },
      }],
    }],
  } as Config);

  const primeRemote = (
    config: Config,
    remotePartSettings: Record<string, unknown>,
    remoteAssignmentSettings: Record<string, unknown> = { _observed_settings: { total_points: '25' } },
  ): void => {
    mockReconcile.mockResolvedValue(emptyReconcileResult(config));
    mockGetAssignment.mockResolvedValueOnce({ id: RUBRIC_ASSIGNMENT_ID });
    mockListParts.mockResolvedValueOnce([{ id: RUBRIC_PART_ID, name: 'A', seqnum: '1', deleted: '0' }]);
    mockGetPart.mockResolvedValueOnce({ id: RUBRIC_PART_ID, name: 'A' });
    mockListRubrics.mockResolvedValueOnce([]);
    // BOTH mappers must be primed: leaving mapAssignmentSettings at its default makes the
    // remote assignment look empty, which reads as observed-drift at assignment level and
    // masks whatever the part-level assertion was trying to show.
    vi.mocked(mapAssignmentSettings).mockReturnValueOnce(remoteAssignmentSettings as never);
    vi.mocked(mapPartSettings).mockReturnValueOnce(remotePartSettings as never);
  };

  it('MIGRATION: a legacy config reports drift, so the next pull rewrites it', async () => {
    const config = legacyConfig();
    primeRemote(config, { _observed_settings: { max_points: '25' } });
    // local assignment has total_points under _unknown_settings; remote reports it observed

    const inspection = await inspectPull(makeCtx(config).ctx, {} as PullRequest);

    const partDrift = inspection.settingsDrift[0]?.partsDrift[0];
    // Local has it under unknown, remote under observed — both buckets differ, which is
    // what drives the rewrite. Without either flag the stale shape would persist forever.
    expect(partDrift?.unknownsChanged).toBe(true);
    expect(partDrift?.observedChanged).toBe(true);
    expect(partDrift?.remoteSettings._observed_settings).toEqual({ max_points: '25' });
    expect(partDrift?.remoteSettings._unknown_settings).toBeUndefined();
  });

  it('UNCHANGED: a current-shape config with matching remote reports no drift', async () => {
    const config = currentConfig();
    primeRemote(config, { _observed_settings: { max_points: '25' } });

    const inspection = await inspectPull(makeCtx(config).ctx, {} as PullRequest);

    expect(inspection.settingsDrift).toEqual([]);
  });

  it('CHANGED: a different remote point total reports drift', async () => {
    const config = currentConfig();
    primeRemote(config, { _observed_settings: { max_points: '40' } });

    const inspection = await inspectPull(makeCtx(config).ctx, {} as PullRequest);

    expect(inspection.settingsDrift[0]?.partsDrift[0]?.observedChanged).toBe(true);
  });

  it('REMOVED: the field disappearing from the remote reports drift', async () => {
    const config = currentConfig();
    primeRemote(config, {});

    const inspection = await inspectPull(makeCtx(config).ctx, {} as PullRequest);

    expect(inspection.settingsDrift[0]?.partsDrift[0]?.observedChanged).toBe(true);
    expect(inspection.settingsDrift[0]?.partsDrift[0]?.remoteSettings._observed_settings).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Field report (1.3.7, NA course 196169): a pull that dropped 1,386 files still
// printed "✓ Imported". A lossy import must keep what arrived but say INCOMPLETE.
describe('applyPull — import that could not download every file', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function importWithFailures(failures: Array<{ path: string; reason: string }>) {
    const { ctx, events } = makeCtx();
    const { session, applyConfigUpdate } = makeSession();
    mockGetAssignment.mockResolvedValueOnce({
      assignments: [{ id: ORPHAN_1.id, name: ORPHAN_1.name, nosubmit: false }],
    });
    mockListParts.mockResolvedValueOnce([{ id: 'part-alpha-1', name: 'Part 1', seqnum: '1', deleted: '0' }]);
    mockGetPart.mockResolvedValueOnce({
      parts: [{ id: 'part-alpha-1', name: 'Part 1', seqnum: '1', deleted: '0', submission_filters: {} }],
    });
    mockDownloadContent.mockImplementationOnce(
      async (...args: unknown[]) => {
        const opts = args[7] as { failures?: Array<{ path: string; reason: string }> } | undefined;
        opts?.failures?.push(...failures);
        return {};
      }
    );
    mockListRubrics.mockResolvedValueOnce([]);
    const resolver = makeStubResolver({
      resolveOrphanAction: vi.fn<[PullIssueOrphan], Promise<OrphanAction>>().mockResolvedValue('import'),
    });
    const inspection: PullInspection = { orphans: [ORPHAN_1], stale: [], settingsDrift: [], contentDrift: [] };
    const result = await applyPull(session, ctx, { batch: true, verbose: false, skipContent: false }, inspection, resolver);
    const emitted: Array<{ level: string; message: string }> = [];
    events.flushTo({ emit: (e) => { emitted.push({ level: e.level, message: e.message ?? '' }); } });
    return { result, emitted, applyConfigUpdate };
  }

  it('counts the missing files, warns INCOMPLETE instead of success, and still saves the import', async () => {
    const { result, emitted, applyConfigUpdate } = await importWithFailures([
      { path: 'startercode/py3.10-exercises', reason: 'x' },
      { path: 'data/ec2-setup', reason: 'y' },
    ]);
    expect(result.imported).toBe(1);
    expect(result.filesNotDownloaded).toBe(2);
    const imported = emitted.filter(e => e.message.includes(`Imported "${ORPHAN_1.name}"`));
    expect(imported).toHaveLength(1);
    expect(imported[0].level).toBe('warn');
    expect(imported[0].message).toMatch(/INCOMPLETE: 2 files could not be downloaded/);
    expect(emitted.some(e => e.level === 'warn' && /Part 1\/1: downloaded 0 files, 2 could NOT be downloaded/.test(e.message))).toBe(true);
    expect((applyConfigUpdate.mock.calls[0][0] as ConfigUpdates).assignments).toHaveLength(1);
  });

  it('records the run as failed and marks only the incomplete directories, never hashing them', async () => {
    const { applyConfigUpdate } = await importWithFailures([
      { path: 'startercode/py3.10-exercises', reason: 'r1' },
      { path: 'data/ec2-setup', reason: 'r2' },
    ]);
    const update = applyConfigUpdate.mock.calls[0][0] as ConfigUpdates;
    const entry = update.publish_history![0];
    expect(entry.status).toBe('failed');
    const state = entry.content_state;
    const keyFor = (dir: string) => Object.keys(state).find(k => k.endsWith(`/${dir}`) || k === dir);
    expect(state[keyFor('startercode')!]).toBe('incomplete-pull');
    expect(state[keyFor('data')!]).toBe('incomplete-pull');
    // A directory with no misses still gets its real hash.
    const others = Object.entries(state).filter(([k]) => !/(startercode|data)$/.test(k));
    expect(others.length).toBeGreaterThan(0);
    expect(others.every(([, v]) => v === 'hash-abc123')).toBe(true);
    expect(entry.failed).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'file', id: expect.stringMatching(/startercode\/py3\.10-exercises$/), error: 'not downloaded: r1' }),
      expect.objectContaining({ type: 'file', id: expect.stringMatching(/data\/ec2-setup$/), error: 'not downloaded: r2' }),
    ]));
  });

  it('caps the misses listed in history and summarizes the rest', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ path: `data/f${i}`, reason: 'r' }));
    const { applyConfigUpdate } = await importWithFailures(many);
    const failed = (applyConfigUpdate.mock.calls[0][0] as ConfigUpdates).publish_history![0].failed!;
    expect(failed).toHaveLength(51);
    expect(failed[50].id).toBe('(10 more)');
  });

  it('a complete import still records success with real hashes', async () => {
    const { applyConfigUpdate } = await importWithFailures([]);
    const entry = (applyConfigUpdate.mock.calls[0][0] as ConfigUpdates).publish_history![0];
    expect(entry.status).toBe('success');
    expect(Object.values(entry.content_state)).not.toContain('incomplete-pull');
    expect(entry.failed).toBeUndefined();
  });

  it('a complete import is still a plain success with nothing counted', async () => {
    const { result, emitted } = await importWithFailures([]);
    expect(result.filesNotDownloaded).toBe(0);
    const imported = emitted.filter(e => e.message.includes(`Imported "${ORPHAN_1.name}"`));
    expect(imported[0].level).toBe('success');
  });
});

describe('applyPull — import that fails outright', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is counted as importsFailed, not as a user skip, and nothing is saved', async () => {
    const { ctx } = makeCtx();
    const { session, applyConfigUpdate } = makeSession();
    mockGetAssignment.mockResolvedValueOnce({
      assignments: [{ id: ORPHAN_1.id, name: ORPHAN_1.name, nosubmit: false }],
    });
    mockListParts.mockResolvedValueOnce([{ id: 'part-alpha-1', name: 'Part 1', seqnum: '1', deleted: '0' }]);
    mockGetPart.mockResolvedValueOnce({
      parts: [{ id: 'part-alpha-1', name: 'Part 1', seqnum: '1', deleted: '0', submission_filters: {} }],
    });
    mockDownloadContent.mockRejectedValueOnce(new Error('Download limit exceeded: listed 5001 files'));
    const resolver = makeStubResolver({
      resolveOrphanAction: vi.fn<[PullIssueOrphan], Promise<OrphanAction>>().mockResolvedValue('import'),
    });
    const inspection: PullInspection = { orphans: [ORPHAN_1], stale: [], settingsDrift: [], contentDrift: [] };

    const result = await applyPull(session, ctx, { batch: true, verbose: false, skipContent: false }, inspection, resolver);

    expect(result.importsFailed).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.imported).toBe(0);
    // The assignment is NOT saved — but the failed run IS recorded (AGENTS.md #9).
    expect(applyConfigUpdate).toHaveBeenCalledTimes(1);
    const update = applyConfigUpdate.mock.calls[0][0] as ConfigUpdates;
    expect(update.assignments ?? []).toEqual([]);
    expect(update.publish_history![0].status).toBe('failed');
    expect(update.publish_history![0].failed).toEqual([
      { type: 'assignment', id: ORPHAN_1.id, error: expect.stringMatching(/import of "Orphan Alpha" failed: Download limit exceeded/) },
    ]);
  });

  it('a failed import alongside a complete one records the run as failed, not success', async () => {
    const { ctx } = makeCtx();
    const { session, applyConfigUpdate } = makeSession();
    // Orphan 1 fails before any download; orphan 2 imports completely.
    mockGetAssignment.mockRejectedValueOnce(new Error('HTTP 500'));
    enqueueImportResponses({ request: vi.fn() });
    mockListRubrics.mockResolvedValue([]);
    const resolver = makeStubResolver({
      resolveOrphanAction: vi.fn<[PullIssueOrphan], Promise<OrphanAction>>().mockResolvedValue('import'),
    });

    const result = await applyPull(session, ctx, { batch: true, verbose: false, skipContent: false }, INSPECTION_TWO_ORPHANS, resolver);

    expect(result.imported).toBe(1);
    expect(result.importsFailed).toBe(1);
    const entry = (applyConfigUpdate.mock.calls[0][0] as ConfigUpdates).publish_history![0];
    expect(entry.status).toBe('failed');
    expect(entry.failed).toEqual([expect.objectContaining({ type: 'assignment', id: ORPHAN_1.id })]);
  });
});

describe('exclude-pattern directory warning', () => {
  it('H6: inspectPull emits it once per run, not per directory', async () => {
    vi.clearAllMocks();
    mockReconcile.mockResolvedValue({
      config: BASE_CONFIG, course: { type: 'skip' }, assignments: [],
      summary: {
        coursesToUpdate: 0, assignmentsToCreate: 0, assignmentsToUpdate: 0, assignmentsWithDiscoveredIds: 0,
        assignmentsToSkip: 0, partsToCreate: 0, partsToUpdate: 0, estimatedApiCalls: 0,
      },
      orphanedInVocareum: [], staleInConfig: [],
    });
    const config = {
      ...BASE_CONFIG,
      assignments: [{
        assignment_id: 'a1', name: 'A', path: 'a', create_from_template: false,
        parts: [
          { part_id: 'p1', path: 'p1', directories: ['data'] },
          { part_id: 'p2', path: 'p2', directories: ['data'] },
        ],
      }],
      publish_options: { exclude_patterns: ['data/venv/**'] },
    } as unknown as Config;
    const { ctx, events } = makeCtx(config);
    await inspectPull(ctx, { batch: false, verbose: false, skipContent: true, content: false });
    const hits = events.drain().filter((e) => e.code === 'exclude_pattern_names_directory');
    expect(hits).toHaveLength(1);
    expect(hits[0].level).toBe('warn');
    expect(hits[0].data).toEqual({ pattern: 'data/venv/**', directory: 'data', suggestion: 'venv/**' });
  });
});
