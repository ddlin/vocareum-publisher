/**
 * Reconciler Module
 *
 * Compare local configuration with Vocareum state to determine required actions.
 */

import * as path from 'path';
import type { Config, PublishHistory, Part, Assignment, DirectoryType } from '../types/config';
import { normalizeSubmissionFilters } from '../types/config';
import {
  assertLexicallyInWorkspace, detectChangedDirectories, directoriesForPart, publishExcludePatterns, symlinkBlock,
  INCOMPLETE_PULL_MARKER, type WalkedHash,
} from './local-scan';
import type { VocareumAssignmentResponse, VocareumPartResponse, RubricSyncPlan, RemoteRubric } from '../types/api';
import type {
  ReconciliationPlan,
  AssignmentAction,
  PartAction,
  OrphanedEntity,
  StaleAssignment,
  CourseAction,
  BlockedDirectory,
} from '../types/state';
import { VocareumClient, sanitizeLogString } from '../api/client';
import { listDirectoryBounded } from '../api/content';
import { ROOT_LISTING_FAILED } from './course-architecture';
import { createPartLayoutResolver, type PartLayout, type PartLayoutResolver } from './part-layout';
import { isContentHash, isTrusted, sourceOf } from './provenance';
import type { RemoteRead, RemoteReadArgs, VerifyDirectoryArgs, VerifyOutcome } from './layout-verification';
import { guardDirectoryForHidden, hiddenOutcomeBlock } from './hidden-guard';
import { newZipPartState, type ZipPartState } from '../api/zip-directory';
import { hashUploadTree, type FollowedLink, type FollowOptions } from '../utils/upload-tree';
import { getCourse } from '../api/courses';
import { listAssignments, getAssignment } from '../api/assignments';
import { listParts, getPart } from '../api/parts';
import { listRubrics } from '../api/rubrics';
import { mapParts } from './mapper';
import { LoggerEventSink } from '../utils/logger-event-sink';
import type { EventSink } from './services/event-sink';
import {
  shouldSyncAssignmentSettings,
  shouldSyncCourseSettings,
  shouldSyncPartSettings,
  shouldSyncRubrics,
} from '../utils/settings-sync';
import { mapRubrics, planRubricSync } from '../utils/rubrics';
import { deepEqual } from '../utils/deep-equal';
import { mapPeerReviewSettings } from '../utils/settings';
import { coercedPeerDependents, peerReviewPayload } from './payload-helpers';

const ACCEPTED_UNVERIFIED_ASSIGNMENT_KEYS = [
  'anonymous_grading',
  'exam_duration',
  'exam_mode',
  'grading_visibility',
  'live_code_comments',
  'num_attempts',
] as const;

const ACCEPTED_UNVERIFIED_PART_KEYS = [
  'deadlinedate',
  'endlab',
  'lab_interface',
  'late_penalty_percent',
  'late_penalty_percent_rule',
  'number_of_submissions',
] as const;

function assignmentSettingStateKey(assignment: Assignment, key: string): string {
  return `assignments/${assignment.path}/settings/${key}`;
}

function partSettingStateKey(assignment: Assignment, part: Part, key: string): string {
  return `assignments/${assignment.path}/parts/${part.path}/settings/${key}`;
}

function hasAcceptedUnverifiedAssignmentChange(
  assignment: Assignment,
  lastPublishHistory?: PublishHistory
): boolean {
  const settings = assignment.settings;
  if (!settings) { return false; }
  const state = lastPublishHistory?.status === 'failed' ? undefined : lastPublishHistory?.settings_state;
  for (const key of ACCEPTED_UNVERIFIED_ASSIGNMENT_KEYS) {
    const value = settings[key];
    if (value === undefined || value === null) { continue; }
    if (!state || !deepEqual(value, state[assignmentSettingStateKey(assignment, key)])) {
      return true;
    }
  }
  return false;
}

function hasAcceptedUnverifiedPartChange(
  assignment: Assignment,
  part: Part,
  lastPublishHistory?: PublishHistory
): boolean {
  const settings = part.settings;
  if (!settings) { return false; }
  const state = lastPublishHistory?.status === 'failed' ? undefined : lastPublishHistory?.settings_state;
  for (const key of ACCEPTED_UNVERIFIED_PART_KEYS) {
    const value = settings[key];
    if (value === undefined || value === null) { continue; }
    if (!state || !deepEqual(value, state[partSettingStateKey(assignment, part, key)])) {
      return true;
    }
  }
  return false;
}

/** Local cleanup_time is set and differs numerically from what Vocareum returns. */
function cleanupTimeDiffers(configPart: Part, remotePart: VocareumPartResponse | undefined): boolean {
  const local = configPart.settings?.cleanup_time;
  if (local === undefined || local === null || remotePart?.cleanup_time === undefined) { return false; }
  const remote = Number(remotePart.cleanup_time);
  return !Number.isFinite(remote) || remote !== local;
}

/**
 * Labtypes on which Vocareum accepts a part PUT of cleanup_time but stores
 * nothing: the field reads back 0, so a non-zero local value would be re-sent
 * on every push. Matched trimmed and lower-cased. Storing it depends on the
 * labtype, not on the course architecture.
 */
export const CLEANUP_TIME_IGNORED_LABTYPES: ReadonlySet<string> = new Set([
  // Sent 30, read 0: part 5441304 (Container course 215500, 2026-11-10) and
  // part 6057800 (Elite course 240788, 2026-11-16).
  'vocareum standard',
  // Not probed. David, 2026-11-17: same environment as Vocareum Standard.
  'basic',
  // Sent 30, read 0: part 6057804 (Elite course 240788, 2026-11-17).
  'jupyter elite',
]);

/**
 * True when push should not send a configured cleanup_time because the part's
 * labtype ignores it and the value reads back 0. Vocareum Elite and VM Lab
 * store it (240788, 2026-11-16/17); any other labtype is sent.
 *
 * Decided from the part's own labtype and the readback, never from history: a
 * part whose value was changed in the UI must still be corrected.
 *
 * @internal Exported for testing
 */
export function cleanupTimeIgnoredByServer(part: Part, remotePart: VocareumPartResponse | undefined): boolean {
  if (!cleanupTimeDiffers(part, remotePart)) { return false; }
  const readback = remotePart?.cleanup_time;
  const readsZero = readback === 0 || (typeof readback === 'string' && readback.trim() === '0');
  const labtype = typeof remotePart?.labtype === 'string' ? remotePart.labtype.trim().toLowerCase() : '';
  return readsZero && CLEANUP_TIME_IGNORED_LABTYPES.has(labtype);
}

/** Root listing cap: more names than this is not evidence (spec "Check"). */
const ROOT_LISTING_CAP = 1000;

/** What the asnlib push guard needs for one reconcile run. */
interface AsnlibGuardState {
  /** Per-part root evidence, memoized for the run and shared with layout resolution. */
  resolver: PartLayoutResolver;
}

/** What push planning's verification gate passes to `verify`; the caller binds the rest. */
export type LayoutVerifyArgs = Omit<
  VerifyDirectoryArgs, 'client' | 'courseId' | 'events' | 'timeoutMs' | 'pushExcludePatterns'
>;

/** What push planning's hidden-files guard passes to `readRemote`; the caller binds the rest. */
export type LayoutReadArgs = Omit<RemoteReadArgs, 'client' | 'courseId' | 'events' | 'timeoutMs'>;

/** Push planning's per-part layout resolution, verification of untrusted directories and hidden-files guard. */
export interface LayoutCheck {
  resolver: PartLayoutResolver;
  /** `verifyDirectory` bound to the client, course, events, zip timeout and push exclude patterns. */
  verify: (args: LayoutVerifyArgs) => Promise<VerifyOutcome>;
  /** `readRemoteDirectory` bound to the client, course, events and zip timeout (spec U3). */
  readRemote: (args: LayoutReadArgs) => Promise<RemoteRead>;
  /** `publishExcludePatterns(config)`: what the upload map leaves out (spec U2). */
  pushExcludePatterns: string[];
}

/** A `hidden-files` refusal on an existing part that `--replace-hidden` may allow (spec C1). */
export interface HiddenReplaceTarget {
  /** Workspace key, `path.join(assignmentPath, partPath, dir)`: the key the refusal message prints. */
  dirKey: string;
  assignmentPath: string;
  partPath: string;
  dir: DirectoryType;
  /** The first 20 offending dot paths, collapsed (as in the refusal). */
  paths: string[];
  /** How many offending dot paths there are in all. */
  count: number;
}

/** A part of the destination course whose root can be listed. */
interface EvidencePart {
  assignmentId: string;
  partId: string;
  /** Workspace path of the part (assignment path / part path), for the refusal message. */
  label: string;
}

/**
 * The first part in config order, across every assignment of vocareum.yaml,
 * that already has both IDs. Used on create: a new assignment has no part of
 * its own yet, and its template may live in another course, so only a part
 * already in the destination course is evidence.
 */
function firstConfiguredPart(assignments: Assignment[]): EvidencePart | undefined {
  for (const assignment of assignments) {
    const assignmentId = assignment.assignment_id;
    if (assignmentId === null || assignmentId === undefined || assignmentId === '') { continue; }
    for (const part of assignment.parts) {
      const partId = part.part_id;
      if (partId !== null && partId !== undefined && partId !== '') {
        return { assignmentId, partId, label: path.join(assignment.path, part.path) };
      }
    }
  }
  return undefined;
}

/**
 * Decides whether `asnlib` may be uploaded. Returns undefined when the course
 * root is positively Elite, otherwise the refusal message for this directory.
 *
 * Positive evidence only: a Container root, an unrecognised root, a failed or
 * truncated listing and the absence of any part to list all refuse, because an
 * upload with reset:1 to a Container `asnlib` could replace the `docs`/`data`
 * aliases it holds, and that is unprobed.
 */
async function asnlibRefusal(
  guard: AsnlibGuardState,
  evidence: EvidencePart | undefined,
  dirKey: string,
): Promise<string | undefined> {
  const head = `Not pushing \`${dirKey}\``;
  if (evidence === undefined) {
    return `${head}: no part of this course existed to check; the next push checks the new part ` +
      'and uploads `asnlib` only if this course is Elite.';
  }
  // Each part's own root is the evidence, listed at most once per run.
  const result = await guard.resolver.rootEvidence(evidence.assignmentId, evidence.partId, evidence.label);
  if (result.kind === 'elite') { return undefined; }
  if (result.kind === 'container') {
    return `${head}: this is a Container course, where \`asnlib\` holds aliases of \`docs\` and \`data\`. ` +
      'Uploading it could replace those aliases on Vocareum. vocgit refuses it until this is verified.';
  }
  const risk = 'On a Container course `asnlib` holds aliases of `docs` and `data`, and uploading it could replace them on Vocareum, ';
  // A failed listing may be passing (network, overload): the evidence is
  // memoized for this run only, so the next push lists the root again.
  if (result.detail.startsWith(ROOT_LISTING_FAILED)) {
    return `${head}: ${result.detail}, so vocgit cannot confirm this course is Elite. ${risk}` +
      'so it is refused this time. The next push checks the course root again.';
  }
  return `${head}: ${result.detail}, so vocgit cannot confirm this course is Elite. ${risk}` +
    'so it is refused on every push until vocgit recognises this course root. ' +
    'Please report this root listing to the vocgit maintainers.';
}

/**
 * Removes `asnlib` from a part's planned directories when the course is not
 * positively Elite, and records it as a `container-asnlib` block. Runs before
 * content hashes, sync-delete planning and promotion are decided, since what
 * uploads is built from `changedDirectories`; the blocked pass alone never
 * prevents an upload. No request is made unless `asnlib` is planned.
 */
async function guardAsnlib(
  guard: AsnlibGuardState | undefined,
  changedDirs: DirectoryType[],
  blocked: BlockedDirectory[],
  evidence: () => EvidencePart | undefined,
  dirKey: string,
): Promise<{ changedDirs: DirectoryType[]; refusal?: string }> {
  if (guard === undefined || !changedDirs.includes('asnlib')) { return { changedDirs }; }
  const refusal = await asnlibRefusal(guard, evidence(), dirKey);
  if (refusal === undefined) { return { changedDirs }; }
  blocked.push({ dir: 'asnlib', reason: 'container-asnlib' });
  return { changedDirs: changedDirs.filter((dir) => dir !== 'asnlib'), refusal };
}

/**
 * The verification gate (spec "Push"): before change detection, refuses each
 * directory whose stored hash is untrusted and that would upload, unless
 * Vocareum's copy verifies against it. Uploads send `reset: 1`, so uploading
 * over a hash that does not describe the remote deletes what it never saw.
 *
 * Directories that would not upload are neither read nor blocked: a block
 * fails the run, and a no-op push must stay a success. Verifications of one
 * part run one at a time over one zip state, so a quarantine governs the rest.
 *
 * A directory whose walk refuses a link is refused `symlink` and not
 * verified: nothing in it may upload, whatever Vocareum holds.
 *
 * @returns the refused directories, each a `layout-unverified` or `symlink` block
 */
async function gateUntrustedDirectories(args: {
  check: LayoutCheck;
  layout: PartLayout;
  dirs: DirectoryType[];
  assignmentPath: string;
  partPath: string;
  history: PublishHistory | undefined;
  forceAll: boolean;
  excludePatterns: string[];
  baseDir: string;
  /** Absolute config path, for the walk's `config-file` rule. */
  configPath?: string;
  assignmentId: string;
  partId: string;
  /** True when the asnlib guard refuses `asnlib`: its refusal wins, so it is not verified. */
  asnlibRefused: () => Promise<boolean>;
  /** Filled with every local walk the gate takes, for change detection to reuse. */
  localHashes: Map<DirectoryType, WalkedHash>;
  /** The part's one zip state, shared with the hidden-files guard's reads. */
  zipState: ZipPartState;
  /** Filled with the remote paths of each directory that verified, so the guard does not read it again (H8). */
  remoteReads: Map<DirectoryType, string[]>;
}): Promise<Map<DirectoryType, BlockedDirectory>> {
  const refused = new Map<DirectoryType, BlockedDirectory>();
  const refuse = (dir: DirectoryType, check: NonNullable<BlockedDirectory['check']>, detail: string): void => {
    refused.set(dir, { dir, reason: 'layout-unverified', check, detail });
  };
  const state = args.history?.content_state;
  if (state === undefined) { return refused; }
  // The part path is checked lexically, as change detection checks it; each
  // synced directory is then judged by its own walk (spec R1), so a linked
  // part path out of the workspace refuses per directory.
  assertLexicallyInWorkspace(args.baseDir, path.join(args.assignmentPath, args.partPath));
  const workspaceRoot = path.resolve(args.baseDir);
  const follow: FollowOptions = {
    workspaceRoot,
    assignmentPath: args.assignmentPath,
    ...(args.configPath !== undefined ? { configPath: args.configPath } : {}),
  };
  const zipState = args.zipState;
  for (const dir of args.dirs) {
    const key = path.join(args.assignmentPath, args.partPath, dir);
    // Own keys only: a hand-edited `__proto__` must not read as a stored value.
    const value = Object.hasOwn(state, key) ? state[key] : undefined;
    if (value === undefined || value === INCOMPLETE_PULL_MARKER) { continue; }
    if (isTrusted(value, sourceOf(args.history?.content_source, key), args.layout)) { continue; }
    const walked = await hashUploadTree(path.resolve(workspaceRoot, key), args.excludePatterns, follow);
    if (walked.refusal !== undefined) {
      refused.set(dir, symlinkBlock(dir, walked.refusal));
      continue;
    }
    const local = walked.hash;
    args.localHashes.set(dir, { hash: local, followed: walked.followed });
    if (!args.forceAll && local === value) { continue; }
    if (dir === 'asnlib' && await args.asnlibRefused()) { continue; }
    if (args.layout.source === 'unproven') {
      refuse(dir, 'layout-unknown', args.layout.reason ?? 'the layout is unknown');
    } else if (!isContentHash(value)) {
      refuse(dir, 'mismatch', 'nothing to compare');
    } else {
      // Failures stay per directory: a throw refuses this one and planning
      // goes on (spec "Failures stay per directory").
      let outcome: VerifyOutcome;
      try {
        outcome = await args.check.verify({
          assignmentId: args.assignmentId, partId: args.partId, dir, layout: args.layout, storedHash: value, zipState,
        });
      } catch (error) {
        outcome = {
          verified: false, check: 'zip',
          reason: sanitizeLogString(error instanceof Error ? error.message : String(error)),
        };
      }
      if (outcome.verified) {
        args.remoteReads.set(dir, outcome.remotePaths);
      } else {
        refuse(dir, outcome.check, outcome.reason);
      }
    }
  }
  return refused;
}

/**
 * The hidden-files guard for an existing part (spec U1, U3, U4): every
 * directory planned for upload is checked against Vocareum's dot paths, since
 * the upload's `reset: 1` deletes any the upload does not re-send. A refused
 * directory leaves `changedDirs` and `dirHashes` (nothing may read it as
 * uploadable) and becomes a `hidden-files` or `hidden-check-incomplete` block.
 *
 * Reads run one at a time over the part's zip state; a directory the gate
 * already verified reuses that read. Never throws: any failure refuses only
 * its own directory, and planning goes on.
 *
 * @returns the directories still planned for upload
 */
async function guardHiddenFiles(args: {
  check: LayoutCheck;
  layout: PartLayout;
  changedDirs: DirectoryType[];
  dirHashes: Record<string, string>;
  blocked: BlockedDirectory[];
  remoteReads: Map<DirectoryType, string[]>;
  zipState: ZipPartState;
  assignmentId: string;
  partId: string;
  baseDir: string;
  assignmentPath: string;
  partPath: string;
  /** Absolute config path, for the walk's `config-file` rule. */
  configPath?: string;
  allowHiddenReplace?: (target: HiddenReplaceTarget) => Promise<boolean>;
  /** Filled with each `hidden-files` refusal the callback allowed. */
  replaced: { dir: DirectoryType; paths: string[]; count: number }[];
  /** Filled with each kept directory the guard passed unread because its
   *  upload map was empty. */
  emptyAtPlan: DirectoryType[];
}): Promise<DirectoryType[]> {
  const kept: DirectoryType[] = [];
  for (const dir of args.changedDirs) {
    const reused = args.remoteReads.get(dir);
    const outcome = await guardDirectoryForHidden({
      baseDir: args.baseDir,
      key: path.join(args.assignmentPath, args.partPath, dir),
      pushExcludePatterns: args.check.pushExcludePatterns,
      assignmentPath: args.assignmentPath,
      ...(args.configPath !== undefined ? { configPath: args.configPath } : {}),
      read: async (): Promise<RemoteRead | 'unproven'> => {
        if (args.layout.source === 'unproven') { return 'unproven'; }
        if (reused !== undefined) {
          // The guard reads only the keys; the bytes were already checked.
          return { ok: true, files: Object.fromEntries(reused.map((p) => [p, Buffer.alloc(0)])) };
        }
        return args.check.readRemote({
          assignmentId: args.assignmentId, partId: args.partId, dir, layout: args.layout, zipState: args.zipState,
        });
      },
    });
    if (outcome.ok) {
      kept.push(dir);
      if (outcome.emptyUpload === true) { args.emptyAtPlan.push(dir); }
      continue;
    }
    // Only a finished check that listed every offending path can be
    // overridden (C1): an incomplete one does not know what it would delete.
    if (outcome.reason === 'hidden-files' && args.allowHiddenReplace !== undefined) {
      let allowed = false;
      try {
        allowed = await args.allowHiddenReplace({
          dirKey: path.join(args.assignmentPath, args.partPath, dir),
          assignmentPath: args.assignmentPath,
          partPath: args.partPath,
          dir,
          paths: [...outcome.paths],
          count: outcome.count,
        });
      } catch {
        // A prompt that fails is not consent: the directory stays refused.
        allowed = false;
      }
      if (allowed) {
        // Its real hash stays in dirHashes: the plan reflects the upload (#15).
        kept.push(dir);
        args.replaced.push({ dir, paths: [...outcome.paths], count: outcome.count });
        continue;
      }
    }
    delete args.dirHashes[dir];
    args.blocked.push(hiddenOutcomeBlock(dir, outcome));
  }
  return kept;
}

/**
 * The followed links of the directories a part action plans to upload (spec
 * R5: push reports links only for those), or undefined when there are none.
 */
function followedFor(
  dirs: DirectoryType[],
  followed: Partial<Record<DirectoryType, FollowedLink[]>>,
): Partial<Record<DirectoryType, FollowedLink[]>> | undefined {
  const out: Partial<Record<DirectoryType, FollowedLink[]>> = {};
  for (const dir of dirs) {
    const links = followed[dir];
    if (links !== undefined && links.length > 0) { out[dir] = links; }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Generate reconciliation plan by comparing local config with Vocareum state
 *
 * @param config - Local configuration
 * @param client - Vocareum API client
 * @param lastPublishHistory - Previous publish history for change detection
 * @returns Reconciliation plan with required actions
 */
export async function reconcile(
  config: Config,
  client: VocareumClient,
  lastPublishHistory?: PublishHistory,
  options: {
    forceAll?: boolean;
    onMissingId?: 'skip' | 'abort';
    workspaceRoot?: string;
    /** Absolute config path: a link to it refuses its directory (`config-file`).
     *  Defaults to `<workspaceRoot>/vocareum.yaml`. */
    configPath?: string;
    events?: EventSink;
    /**
     * Fetch and diff each part's rubrics against config. Only `push` needs this
     * plan; `pull`'s inspection never reads `rubricPlan`/`remoteRubrics` off
     * the resulting PartAction, so leaving this off there saves a GET per
     * rubric-managed part (on top of the GETs pull's own settings-drift and
     * orphan-import fetchers already make) and avoids a second, unlatched
     * "could not read rubrics" warning path outside push's guarantees.
     */
    planRubrics?: boolean;
    /**
     * Refuse `asnlib` unless the destination course root is positively Elite
     * (spec "Push: `asnlib` on Container courses"). Only push sets this: the
     * guard lists a course root, which pull's inspection has no use for.
     * `courseAssignments` is every assignment of vocareum.yaml, unfiltered, so a
     * created assignment can borrow the first configured part as evidence even
     * under `--assignment`.
     */
    asnlibGuard?: { courseAssignments: Assignment[] };
    /**
     * Resolve each part's layout and refuse untrusted directories that do not
     * verify (spec "Push"). Only push sets this; pull's inspection does not.
     * The asnlib guard reads its root evidence from the same resolver.
     */
    layoutCheck?: LayoutCheck;
    /**
     * Consulted for each `hidden-files` refusal on an existing part, and for
     * nothing else (spec C1, H11b): true lets the directory upload and records
     * it in `PartAction.hiddenReplaced`. Only push sets this, for
     * `--replace-hidden`. Never called for a part created in this run.
     */
    allowHiddenReplace?: (target: HiddenReplaceTarget) => Promise<boolean>;
    /**
     * Walk and hash each directory of an assignment to be created (spec R4,
     * S14). Defaults to true: push's plan must carry real hashes. Pull sets
     * false: its inspection never uses a create's hashes, and an unreadable
     * directory there must not abort the pull (final review m2).
     */
    walkCreates?: boolean;
  } = {}
): Promise<ReconciliationPlan> {
  const events: EventSink = options.events ?? new LoggerEventSink();
  const layoutCheck = options.layoutCheck;
  const courseId = config.vocareum.course_id;
  const guard: AsnlibGuardState | undefined = options.asnlibGuard !== undefined
    ? {
      resolver: layoutCheck?.resolver ?? createPartLayoutResolver((assignmentId, partId) => listDirectoryBounded(
        client, courseId, assignmentId, partId, '/', { remaining: ROOT_LISTING_CAP },
      )),
    }
    : undefined;
  const courseAssignments = options.asnlibGuard?.courseAssignments ?? [];
  events.emit({ level: 'info', message: 'Fetching current state from Vocareum...' });

  // 1. Fetch Course and compare settings
  const remoteCourse = await getCourse(client, config.vocareum.course_id);
  let courseAction: CourseAction = { type: 'skip' };

  // Check if course settings need updating
  const configCourseSettings = config.vocareum.course_settings;
  if (shouldSyncCourseSettings(config) && configCourseSettings !== undefined) {
    const needsUpdate =
      (configCourseSettings.name !== undefined && configCourseSettings.name !== remoteCourse.name) ||
      (configCourseSettings.description !== undefined && configCourseSettings.description !== remoteCourse.description);

    if (needsUpdate) {
      courseAction = {
        type: 'update',
        reason: 'Course settings differ from config',
      };
    }
  }

  // 2. Fetch Assignments
  const remoteAssignments = await listAssignments(client, config.vocareum.course_id);
  const remoteAssignmentMap = new Map(remoteAssignments.map(a => [a.id, a]));

  // Also map by name for potential lookup if we wanted to match by name, 
  // but we strictly use IDs from config. 
  // If config has no ID, we are creating new.

  const assignments: AssignmentAction[] = [];
  const orphanedInVocareum: OrphanedEntity[] = [];
  const staleInConfig: StaleAssignment[] = [];
  const excludedAssignments = new Set(config.vocareum.excluded_assignments ?? []);
  const onMissingId = options.onMissingId ?? 'skip';

  // 3. Process Config Assignments
  for (const configAssignment of config.assignments) {
    let assignmentActionType: 'create' | 'update' | 'skip' | 'error' = 'skip';
    let remoteAssignment: VocareumAssignmentResponse | null = null;
    let idDiscoveredByName = false;
    let assignmentMetadataChanged = false;
    let remotePeerReviewToggle: boolean | undefined;
    let assignmentReason: string | undefined;

    if (configAssignment.assignment_id !== undefined && configAssignment.assignment_id !== null) {
      // Lookup by explicit ID
      remoteAssignment = remoteAssignmentMap.get(configAssignment.assignment_id) ?? null;
      if (remoteAssignment) {
        assignmentActionType = 'update';
        // Remove from map to track orphans
        remoteAssignmentMap.delete(configAssignment.assignment_id);
      } else {
        if (excludedAssignments.has(configAssignment.assignment_id)) {
          assignmentActionType = 'skip';
          assignmentReason = 'Assignment ID is excluded from sync';
        } else {
          // ID exists in config but not in Vocareum -> track as stale
          events.emit({ level: 'warn', message: `Assignment "${configAssignment.name}" (ID: ${configAssignment.assignment_id}) not found in Vocareum - may have been deleted` });
          staleInConfig.push({
            assignment_id: configAssignment.assignment_id,
            name: configAssignment.name,
            path: configAssignment.path,
          });
          assignmentActionType = 'error';
          assignmentReason = 'Assignment ID not found in Vocareum (deleted?)';
        }
      }
    } else {
      // No ID in config - try name-based lookup first to prevent duplicate creation
      const lookupName = configAssignment.assignment_name_for_lookup ?? configAssignment.name;
      const foundByName = Array.from(remoteAssignmentMap.values()).find(
        (a) => a.name === lookupName
      );

      if (foundByName) {
        events.emit({ level: 'info', message: `Found existing assignment "${lookupName}" (ID: ${foundByName.id}) - will update instead of create` });
        remoteAssignment = foundByName;
        assignmentActionType = 'update';
        idDiscoveredByName = true;
        // Update config object with discovered ID (will be persisted later)
        configAssignment.assignment_id = foundByName.id;
        remoteAssignmentMap.delete(foundByName.id);
      } else {
        if (configAssignment.create_from_template === true) {
          assignmentActionType = 'create';
        } else {
          assignmentActionType = onMissingId === 'abort' ? 'error' : 'skip';
          assignmentReason = `Missing assignment_id and create_from_template is false (on_missing_id=${onMissingId})`;
        }
      }
    }

    const partActions: PartAction[] = [];
    let partIdsDiscovered = false;

    // If we are updating, we need to check parts
    if (assignmentActionType === 'update' && remoteAssignment) {
      // Fetch full assignment details for accurate settings comparison
      const fullAssignment = await getAssignment(client, config.vocareum.course_id, remoteAssignment.id);
      const remotePeerForToggle: Record<string, unknown> = {};
      mapPeerReviewSettings(fullAssignment, remotePeerForToggle);
      if (typeof remotePeerForToggle.peer_review_toggle === 'boolean') {
        remotePeerReviewToggle = remotePeerForToggle.peer_review_toggle;
      }

      // Check for changes in fields that can be updated via API
      // Working fields: name, description, nosubmit, auto_submit, grading_on_submit, publish, etc.
      // NOT working: due_date, points (return "No valid parameters")
      if (shouldSyncAssignmentSettings(config, configAssignment)) {
        // Warn whenever a configured true cannot take effect, even when the
        // server is already false (no PUT): otherwise the intent is silently
        // unapplied and push reports the assignment as in sync.
        const coerced = coercedPeerDependents(configAssignment.settings, { remoteToggle: remotePeerReviewToggle });
        if (coerced.length > 0) {
          events.emit({
            level: 'warn',
            message: `"${configAssignment.name}": ${coerced.join(', ')} ${coerced.length === 1 ? 'is' : 'are'} true in vocareum.yaml but peer review is off, so ${coerced.length === 1 ? 'it is' : 'they are'} sent as false (Vocareum rejects true). Set peer_review_toggle: true to enable ${coerced.length === 1 ? 'it' : 'them'}, or set ${coerced.length === 1 ? 'it' : 'them'} to false.`,
          });
        }
      }
      assignmentMetadataChanged = shouldSyncAssignmentSettings(config, configAssignment)
        ? detectAssignmentSettingsChanged(configAssignment, fullAssignment) ||
          hasAcceptedUnverifiedAssignmentChange(configAssignment, lastPublishHistory)
        : false;

      // Fetch parts list for mapping
      const remoteParts = await listParts(client, config.vocareum.course_id, remoteAssignment.id);

      // Map parts
      try {
        const mappedParts = mapParts(configAssignment.parts, remoteParts);

        for (const mapping of mappedParts) {
          const configPart = mapping.configPart;

          // Update part ID if missing (e.g., after failed create or name-based discovery)
          if (configPart.part_id === undefined || configPart.part_id === null || configPart.part_id === '') {
            configPart.part_id = mapping.apiPartId;
            partIdsDiscovered = true;
          }

          let metadataChanged = false;
          let cleanupIgnored = false;
          // The layout guess is for the part the upload targets (the stored
          // ID), which may differ from the mapped part (S13).
          const uploadPartId = configPart.part_id ?? mapping.apiPartId;
          let remoteLabtype = remoteParts.find((p) => p.id === uploadPartId)?.labtype;
          if (shouldSyncPartSettings(config, configAssignment, configPart)) {
            const fullPart = await getPart(client, config.vocareum.course_id, remoteAssignment.id, mapping.apiPartId);
            if (mapping.apiPartId === uploadPartId) { remoteLabtype = fullPart.labtype ?? remoteLabtype; }
            cleanupIgnored = cleanupTimeIgnoredByServer(configPart, fullPart);
            if (cleanupIgnored) {
              events.emit({
                level: 'warn',
                message: `Part "${configPart.name ?? configPart.path}" of "${configAssignment.name}": cleanup_time ${String(configPart.settings?.cleanup_time)} is not sent. Vocareum ignores cleanup_time on ${String(fullPart.labtype).trim()} parts; this part reads it back as 0.`,
              });
            }
            metadataChanged =
              detectPartSettingsChanged(configPart, fullPart, { ignoreCleanupTime: cleanupIgnored }) ||
              hasAcceptedUnverifiedPartChange(configAssignment, configPart, lastPublishHistory);
          }

          // Rubric drift is a third change signal alongside content and settings. Without
          // it a part whose files and settings already match produces no action at all,
          // and a rubrics-only migration plans as "No changes" and does nothing.
          let rubricPlan: RubricSyncPlan | undefined;
          let remoteRubrics: RemoteRubric[] | undefined;
          let rubricReadFailed: string | undefined;
          // The spec distinguishes these deliberately: `rubrics: []` means "no local
          // criteria", so every remote row is an orphan to report; an ABSENT `rubrics` key
          // means "this part is not managed here" and is skipped without a fetch.
          const wantsRubrics = configPart.rubrics !== undefined;

          // Only push needs a rubric plan at reconcile time; pull's inspection never
          // reads rubricPlan/remoteRubrics off a PartAction (see the option's doc
          // comment on `reconcile`), so gate the whole fetch-and-diff block behind it.
          if (options.planRubrics === true && wantsRubrics && shouldSyncRubrics(config)) {
            if (!shouldSyncPartSettings(config, configAssignment, configPart)) {
              // Silence here would reproduce the original bug in a new place: the user has
              // sync_rubrics on, expects a migration, and gets nothing.
              events.emit({
                level: 'warn',
                message:
                  `Part "${configPart.name ?? configPart.path}" has rubrics in config but ` +
                  `settings sync is disabled for it, so rubrics will not be pushed. ` +
                  `Set sync_settings: true for this part to migrate them.`,
              });
            } else {
              try {
                const rows = await listRubrics(client, config.vocareum.course_id, remoteAssignment.id, mapping.apiPartId);
                remoteRubrics = mapRubrics(rows).map((r, i) => ({ ...r, id: String(rows[i].id) }));
                const planned = planRubricSync(configPart.rubrics ?? [], remoteRubrics);
                const hasWork =
                  planned.creates.length > 0 || planned.updates.length > 0 ||
                  planned.orphans.length > 0 || planned.duplicateNames.length > 0;
                if (hasWork) { rubricPlan = planned; }
              } catch (error) {
                // Leave rubricPlan undefined — "unknown", not "nothing to do". Content and
                // settings detection for this part must not be lost to a rubric read: the
                // part is still promoted to 'update' below (via rubricReadFailed) so the
                // failure reaches execute, but content/settings diffing proceeds normally.
                const message = error instanceof Error ? error.message : 'Unknown error';
                rubricReadFailed = message;
                events.emit({
                  level: 'warn',
                  message: `Could not read rubrics for part ${mapping.apiPartId}: ${message}`,
                });
              }
            }
          }

          const effectiveDirs = directoriesForPart(config, configPart);

          const excludePatterns = publishExcludePatterns(config);
          const baseDir = options.workspaceRoot ?? process.cwd();
          const remoteAssignmentId = remoteAssignment.id;
          const partLabel = path.join(configAssignment.path, configPart.path);
          const asnlibKey = path.join(configAssignment.path, configPart.path, 'asnlib');
          // On update the part itself is the asnlib guard's evidence: the part
          // the mapping found, which may differ from the stored upload ID (S13).
          const guardEvidence = (): EvidencePart => ({
            assignmentId: remoteAssignmentId, partId: mapping.apiPartId, label: partLabel,
          });

          // L comes from the part the upload targets: the stored ID, filled
          // above when it was blank.
          let layout: PartLayout | undefined;
          let refused = new Map<DirectoryType, BlockedDirectory>();
          const gateHashes = new Map<DirectoryType, WalkedHash>();
          // One zip state per part, shared by the gate and the guard (their
          // reads run one at a time, so a quarantine governs the rest).
          const zipState = newZipPartState();
          const remoteReads = new Map<DirectoryType, string[]>();
          if (layoutCheck !== undefined) {
            layout = await layoutCheck.resolver.resolve({
              configArchitecture: config.vocareum.architecture,
              labtype: remoteLabtype ?? configPart.settings?.labtype,
              assignmentId: remoteAssignmentId,
              partId: uploadPartId,
              label: partLabel,
            });
            refused = await gateUntrustedDirectories({
              check: layoutCheck,
              layout,
              dirs: effectiveDirs,
              assignmentPath: configAssignment.path,
              partPath: configPart.path,
              history: lastPublishHistory,
              forceAll: options.forceAll === true,
              excludePatterns,
              baseDir,
              ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
              assignmentId: remoteAssignmentId,
              partId: uploadPartId,
              asnlibRefused: async () => guard !== undefined &&
                (await asnlibRefusal(guard, guardEvidence(), asnlibKey)) !== undefined,
              localHashes: gateHashes,
              zipState,
              remoteReads,
            });
          }

          const detected = await detectChangedDirectories(
            configAssignment.path,
            configPart.path,
            effectiveDirs,
            lastPublishHistory,
            options.forceAll,
            excludePatterns,
            baseDir,
            refused,
            gateHashes,
            options.configPath,
          );
          // A refused directory has no hash here: nothing may read it as uploadable.
          const dirHashes = detected.hashes;
          // Each block keeps its own reason.
          const blockedDirs: BlockedDirectory[] = [...detected.blockedDirs];
          const { changedDirs: guardedDirs, refusal: asnlibRefusalMessage } = await guardAsnlib(
            guard,
            detected.changedDirs,
            blockedDirs,
            guardEvidence,
            asnlibKey,
          );
          // Last, on what would really upload: a directory refused above is never read.
          const hiddenReplaced: { dir: DirectoryType; paths: string[]; count: number }[] = [];
          const emptyAtPlan: DirectoryType[] = [];
          const changedDirs = layoutCheck !== undefined && layout !== undefined
            ? await guardHiddenFiles({
              check: layoutCheck,
              layout,
              changedDirs: guardedDirs,
              dirHashes,
              blocked: blockedDirs,
              remoteReads,
              zipState,
              assignmentId: remoteAssignmentId,
              partId: uploadPartId,
              baseDir,
              assignmentPath: configAssignment.path,
              partPath: configPart.path,
              ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
              allowHiddenReplace: options.allowHiddenReplace,
              replaced: hiddenReplaced,
              emptyAtPlan,
            })
            : guardedDirs;
          const layoutFields = layout !== undefined
            ? { apiArchitecture: layout.architecture, layoutSource: layout.source }
            : {};
          if (asnlibRefusalMessage !== undefined) {
            // Its hash must not travel with the plan: nothing may read it as uploadable.
            delete dirHashes.asnlib;
          }

          const followedLinks = followedFor(changedDirs, detected.followed);
          const rubricsChanged = rubricPlan !== undefined;

          // A blocked directory alone still promotes the part: push must report
          // it as failed, not finish green having silently skipped it.
          if (changedDirs.length > 0 || metadataChanged || rubricsChanged || rubricReadFailed !== undefined || blockedDirs.length > 0) {
            const reasons: string[] = [];
            if (changedDirs.length > 0) {
              reasons.push(`Content: ${changedDirs.join(', ')}`);
            }
            if (blockedDirs.length > 0) {
              reasons.push(`Content blocked: ${blockedDirs.map((b) => `${b.dir} (${b.reason})`).join(', ')}`);
            }
            if (metadataChanged) {
              reasons.push('Settings changed');
            }
            if (rubricReadFailed !== undefined) {
              // A part with no other drift would otherwise stay 'skip' and this failure
              // would never reach execute — promote it so the run reports it as failed
              // instead of exiting green having migrated no points (see FIX 3).
              reasons.push(`Rubrics: could not read (${rubricReadFailed})`);
            }
            if (rubricPlan) {
              // Compose from whatever actually drove the promotion. Creates/updates are
              // the common case; duplicateNames is mutually exclusive with the other three
              // (planRubricSync short-circuits to it), so it gets its own message rather
              // than reading as "0 to create, 0 to update" when it's the sole reason.
              if (rubricPlan.duplicateNames.length > 0) {
                reasons.push(`Rubrics: duplicate criterion names (${rubricPlan.duplicateNames.join(', ')})`);
              } else {
                const segments: string[] = [];
                if (rubricPlan.creates.length > 0) { segments.push(`${rubricPlan.creates.length} to create`); }
                if (rubricPlan.updates.length > 0) { segments.push(`${rubricPlan.updates.length} to update`); }
                if (rubricPlan.orphans.length > 0) {
                  segments.push(`${rubricPlan.orphans.length} orphan${rubricPlan.orphans.length === 1 ? '' : 's'}`);
                }
                reasons.push(`Rubrics: ${segments.join(', ')}`);
              }
            }
            partActions.push({
              type: 'update',
              part: configPart,
              contentChanged: changedDirs.length > 0,
              changedDirectories: changedDirs.length > 0 ? changedDirs : undefined,
              // Carry the hashes computed during change detection so planPush
              // can read them directly instead of recomputing (Stage 1a Fix 3).
              dirHashes: Object.keys(dirHashes).length > 0 ? dirHashes : undefined,
              metadataChanged,
              ...(cleanupIgnored ? { cleanupTimeIgnored: true } : {}),
              rubricPlan,
              remoteRubrics,
              rubricReadFailed,
              blockedDirectories: blockedDirs.length > 0 ? blockedDirs : undefined,
              ...(followedLinks !== undefined ? { followedLinks } : {}),
              ...(asnlibRefusalMessage !== undefined ? { asnlibRefusal: asnlibRefusalMessage } : {}),
              ...(hiddenReplaced.length > 0 ? { hiddenReplaced } : {}),
              ...(emptyAtPlan.length > 0 ? { emptyAtPlan: [...emptyAtPlan].sort() } : {}),
              ...layoutFields,
              reason: reasons.join('; ')
            });
          } else {
            partActions.push({
              type: 'skip',
              part: configPart,
              contentChanged: false,
              ...layoutFields,
            });
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown';
        events.emit({ level: 'error', message: `Part mapping failed for ${configAssignment.name}: ${message}` });
        assignmentActionType = 'error';
        assignmentReason = `Part mapping failed: ${message}`;
      }
    } else if (assignmentActionType === 'create') {
      // A part path that escapes lexically is a config error for the whole
      // assignment, as on update; one that escapes through a symlink is
      // refused per directory by the walk below (spec R1).
      const createRoot = options.workspaceRoot ?? process.cwd();
      let escapeMessage: string | undefined;
      for (const part of configAssignment.parts) {
        try {
          assertLexicallyInWorkspace(createRoot, path.join(configAssignment.path, part.path));
        } catch (error) {
          escapeMessage = error instanceof Error ? error.message : String(error);
          break;
        }
      }
      if (escapeMessage !== undefined) {
        events.emit({ level: 'error', message: `Part mapping failed for ${configAssignment.name}: ${escapeMessage}` });
        assignmentActionType = 'error';
        assignmentReason = `Part mapping failed: ${escapeMessage}`;
      }
      // For creation, we mark all parts as needing creation/upload
      for (const part of escapeMessage === undefined ? configAssignment.parts : []) {
        // A directory a partial pull marked is never planned, on create as on
        // update (detectChangedDirectories): the template copy is complete,
        // and a reset:1 upload of the partial local tree would delete what
        // the pull missed and clear the marker that protects it.
        //
        // Every other directory is walked now, before planPush shows the plan
        // (spec R4, S14): a refused link holds back its directory, and the
        // followed links are known before the prompt.
        const blocked: BlockedDirectory[] = [];
        const planned: DirectoryType[] = [];
        const createHashes: Record<string, string> = {};
        const createFollowed: Partial<Record<DirectoryType, FollowedLink[]>> = {};
        const workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
        const follow: FollowOptions = {
          workspaceRoot,
          assignmentPath: configAssignment.path,
          ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
        };
        const createExcludes = publishExcludePatterns(config);
        // No part-path check that throws: the walk refuses each directory
        // whose real path leaves the workspace (`outside`, spec R1).
        for (const dir of directoriesForPart(config, part)) {
          const key = path.join(configAssignment.path, part.path, dir);
          if (lastPublishHistory?.content_state?.[key] === INCOMPLETE_PULL_MARKER) {
            blocked.push({ dir, reason: 'incomplete-pull' });
            continue;
          }
          // Pull: planned without a hash; nothing it does reads one.
          if (options.walkCreates === false) {
            planned.push(dir);
            continue;
          }
          // Fail closed, as planPush did when it hashed created parts: a plan
          // with an unreadable directory has no real content hash to carry.
          let walked: Awaited<ReturnType<typeof hashUploadTree>>;
          try {
            walked = await hashUploadTree(path.resolve(workspaceRoot, key), createExcludes, follow);
          } catch (err) {
            throw new Error(
              `Cannot compute push preconditions: failed to hash directory "${key}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          if (walked.refusal !== undefined) {
            blocked.push(symlinkBlock(dir, walked.refusal));
            continue;
          }
          createHashes[dir] = walked.hash;
          if (walked.followed.length > 0) { createFollowed[dir] = walked.followed; }
          planned.push(dir);
        }
        // On create every other directory is planned, so the guard applies here
        // too. The template is never evidence: it may live in another course.
        const { changedDirs: createDirs, refusal } = await guardAsnlib(
          guard,
          planned,
          blocked,
          () => firstConfiguredPart(courseAssignments),
          path.join(configAssignment.path, part.path, 'asnlib'),
        );
        // No part ID exists yet: the configured architecture, else the guess,
        // and never a listing (the resolver lists nothing without IDs).
        const createLayout = layoutCheck !== undefined
          ? await layoutCheck.resolver.resolve({
            configArchitecture: config.vocareum.architecture,
            labtype: part.settings?.labtype,
            label: path.join(configAssignment.path, part.path),
          })
          : undefined;
        // A refused asnlib's hash must not travel with the plan.
        const createDirHashes = Object.fromEntries(
          Object.entries(createHashes).filter(([dir]) => createDirs.includes(dir as DirectoryType)),
        );
        const createFollowedLinks = followedFor(createDirs, createFollowed);
        partActions.push({
          type: 'create',
          part,
          contentChanged: createDirs.length > 0,
          changedDirectories: createDirs,
          ...(Object.keys(createDirHashes).length > 0 ? { dirHashes: createDirHashes } : {}),
          ...(createFollowedLinks !== undefined ? { followedLinks: createFollowedLinks } : {}),
          ...(blocked.length > 0 ? { blockedDirectories: blocked } : {}),
          ...(refusal !== undefined ? { asnlibRefusal: refusal } : {}),
          ...(createLayout !== undefined
            ? { apiArchitecture: createLayout.architecture, layoutSource: createLayout.source }
            : {}),
          // The part does not exist yet, so the hidden-files guard cannot read
          // it now: execution runs it after the copy, before each upload (U7).
          ...(layoutCheck !== undefined && createDirs.length > 0
            ? { guardAfterCreate: [...createDirs].sort() }
            : {}),
        });
      }
    }

    // Determine aggregate assignment action
    // If any part needs update, assignment needs 'update' (conceptually, though API calls are per part)
    // If we are creating, type is create.

    // If we are strictly updating metadata (name, description), checks would go here.
    // For now, assume metadata matches or we enable metadata updates implicitly.

    const resolvedTemplate = resolveTemplate(configAssignment, config);
    assignments.push({
      type: assignmentActionType,
      assignment: configAssignment,
      parts: partActions,
      willCreate: assignmentActionType === 'create',
      templateId: resolvedTemplate?.id,
      templateCourseId: resolvedTemplate?.courseId,
      idDiscoveredByName,
      partIdsDiscovered,
      assignmentMetadataChanged,
      remotePeerReviewToggle,
      reason: assignmentReason,
    });
  }

  // 4. Identify Orphans (excluding those in excluded_assignments)
  for (const [id, assignment] of remoteAssignmentMap) {
    if (!excludedAssignments.has(id)) {
      orphanedInVocareum.push({
        type: 'assignment',
        id,
        name: assignment.name,
        message: 'Exists in Vocareum but not in local configuration'
      });
    }
  }

  // 5. Calculate Summary
  const summary = {
    coursesToUpdate: courseAction.type === 'update' ? 1 : 0,
    assignmentsToCreate: assignments.filter(a => a.type === 'create').length,
    assignmentsToUpdate: assignments.filter(
      (a) => a.type === 'update' && (a.parts.some(p => p.type !== 'skip') || a.assignmentMetadataChanged === true)
    ).length,
    assignmentsWithDiscoveredIds: assignments.filter(a => a.idDiscoveredByName === true).length,
    assignmentsToSkip: assignments.filter(a => a.type === 'skip' || (a.type === 'update' && a.parts.every(p => p.type === 'skip'))).length,
    partsToCreate: assignments.reduce((sum, a) => sum + (a.willCreate === true ? a.parts.length : 0), 0),
    partsToUpdate: assignments.reduce((sum, a) => sum + a.parts.filter(p => a.willCreate !== true && p.type === 'update').length, 0),
    estimatedApiCalls: 0
  };

  // Rough estimate
  summary.estimatedApiCalls =
    summary.coursesToUpdate * 1 + // Course metadata update
    summary.assignmentsToCreate * (1 + 1) + // Copy + Update Config (approx)
    summary.partsToUpdate * 1; // Uploads handle concurrency but still calls

  return {
    config,
    course: courseAction,
    assignments,
    summary,
    orphanedInVocareum,
    staleInConfig
  };
}

interface ResolvedTemplate {
  id: string;
  courseId: string;
}

function resolveTemplate(assignment: Assignment, config: Config): ResolvedTemplate | undefined {
  const defaultCourseId = config.vocareum.course_id;

  // 1. Per-assignment override takes precedence
  if (assignment.template_assignment_id !== undefined && assignment.template_assignment_id !== '') {
    // Check if this ID corresponds to a named template (to get its course_id)
    const templates = config.vocareum.templates ?? [];
    const matchingTemplate = templates.find(t => t.id === assignment.template_assignment_id);
    return {
      id: assignment.template_assignment_id,
      courseId: matchingTemplate?.course_id ?? defaultCourseId,
    };
  }

  // 2. Named templates array (preferred)
  const templates = config.vocareum.templates ?? [];
  if (templates.length > 0) {
    return {
      id: templates[0].id,
      courseId: templates[0].course_id,
    };
  }

  // 3. Legacy: template_assignment_ids array (assumes same course)
  const templateIds = config.vocareum.template_assignment_ids ?? [];
  if (templateIds.length > 0) {
    return {
      id: templateIds[0],
      courseId: defaultCourseId,
    };
  }

  // 4. Legacy: single template_assignment_id (assumes same course)
  if (config.vocareum.template_assignment_id) {
    return {
      id: config.vocareum.template_assignment_id,
      courseId: defaultCourseId,
    };
  }

  return undefined;
}

/**
 * Check if two values are meaningfully different (treating null and undefined as equivalent)
 */
function settingsDiffer(local: unknown, remote: unknown): boolean {
  // Treat null and undefined as equivalent
  const localNorm = local === null ? undefined : local;
  const remoteNorm = remote === null ? undefined : remote;

  // Handle string/number comparison (API returns strings for some numbers)
  if (typeof localNorm === 'number' && typeof remoteNorm === 'string') {
    return localNorm !== parseInt(remoteNorm, 10);
  }
  if (typeof localNorm === 'string' && typeof remoteNorm === 'number') {
    return parseInt(localNorm, 10) !== remoteNorm;
  }

  return localNorm !== remoteNorm;
}

/**
 * Detect if assignment settings have changed between config and remote
 *
 * Writable fields are based on the draft OpenAPI contract plus live probes.
 * Non-schema/create-only fields may be preserved under _observed_settings but
 * should not trigger push updates.
 */
/** @internal Exported for testing */
export function detectAssignmentSettingsChanged(
  configAssignment: Assignment,
  remoteAssignment: VocareumAssignmentResponse
): boolean {
  // Check name
  if (configAssignment.name !== remoteAssignment.name) { return true; }

  const s = configAssignment.settings;
  if (!s) { return false; }

  // Helper to check if a setting has a real value (not null/undefined)
  const hasValue = (v: unknown): boolean => v !== undefined && v !== null;

  // Boolean settings
  if (hasValue(s.nosubmit) && settingsDiffer(s.nosubmit, remoteAssignment.nosubmit)) { return true; }
  if (hasValue(s.publish) && settingsDiffer(s.publish, remoteAssignment.publish)) { return true; }
  if (hasValue(s.publish_grades) && settingsDiffer(s.publish_grades, remoteAssignment.publish_grades ?? remoteAssignment.gradespublished)) { return true; }
  if (hasValue(s.auto_submit) && settingsDiffer(s.auto_submit, remoteAssignment.auto_submit)) { return true; }
  if (hasValue(s.grading_on_submit) && settingsDiffer(s.grading_on_submit, remoteAssignment.grading_on_submit)) { return true; }
  if (hasValue(s.noworkarea) && settingsDiffer(s.noworkarea, remoteAssignment.noworkarea)) { return true; }
  if (hasValue(s.show_end_exam_button) && settingsDiffer(s.show_end_exam_button, remoteAssignment.show_end_exam_button)) { return true; }
  if (hasValue(s.lti_on) && settingsDiffer(s.lti_on, remoteAssignment.lti_on)) { return true; }
  if (hasValue(s.anonymous_grading) && remoteAssignment.anonymous_grading !== undefined && settingsDiffer(s.anonymous_grading, remoteAssignment.anonymous_grading)) { return true; }
  if (hasValue(s.live_code_comments) && remoteAssignment.live_code_comments !== undefined && settingsDiffer(s.live_code_comments, remoteAssignment.live_code_comments)) { return true; }

  // String/enum settings
  if (hasValue(s.exam_mode) && remoteAssignment.exam_mode !== undefined && settingsDiffer(s.exam_mode, remoteAssignment.exam_mode)) { return true; }
  if (hasValue(s.grading_visibility) && remoteAssignment.grading_visibility !== undefined && settingsDiffer(s.grading_visibility, remoteAssignment.grading_visibility)) { return true; }

  // Number settings
  if (hasValue(s.exam_duration) && remoteAssignment.exam_duration !== undefined && settingsDiffer(s.exam_duration, remoteAssignment.exam_duration)) { return true; }
  if (hasValue(s.num_attempts) && remoteAssignment.num_attempts !== undefined && settingsDiffer(s.num_attempts, remoteAssignment.num_attempts)) { return true; }

  // Peer review (field report #5). Compare what push would SEND (see
  // peerReviewPayload: off-toggle dependents as false, null dates as clears)
  // with the remote run through the same mapper pull uses, so case, numeric
  // strings and "1"/"0" flags compare like for like. A key the server does not
  // return (or returns in a form the mapper cannot read) is not drift — older
  // tenants or plans may not expose peer review at all.
  const remotePeer: Record<string, unknown> = {};
  mapPeerReviewSettings(remoteAssignment, remotePeer);
  const remoteToggle = typeof remotePeer.peer_review_toggle === 'boolean' ? remotePeer.peer_review_toggle : undefined;
  for (const [key, local] of Object.entries(peerReviewPayload(s, { remoteToggle }))) {
    if (remotePeer[key] !== undefined && !deepEqual(local, remotePeer[key])) { return true; }
  }

  return false;
}

/**
 * Detect if part settings have changed between config and remote
 *
 * Writable fields are based on the draft OpenAPI contract plus live probes:
 * - name, submission_filters, session_length, monthly_dollar, monthly_time, total_time, total_dollar
 * - late_penalty_percent, late_penalty_percent_rule, deadlinedate, endlab
 * - labtype, container_image, number_of_submissions, lab_interface, databricks_maxusers, tags
 *
 * Conditional fields (require org permissions):
 * - cloud_labs, instant_aws_access
 *
 * Accepted-unverified fields are written when payloads are sent, but absent
 * readback is not treated as drift.
 */
/** @internal Exported for testing */
export function detectPartSettingsChanged(
  configPart: Part,
  remotePart?: VocareumPartResponse,
  options: { ignoreCleanupTime?: boolean } = {}
): boolean {
  if (!remotePart) { return false; }

  const configName = configPart.name;
  if (configName !== undefined && configName !== null && configName !== remotePart.name) { return true; }

  const s = configPart.settings;
  if (!s) { return false; }

  // cloud_labs and instant_aws_access may fail if org doesn't have cloud permissions
  if (s.cloud_labs !== undefined && s.cloud_labs !== null && settingsDiffer(s.cloud_labs, remotePart.cloud_labs)) { return true; }
  if (s.instant_aws_access !== undefined && s.instant_aws_access !== null && settingsDiffer(s.instant_aws_access, remotePart.instant_aws_access)) { return true; }
  if (s.session_length !== undefined && s.session_length !== null && settingsDiffer(s.session_length, remotePart.session_length)) { return true; }
  if (s.monthly_dollar !== undefined && s.monthly_dollar !== null && settingsDiffer(s.monthly_dollar, remotePart.monthly_dollar)) { return true; }
  if (s.monthly_time !== undefined && s.monthly_time !== null && settingsDiffer(s.monthly_time, remotePart.monthly_time)) { return true; }
  if (s.total_time !== undefined && s.total_time !== null && settingsDiffer(s.total_time, remotePart.total_time)) { return true; }
  if (s.total_dollar !== undefined && s.total_dollar !== null && settingsDiffer(s.total_dollar, remotePart.total_dollar)) { return true; }

  // Accepted-unverified fields: compare only when the API echoes a value.
  if (s.late_penalty_percent !== undefined && s.late_penalty_percent !== null && remotePart.late_penalty_percent !== undefined && settingsDiffer(s.late_penalty_percent, remotePart.late_penalty_percent)) { return true; }
  if (s.late_penalty_percent_rule !== undefined && s.late_penalty_percent_rule !== null && remotePart.late_penalty_percent_rule !== undefined && settingsDiffer(s.late_penalty_percent_rule, remotePart.late_penalty_percent_rule)) { return true; }
  if (s.deadlinedate !== undefined && s.deadlinedate !== null && remotePart.deadlinedate !== undefined && settingsDiffer(s.deadlinedate, remotePart.deadlinedate)) { return true; }

  // Lab settings
  if (s.endlab !== undefined && s.endlab !== null && remotePart.endlab !== undefined && settingsDiffer(s.endlab, remotePart.endlab)) { return true; }
  if (s.labtype !== undefined && s.labtype !== null && settingsDiffer(s.labtype, remotePart.labtype)) { return true; }
  if (s.container_image !== undefined && s.container_image !== null && settingsDiffer(s.container_image, remotePart.container_image)) { return true; }
  if (s.number_of_submissions !== undefined && s.number_of_submissions !== null && remotePart.number_of_submissions !== undefined && settingsDiffer(s.number_of_submissions, remotePart.number_of_submissions)) { return true; }
  if (s.databricks_maxusers !== undefined && s.databricks_maxusers !== null && settingsDiffer(s.databricks_maxusers, remotePart.databricks_maxusers)) { return true; }
  // cleanup_time: whole numbers, so compare numerically (the API echoes a string).
  // A value Vocareum ignored (Standard labs read back 0) is handled by the
  // caller against the last push, not here.
  if (options.ignoreCleanupTime !== true && cleanupTimeDiffers(configPart, remotePart)) { return true; }

  // Compare submission filters (normalize both to object format)
  if (s.submission_filters !== undefined && s.submission_filters !== null) {
    const localFilters = normalizeSubmissionFilters(s.submission_filters);
    const remoteFilters = normalizeSubmissionFilters(remotePart.submission_filters);
    if (!remoteFilters) { return true; } // Config defines filters but remote has none
    if (!deepEqual(localFilters?.include ?? [], remoteFilters.include ?? [])) { return true; }
    if (!deepEqual(localFilters?.exclude ?? [], remoteFilters.exclude ?? [])) { return true; }
    if (!deepEqual(localFilters?.list ?? [], remoteFilters.list ?? [])) { return true; }
  }

  // Compare lab_interface
  if (s.lab_interface !== undefined) {
    if (remotePart.lab_interface !== undefined && !deepEqual(s.lab_interface, remotePart.lab_interface)) { return true; }
  }

  // Compare tags (API returns object, config may have array or object)
  if (s.tags !== undefined) {
    if (!deepEqual(s.tags, remotePart.tags ?? {})) { return true; }
  }

  return false;
}

/**
 * Display reconciliation plan to console
 *
 * @param plan - Plan to display
 * @param events - Optional EventSink (defaults to LoggerEventSink)
 */
export function displayPlan(plan: ReconciliationPlan, events: EventSink = new LoggerEventSink()): void {
  events.emit({ level: 'info', message: 'Reconciliation Plan:' });
  events.emit({ level: 'plain', message: `To Create: ${plan.summary.assignmentsToCreate} assignments` });
  events.emit({ level: 'plain', message: `To Update: ${plan.summary.assignmentsToUpdate} assignments` });
  events.emit({ level: 'plain', message: `To Skip:   ${plan.summary.assignmentsToSkip} assignments` });
  if (plan.summary.coursesToUpdate > 0) {
    events.emit({ level: 'plain', message: 'Course:    metadata update required' });
  }
  if (plan.summary.assignmentsWithDiscoveredIds > 0) {
    events.emit({ level: 'plain', message: `ID Sync:   ${plan.summary.assignmentsWithDiscoveredIds} assignment IDs discovered by name` });
  }
  events.emit({ level: 'plain', message: `Orphaned:  ${plan.orphanedInVocareum.length} in Vocareum` });

  if (plan.summary.assignmentsToCreate > 0) {
    events.emit({ level: 'newline' });
    events.emit({ level: 'info', message: 'Assignments to Create:' });
    plan.assignments.filter(a => a.type === 'create').forEach(a => {
      events.emit({ level: 'plain', message: `  + ${a.assignment.name} (from template)` });
      a.parts.forEach(p => {
        if ((p.guardAfterCreate?.length ?? 0) > 0) {
          events.emit({
            level: 'plain',
            message: `    - Part ${p.part.name ?? p.part.path}: guard after creation: ${(p.guardAfterCreate ?? []).join(', ')}`,
          });
        }
      });
    });
  }

  if (plan.summary.assignmentsToUpdate > 0) {
    events.emit({ level: 'newline' });
    events.emit({ level: 'info', message: 'Assignments to Update:' });
    plan.assignments.filter(a => a.type === 'update' && a.parts.some(p => p.type !== 'skip')).forEach(a => {
      events.emit({ level: 'plain', message: `  * ${a.assignment.name}` });
      a.parts.filter(p => p.type === 'update').forEach(p => {
        events.emit({ level: 'plain', message: `    - Part ${p.part.name ?? p.part.path}: ${p.reason}` });
      });
    });
  }

  if (plan.orphanedInVocareum.length > 0) {
    events.emit({ level: 'newline' });
    events.emit({ level: 'warn', message: 'Orphaned Assignments in Vocareum:' });
    plan.orphanedInVocareum.forEach(o => {
      events.emit({ level: 'plain', message: `  ? ${o.name} (${o.id})` });
    });
  }
}
