/**
 * Pull Service
 *
 * Service layer for the pull command. Contains inspectPull and applyPull,
 * which detect sync issues and apply resolutions respectively.
 *
 * IMPORTANT: This file MUST NOT import logger. All output goes through EventSink.
 */

import * as path from 'path';
import { promises as fsPromises, type Dirent } from 'fs';
import {
  assertConfinedToWorkspace,
  INCOMPLETE_PULL_MARKER,
  publishExcludePatterns,
  pullZipFor,
  userExcludePatterns,
  excludePatternDiagnostics,
} from '../local-scan';
import { reconcile } from '../reconciler';
import { getAssignment } from '../../api/assignments';
import { listParts, getPart } from '../../api/parts';
import { downloadContent, listDirectoryBounded, type DownloadFailure } from '../../api/content';
import {
  pathExists,
  ensureDirectory,
  writeFile,
  writeFileUnderBase,
  calculateDirectoryHash,
  hashFileMap,
  validatePath,
  readDirectory,
  compileExcludedPathMatcher,
} from '../../utils/files';
import { listUploadTree, resolveFollowableLink, SymlinkRefusedError, type FollowOptions, type UploadTreeEntry } from '../../utils/upload-tree';
import { hasDotSegment } from '../../utils/dot-paths';
import { isPathConfinedToBase, resolvesToHiddenTarget } from '../../utils/path-security';
import { getCommitSha, getGitUserName } from '../../utils/git';
import type { PublishHistory, HistoryFailedEntity } from '../../types/config';
import { mapAssignmentSettings, mapPartSettings } from '../../utils/settings';
import { UnknownFieldReporter } from '../../utils/unknown-field-reporter';
import {
  normalizeSubmissionFilters,
  DEFAULT_PART_DIRECTORIES,
} from '../../types/config';
import type { Assignment, Config, Part, DirectoryType, AssignmentSettings, PartSettings, SubmissionFilters, Rubric } from '../../types/config';
import type { OrphanedEntity, StaleAssignment } from '../../types/state';
import type { FileMap } from '../../types/api';
import type { EventSink } from './event-sink';
import type { VocareumClient } from '../../api/client';
import type { LockedSession } from '../session';
import type { PullContext } from './context';
import type { PullRequest } from './types';
import {
  OBSERVED_ASSIGNMENT_SETTING_KEYS,
  OBSERVED_PART_SETTING_KEYS,
  PEER_REVIEW_SETTING_KEYS,
} from '../../utils/known-settings';
import {
  shouldSyncAssignmentSettings,
  shouldSyncPartSettings,
  shouldSyncRubrics,
} from '../../utils/settings-sync';
import { rubricsEqual, describeRubricChanges, type RubricChangeSummary } from '../../utils/rubrics';
import { UsageError } from '../../utils/command-failure';
import { createRubricFetcher, type RubricFetcher } from './rubric-fetcher';
import { warnEvent, type WarnFn } from '../diagnostics';
import type { PullZipSettings } from '../../utils/zip-switches';
import { pullSourceFor, type ContentSource, type LayoutSource, type ProvenanceLayout } from '../provenance';
import {
  absentCountsAsEmpty,
  createPartLayoutResolver,
  emitLayoutUnproven,
  layoutDirectories,
  type PartLayout,
  type PartLayoutResolver,
} from '../part-layout';

// ── Re-exported helpers (used by pull.ts resolver) ──────────────────────────

/**
 * Choose a directory name for a part within a multi-part assignment.
 */
export function resolvePartPath(
  partName: string,
  index: number,
  totalParts: number,
  taken: Set<string>
): string {
  if (totalParts === 1) { return '.'; }

  const slug = slugify(partName);
  if (slug.length > 0 && !taken.has(slug)) {
    taken.add(slug);
    return slug;
  }

  let candidate = `part${index + 1}`;
  let suffix = 1;
  while (taken.has(candidate)) {
    suffix += 1;
    candidate = `part${index + 1}-${suffix}`;
  }
  taken.add(candidate);
  return candidate;
}

/**
 * What a pull reads for a part: the configured directories (or the layout's
 * default set) through the part layout's API architecture.
 *
 * @param layout - The part's resolved layout.
 * @param configuredDirectories - The part's `directories`, when set.
 */
export function getDownloadPlan(
  layout: PartLayout,
  configuredDirectories?: DirectoryType[]
): { directories: DirectoryType[]; architecture: 'elite' | 'container'; layoutSource: LayoutSource } {
  return {
    directories: configuredDirectories ?? layout.defaultDirectories,
    architecture: layout.architecture,
    layoutSource: layout.source,
  };
}

/**
 * Directories the API reported absent that do not count as empty (spec
 * "Absent is empty only on a proven layout"): every absent one under an
 * `unproven` or `config` layout, and one a proven layout lacks. Pull never
 * reads, diffs, scaffolds or hashes them.
 *
 * @param layout - The part's resolved layout.
 * @param absent - The directories `downloadContent` reported absent.
 */
export function unreadDirectories(layout: PartLayout, absent: readonly DirectoryType[]): DirectoryType[] {
  return [...new Set(absent)].filter((dir) => !absentCountsAsEmpty(layout, dir));
}

/** The one import failure recorded for an unread directory. */
const UNREAD_IMPORT_REASON = 'Vocareum reports this directory absent; it was not read';

/** The import miss recorded for a file skipped at write time because a
 *  symlink makes it resolve into a dot-named path (P2). */
const HIDDEN_TARGET_IMPORT_REASON = 'a symlink makes it resolve into a dot-named path; it was not written';

/** The drift check's skip reason for an unread directory. */
function unreadDriftReason(dir: DirectoryType): string {
  return `Vocareum reports ${dir}/ absent for this part; it was not read, and nothing local was changed`;
}

/**
 * What one directory's pull read proves, for the `content_source` written
 * beside the value a pull stores (spec writer table, pull/import rows).
 */
export interface DirectoryRead {
  layout: ProvenanceLayout;
  /** Unfiltered, complete, read from the disk (zip, no `?filename=` bytes). */
  cleanDiskRead: boolean;
  /** `hashFileMap` of what the read returned for the directory. */
  readHash: string;
}

/**
 * Each read directory's provenance facts. A directory is a clean disk read
 * only when the read had no exclude patterns and the zip on, no file of it
 * came from `?filename=`, nothing in it failed or was omitted locally, and it
 * was not unread.
 */
function directoryReads(args: {
  layout: PartLayout;
  directories: readonly DirectoryType[];
  files: FileMap;
  managedLinks: readonly string[];
  failures: readonly DownloadFailure[];
  walkFetched: ReadonlySet<DirectoryType>;
  unread: ReadonlySet<DirectoryType>;
  omitted?: ReadonlySet<string>;
  unfilteredZip: boolean;
}): Map<DirectoryType, DirectoryRead> {
  const reads = new Map<DirectoryType, DirectoryRead>();
  const layout: ProvenanceLayout = { source: args.layout.source, architecture: args.layout.architecture };
  for (const dir of args.directories) {
    if (args.unread.has(dir)) { continue; }
    const prefix = `${dir}/`;
    // Null prototype, as on the upload path: a `__proto__` key stays a file.
    const relative: FileMap = Object.create(null) as FileMap;
    for (const [key, bytes] of Object.entries(args.files)) {
      if (!key.startsWith(prefix) || managedLinkCovering(key, args.managedLinks) !== undefined) { continue; }
      relative[key.slice(prefix.length)] = bytes;
    }
    const failed = args.failures.some((f) => f.path === dir || f.path.startsWith(prefix));
    reads.set(dir, {
      layout,
      cleanDiskRead: args.unfilteredZip && !failed && !args.walkFetched.has(dir) && !(args.omitted?.has(dir) ?? false),
      readHash: hashFileMap(relative),
    });
  }
  return reads;
}

/** The source write for a stored value: the read's architecture, or `null` (delete). */
function sourceWriteFor(read: DirectoryRead | undefined, storedValue: string): ContentSource | null {
  if (read === undefined) { return null; }
  return pullSourceFor({ layout: read.layout, cleanDiskRead: read.cleanDiskRead, readHash: read.readHash, storedValue }) ?? null;
}

/**
 * The run's resolver: the command's, shared by inspection and apply, or a
 * run-local one over the context's client.
 */
function layoutResolverFor(ctx: PullContext): PartLayoutResolver {
  const courseId = ctx.effectiveConfig.vocareum.course_id;
  return ctx.partLayouts ?? createPartLayoutResolver(
    (a, p) => listDirectoryBounded(ctx.client, courseId, a, p, '/', { remaining: 1000 }),
  );
}

/**
 * `layout_unproven` is once per run (spec "Diagnostics and messages"): the
 * command emits it after apply from the resolver it shares with inspection and
 * apply. A service run without the command's resolver owns its listings, so it
 * reports its own unproven parts.
 */
function emitOwnLayoutUnproven(ctx: PullContext, resolver: PartLayoutResolver): void {
  if (ctx.partLayouts === undefined) { emitLayoutUnproven(ctx.events, resolver); }
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/--+/g, '-');
}

export async function getUniqueDirectoryName(basePath: string, desiredName: string): Promise<string> {
  let name = desiredName;
  let suffix = 1;

  while (await pathExists(path.join(basePath, name))) {
    suffix++;
    name = `${desiredName}-${suffix}`;
  }

  return name;
}

export async function findExistingImportTarget(
  basePath: string,
  slug: string,
  maxSuffix: number = 100
): Promise<string | null> {
  const candidates: string[] = [slug];
  for (let i = 2; i <= maxSuffix; i++) {
    candidates.push(`${slug}-${i}`);
  }

  for (const name of candidates) {
    const dirPath = path.join(basePath, name);
    if (!(await pathExists(dirPath))) { continue; }
    const files = await readDirectory(dirPath, ['.gitkeep', '**/.gitkeep']);
    if (Object.keys(files).length > 0) {
      return name;
    }
  }

  return null;
}

export function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) { return true; }
  if (a === undefined || b === undefined) { return false; }
  if (typeof a === 'number' && typeof b === 'string') {
    return a === parseInt(b, 10);
  }
  if (typeof a === 'string' && typeof b === 'number') {
    return parseInt(a, 10) === b;
  }
  if (typeof a !== typeof b) { return false; }
  if (typeof a === 'object' && a !== null && b !== null) {
    if (Array.isArray(a) && Array.isArray(b)) {
      return a.length === b.length && a.every((v, i) => valuesEqual(v, (b as unknown[])[i]));
    }
    if (Array.isArray(a) !== Array.isArray(b)) { return false; }
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    if (aKeys.length !== bKeys.length || !aKeys.every((k, i) => k === bKeys[i])) { return false; }
    return aKeys.every((k) => valuesEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

export function validatePullContentFlags(opts: {
  content?: boolean;
  assignment?: string[];
  part?: string[];
}): void {
  const assignmentSel = opts.assignment ?? [];
  const partSel = opts.part ?? [];
  if (!opts.content && (assignmentSel.length > 0 || partSel.length > 0)) {
    throw new UsageError('--assignment/--part only apply with --content. Add --content or remove the selectors.');
  }
  if (partSel.length > 0 && assignmentSel.length === 0) {
    throw new UsageError('--part requires --assignment (part selectors are not unique across a course).');
  }
  if (partSel.length > 0 && assignmentSel.length > 1) {
    throw new UsageError('--part requires exactly one --assignment (part selectors are not unique across assignments).');
  }
}

export function scopeAssignmentsForContent(
  assignments: Assignment[],
  assignmentSelectors: string[],
  partSelectors: string[],
): { assignments: Assignment[]; partIds: Set<string> | undefined } {
  if (assignmentSelectors.length === 0) {
    return { assignments, partIds: undefined };
  }
  const selected: Assignment[] = [];
  for (const sel of assignmentSelectors) {
    const match = assignments.find((a) => a.name === sel || a.assignment_id === sel);
    if (!match) {
      const valid = assignments.map((a) => `${a.name} (${a.assignment_id ?? 'no id'})`).join(', ');
      throw new UsageError(`Unknown --assignment "${sel}". Valid choices: ${valid || '(none)'}.`);
    }
    if (!selected.includes(match)) { selected.push(match); }
  }
  if (partSelectors.length === 0) {
    return { assignments: selected, partIds: undefined };
  }
  const target = selected[0];
  const validPartIds = new Set((target.parts ?? []).map((p) => p.part_id).filter((id): id is string => id !== null && id !== undefined));
  for (const p of partSelectors) {
    if (!validPartIds.has(p)) {
      const valid = [...validPartIds].join(', ');
      throw new UsageError(`Unknown --part "${p}" in assignment "${target.name}". Valid parts: ${valid || '(none)'}.`);
    }
  }
  return { assignments: selected, partIds: new Set(partSelectors) };
}

// ── Internal interfaces ──────────────────────────────────────────────────────

/** Result from importing an assignment, includes content state for history tracking */
export interface ImportResult {
  assignment: Assignment;
  contentState: Record<string, string>;
  /** Remote entries that could not be downloaded, as workspace-relative paths.
   *  Non-empty means the import is INCOMPLETE and must not be reported as a
   *  success; each directory containing one is recorded with
   *  INCOMPLETE_PULL_MARKER instead of a hash, so push refuses it. */
  missingFiles: DownloadFailure[];
  /** `content_source` writes for every `contentState` key: an architecture, or `null` (delete). */
  sourceWrites: Map<string, ContentSource | null>;
}

/** An assignment whose content drift check could not finish. */
export interface ContentDriftSkip {
  assignmentName: string;
  reason: string;
}

/**
 * A directory the content drift check proved complete and identical to
 * Vocareum, whose stored `content_state` value differs from its current local
 * hash. Apply rewrites only that value (never a file), so the next push does
 * not re-upload unchanged content with `reset: 1` — which would wipe what an
 * exclude pattern keeps out, such as a venv that lives only on Vocareum.
 */
export interface HashRefresh {
  assignmentName: string;
  /** The `content_state` key: `path.join(localBasePath, dir)`, workspace-relative. */
  stateKey: string;
  /** Absolute local directory; re-hashed at apply time. Never serialized. */
  directoryAbs: string;
  /** Exclusion-aware local hash of the content the check compared. */
  hash: string;
  /** Workspace-relative assignment path, so the apply-time rehash judges links as the check did. */
  assignmentPath?: string;
  /** What the check's read of the directory proves, for its `content_source`. Never serialized. */
  read?: DirectoryRead;
}

/** Represents a single setting that differs between local and remote */
interface SettingDiff {
  key: string;
  localValue: unknown;
  remoteValue: unknown;
}

/** Rubric differences for a part. Read-only: remote always wins on pull. */
export interface RubricsDrift {
  local: Rubric[];
  remote: Rubric[];
  /** Name-keyed breakdown, for display only — nothing acts on it. */
  changes: RubricChangeSummary;
}

/** Represents settings drift for a part */
export interface PartSettingsDrift {
  partId: string;
  partName: string;
  partPath: string;
  diffs: SettingDiff[];
  remoteSettings: NonNullable<PartSettings>;
  unknownsChanged: boolean;
  observedChanged: boolean;
  /** Present only when the part's rubrics differ from config. */
  rubricsDrift?: RubricsDrift;
}

/** Represents settings drift for an assignment */
export interface AssignmentSettingsDrift {
  assignmentId: string;
  assignmentName: string;
  assignmentPath: string;
  assignmentDiffs: SettingDiff[];
  remoteAssignmentSettings: NonNullable<AssignmentSettings>;
  partsDrift: PartSettingsDrift[];
  unknownsChanged: boolean;
  observedChanged: boolean;
}

/** Represents a file that differs between local and remote */
interface FileDiff {
  filePath: string;
  status: 'modified' | 'added' | 'deleted';
}

/** Represents content drift for a part */
export interface PartContentDrift {
  partId: string;
  partName: string;
  partPath: string;
  fileDiffs: FileDiff[];
  remoteFiles: FileMap;
  /** Configured directories for the part; scaffolded (with .gitkeep when empty) on apply. */
  directories: DirectoryType[];
  /** Directories an earlier pull left incomplete (INCOMPLETE_PULL_MARKER). This
   *  complete check covered them, so pulling records a real hash and lifts
   *  push's block — even when no file differs. */
  incompleteDirectories?: DirectoryType[];
  /** Marked directories this check could NOT complete (a remote file could not
   *  be written locally). Their marker is kept: never hashed on apply. */
  stillIncompleteDirectories?: DirectoryType[];
  /** Paths this check could not compare or write because a symlink resolves
   *  them into a dot path (P2). Their directories stay unsynced: apply counts
   *  them as not written, keeps the stored hash and records a failure, the
   *  same as a write-time skip. */
  hiddenTargetSkipped?: string[];
  /** Paths this check skipped for another reason: a symlink out of the part
   *  (`escapes_part`, dangling links included), a local symlink whose content
   *  differs from the remote file (`local_symlink`), or a local subdirectory
   *  it could not read. A directory holding one is not proven to match
   *  Vocareum, so apply never stores a new hash for it (#30). A skip alone
   *  does not make the run partial; a directory that also has changes to
   *  pull records a failure instead of a hash. */
  unsyncedSkips?: UnsyncedSkip[];
  /** What the check's read of each directory proves, for the `content_source`
   *  apply writes beside a hash. Never serialized. */
  directoryReads?: Partial<Record<DirectoryType, DirectoryRead>>;
  /** State keys of directories holding a local file link that does not follow
   *  or whose target differs from Vocareum's file (#34 D6), and that have a
   *  stored `content_source`. Apply drops each source whatever the user
   *  chooses, so the next push verifies Vocareum's copy before replacing it.
   *  A part with only these still reaches apply, without a prompt. Never
   *  serialized. */
  trustDrops?: string[];
}

/** A path a content-drift check skipped, and why (see `unsyncedSkips`). */
export interface UnsyncedSkip {
  path: string;
  reason: 'escapes_part' | 'local_symlink' | 'unreadable';
  /** A Vocareum file at this path was not written (counted in `filesNotWritten`);
   *  false for a local-only path the walk could not follow or read. */
  remote: boolean;
}

/** Represents content drift for an assignment */
export interface AssignmentContentDrift {
  assignmentId: string;
  assignmentName: string;
  assignmentPath: string;
  partsDrift: PartContentDrift[];
}

// ── Public types ─────────────────────────────────────────────────────────────

export type OrphanAction = 'import' | 'exclude' | 'skip';
export type StaleAction = 'exclude' | 'remove' | 'reset' | 'skip';
export type SettingsDriftAction = 'pull' | 'keep' | 'skip';
export type ContentDriftAction = 'pull' | 'keep' | 'skip';

export interface PullIssueOrphan {
  kind: 'orphan';
  orphan: OrphanedEntity;
  index: number;
  total: number;
}

export interface PullIssueStale {
  kind: 'stale';
  stale: StaleAssignment;
  index: number;
  total: number;
}

export interface PullIssueSettingsDrift {
  kind: 'settings-drift';
  drift: AssignmentSettingsDrift;
  index: number;
  total: number;
}

export interface PullIssueContentDrift {
  kind: 'content-drift';
  drift: AssignmentContentDrift;
  index: number;
  total: number;
}

export type PullIssue = PullIssueOrphan | PullIssueStale | PullIssueSettingsDrift | PullIssueContentDrift;

export interface PullResolver {
  resolveOrphanAction(issue: PullIssueOrphan): Promise<OrphanAction>;
  resolveStaleAction(issue: PullIssueStale): Promise<StaleAction>;
  resolveSettingsDriftAction(issue: PullIssueSettingsDrift): Promise<SettingsDriftAction>;
  resolveContentDriftAction(issue: PullIssueContentDrift): Promise<ContentDriftAction>;
  resolveImportPath(issue: PullIssueOrphan, suggestedPath: string): Promise<string>;
}

export interface PullInspection {
  orphans: OrphanedEntity[];
  stale: StaleAssignment[];
  settingsDrift: AssignmentSettingsDrift[];
  contentDrift: AssignmentContentDrift[];
  /** Assignments whose content drift check was skipped. When non-empty the
   *  drift result is incomplete — never report it as "no sync issues". */
  contentDriftIncomplete?: ContentDriftSkip[];
  /** Assignments whose settings could not be read. When non-empty the
   *  settings drift result is incomplete — never report it as "no sync issues". */
  settingsDriftIncomplete?: ContentDriftSkip[];
  /** Directories verified identical whose stored hash is out of date. */
  hashRefresh?: HashRefresh[];
}

export interface PullResult {
  imported: number;
  excluded: number;
  skipped: number;
  removed: number;
  reset: number;
  settingsPulled: number;
  contentPulled: number;
  /** Files that imports could not download (see ImportResult.missingFiles). */
  filesNotDownloaded: number;
  /** Directories imports did not read because Vocareum reports them absent
   *  (recorded as incomplete-pull). Not counted in `filesNotDownloaded`. */
  directoriesNotRead: number;
  /** Imports that threw (e.g. a download safety limit, an unlistable root
   *  directory) and were not saved. Distinct from `skipped`, which counts
   *  orphans the user chose not to import. */
  importsFailed: number;
  /** Directories whose stored hash was refreshed (no files written). */
  hashesRefreshed: number;
  /** Directories whose stored `content_source` a skipped file link dropped (#34 D6). */
  sourcesDropped: number;
  /** Files (import) and paths (content-drift apply) not written because of a
   *  symlink: one resolving into a dot-named path (P2), or, in a directory with
   *  other changes pulled, one escaping the part or differing from the remote
   *  file (#30). Their directories are not recorded as complete, and the run
   *  is partial. */
  filesNotWritten: number;
  /** Directories a content pull wrote into but left unsynced because a path
   *  in them was skipped (a symlink, or an unreadable subdirectory; #30).
   *  Their stored hash is not advanced, and the run is partial. */
  directoriesNotSynced: number;
}

// ── Private helpers ──────────────────────────────────────────────────────────

/** Cap on misses listed in one history entry; the rest are summarized. A
 *  limit-tripped pull can miss thousands, and the YAML must stay readable. */
const MAX_HISTORY_MISSES = 50;

function historyFailuresFor(misses: DownloadFailure[]): HistoryFailedEntity[] {
  const listed: HistoryFailedEntity[] = misses
    .slice(0, MAX_HISTORY_MISSES)
    .map(m => ({
      type: 'file',
      id: m.path,
      error: m.reason === HIDDEN_TARGET_IMPORT_REASON ? `not written: ${m.reason}` : `not downloaded: ${m.reason}`,
    }));
  if (misses.length > MAX_HISTORY_MISSES) {
    listed.push({
      type: 'file',
      id: `(${misses.length - MAX_HISTORY_MISSES} more)`,
      error: 'not downloaded; see the pull output for the full list',
    });
  }
  return listed;
}

function formatValue(value: unknown): string {
  if (value === undefined) { return '(not set)'; }
  if (value === null) { return 'null'; }
  switch (typeof value) {
    case 'object': return JSON.stringify(value);
    case 'symbol': return value.toString();
    case 'function': return `<function ${(value as { name?: string }).name || 'anonymous'}>`;
    case 'string': return value;
    case 'number':
    case 'bigint':
    case 'boolean': return value.toString();
    default: return '(unsupported value)';
  }
}

function hasObservedTopLevelSettings(
  settings: NonNullable<AssignmentSettings> | NonNullable<PartSettings> | undefined,
  observedKeys: ReadonlySet<string>
): boolean {
  if (!settings) { return false; }
  const record = settings as Record<string, unknown>;
  return [...observedKeys].some((key) => record[key] !== undefined);
}

function clearObservedTopLevelSettings(
  settings: Record<string, unknown>,
  observedKeys: ReadonlySet<string>
): void {
  for (const key of observedKeys) {
    delete settings[key];
  }
}

/**
 * Pull just mapped a remote value it cannot read for a KNOWN setting into
 * `_unknown_settings` (e.g. a newer reviewcalc enum). The remote value
 * supersedes the local typed copy, so drop that copy from the merge. Left in,
 * the next load's top-level-wins migration would delete the remote value and
 * keep the stale local one, and every pull would report the same drift again.
 *
 * @internal Exported for testing
 */
export function dropTypedCopiesOfUnreadableRemote(
  merged: Record<string, unknown>,
  remoteUnknown: Record<string, unknown> | undefined
): void {
  if (!remoteUnknown) { return; }
  for (const key of Object.keys(remoteUnknown)) {
    if (!key.startsWith('_')) { delete merged[key]; }
  }
}

/** @internal Exported for testing */
export function compareAssignmentSettings(
  localSettings: NonNullable<AssignmentSettings> | undefined,
  remoteSettings: NonNullable<AssignmentSettings>
): SettingDiff[] {
  const diffs: SettingDiff[] = [];
  const local: Record<string, unknown> = localSettings ?? {};
  const remote: Record<string, unknown> = remoteSettings;

  const keys = [
    'nosubmit', 'publish', 'publish_grades',
    'auto_submit', 'grading_on_submit', 'noworkarea',
    'exam_mode', 'exam_duration', 'num_attempts',
    'show_end_exam_button',
    'lti_on', 'anonymous_grading', 'grading_visibility',
    'live_code_comments',
    ...PEER_REVIEW_SETTING_KEYS,
  ];

  for (const key of keys) {
    const localVal = local[key];
    const remoteVal = remote[key];
    if (remoteVal !== undefined && !valuesEqual(localVal, remoteVal)) {
      diffs.push({ key, localValue: localVal, remoteValue: remoteVal });
    }
  }

  return diffs;
}

/** @internal Exported for testing */
export function comparePartSettings(
  localSettings: NonNullable<PartSettings> | undefined,
  remoteSettings: NonNullable<PartSettings>
): SettingDiff[] {
  const diffs: SettingDiff[] = [];
  const local: Record<string, unknown> = localSettings ?? {};
  const remote: Record<string, unknown> = remoteSettings;

  const keys = [
    'submission_filters', 'cloud_labs', 'instant_aws_access',
    'session_length', 'monthly_dollar', 'monthly_time', 'total_time', 'total_dollar',
    'endlab', 'labtype', 'container_image', 'lab_interface',
    'databricks_maxusers', 'tags', 'cleanup_time',
  ];

  for (const key of keys) {
    const localVal = local[key];
    const remoteVal = remote[key];

    if (key === 'submission_filters') {
      const normalizedLocal = normalizeSubmissionFilters(localVal as SubmissionFilters | null | undefined);
      const normalizedRemote = normalizeSubmissionFilters(remoteVal as SubmissionFilters | null | undefined);
      if (!valuesEqual(normalizedLocal, normalizedRemote)) {
        diffs.push({
          key,
          localValue: normalizedLocal,
          remoteValue: normalizedRemote,
        });
      }
      continue;
    }

    if (remoteVal !== undefined && !valuesEqual(localVal, remoteVal)) {
      diffs.push({ key, localValue: localVal, remoteValue: remoteVal });
    }
  }

  return diffs;
}

function detectDirectories(files: FileMap): DirectoryType[] {
  const dirs = new Set<DirectoryType>();

  for (const filePath of Object.keys(files)) {
    const parts = filePath.split('/');
    if (parts.length > 0) {
      const dir = parts[0] as DirectoryType;
      if ((DEFAULT_PART_DIRECTORIES as readonly string[]).includes(dir)) {
        dirs.add(dir);
      }
    }
  }

  return Array.from(dirs);
}

function mergeDirectories(defaults: DirectoryType[], detected: DirectoryType[]): DirectoryType[] {
  const merged = new Set<DirectoryType>(defaults);
  for (const dir of detected) {
    merged.add(dir);
  }
  return Array.from(merged);
}

async function ensurePartDirectories(
  assignmentPath: string,
  partPath: string,
  directories: DirectoryType[],
  verbose: boolean,
  events: EventSink
): Promise<void> {
  const fs = await import('fs/promises');

  for (const dir of directories) {
    const dirPath = partPath === '.'
      ? path.join(assignmentPath, dir)
      : path.join(assignmentPath, partPath, dir);

    // Never scaffold through a symlink: writing .gitkeep would follow it and could
    // land outside the workspace. The base is already confined by the caller
    // (assertConfinedToWorkspace) and `dir` is a single path segment, so guarding
    // the final directory component here is sufficient. Skip + warn, mirroring the
    // drift-side symlink policy. Uses lstat (catches broken symlinks too).
    let isSymlink = false;
    try {
      isSymlink = (await fs.lstat(dirPath)).isSymbolicLink();
    } catch { /* ENOENT: doesn't exist yet → safe to create below */ }
    if (isSymlink) {
      events.emit({
        level: 'warn',
        message: `Skipping directory scaffold for "${dir}/": it is a symlink`,
      });
      continue;
    }

    await ensureDirectory(dirPath);

    let isEmpty = true;
    try {
      const entries = await fs.readdir(dirPath);
      isEmpty = entries.length === 0 || (entries.length === 1 && entries[0] === '.gitkeep');
    } catch {
      isEmpty = true;
    }

    // Create .gitkeep only when no entry of that name exists. lstat counts a
    // symlink as existing, so an existing file is never truncated and a link is
    // never written through (P3).
    let gitkeepExists = true;
    try {
      await fs.lstat(path.join(dirPath, '.gitkeep'));
    } catch (error) {
      gitkeepExists = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }

    if (isEmpty && !gitkeepExists) {
      await writeFile(path.join(dirPath, '.gitkeep'), '');
      if (verbose) {
        events.emit({ level: 'debug', message: `Created ${dirPath}/.gitkeep` });
      }
    }
  }
}

/**
 * Splits the files a drift apply writes into those that can be written before
 * any deletion and those a deleted local path blocks.
 *
 * A written path `p` is blocked by a deleted path `d` when `d` is a strict
 * path prefix of `p` (the remote file `x` became the directory `x/`, so the
 * local file `x` must go before `x/y` can exist), or when the two are equal
 * ignoring case: on a case-insensitive filesystem `Main.py` and `main.py` are
 * one file, so writing first and deleting second would remove the bytes just
 * written. Comparing case-insensitively is conservative on a case-sensitive
 * filesystem: it only moves a write to after an unrelated unlink.
 */
export function splitWritesByDeletion(
  files: FileMap,
  deletedPaths: readonly string[]
): { first: FileMap; blocked: FileMap } {
  const deleted = deletedPaths.map(d => d.toLowerCase());
  const first: FileMap = {};
  const blocked: FileMap = {};
  for (const [relativePath, content] of Object.entries(files)) {
    const p = relativePath.toLowerCase();
    const collides = deleted.some(d => p === d || p.startsWith(d + '/'));
    (collides ? blocked : first)[relativePath] = content;
  }
  return { first, blocked };
}

/**
 * The write-time half of P2: emits `symlink_skipped` (`hidden_target`) for a
 * destination that resolves into a dot path and returns true so the caller
 * skips it. Checked immediately before each write or unlink, because the tree
 * can change between planning and apply (the confirmation prompt), and import
 * plans nothing at all.
 */
async function skipHiddenTarget(
  partBaseAbs: string,
  relativePath: string,
  assignmentName: string,
  verb: 'write' | 'delete',
  events: EventSink
): Promise<boolean> {
  if (!await resolvesToHiddenTarget(partBaseAbs, relativePath)) { return false; }
  events.emit({
    level: 'warn',
    code: 'symlink_skipped',
    message: `Not ${verb === 'write' ? 'writing' : 'deleting'} "${relativePath}" for "${assignmentName}": ` +
      `a symlink makes it resolve into a dot-named path, which pull never changes`,
    data: { assignment: assignmentName, path: relativePath, reason: 'hidden_target' },
  });
  return true;
}

/**
 * Unlinks one file the remote deleted. The path is re-checked against the part
 * base first: a symlink swapped in since drift detection must not be followed
 * out of the workspace, nor into a dot path (P2). A missing file is the end
 * state the delete wants; any other failure is reported, not swallowed, and
 * the apply continues.
 */
async function unlinkDeletedFile(
  localBaseAbs: string,
  filePath: string,
  assignmentName: string,
  verbose: boolean,
  events: EventSink
): Promise<{ hiddenTarget: boolean }> {
  // A dot path is never deleted (P1); drift never plans one, this is the
  // backstop.
  if (hasDotSegment(filePath)) { return { hiddenTarget: false }; }
  const localFilePath = path.join(localBaseAbs, filePath);
  try {
    if (!await isPathConfinedToBase(localBaseAbs, localFilePath)) {
      events.emit({ level: 'warn', message: `Not deleting ${filePath} (deleted on remote): it resolves outside ${localBaseAbs}` });
      return { hiddenTarget: false };
    }
    if (await skipHiddenTarget(localBaseAbs, filePath, assignmentName, 'delete', events)) { return { hiddenTarget: true }; }
    const fs = await import('fs/promises');
    await fs.unlink(localFilePath);
    if (verbose) {
      events.emit({ level: 'debug', message: `Deleted ${localFilePath}` });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return { hiddenTarget: false }; }
    const message = error instanceof Error ? error.message : String(error);
    events.emit({ level: 'warn', message: `Could not delete ${filePath} (deleted on remote): ${message}` });
  }
  return { hiddenTarget: false };
}

/**
 * Writes a remote file map under the part directory. Returns the part-relative
 * paths skipped because a symlink made them resolve into a dot path (P2): the
 * caller must not record their directories as complete.
 */
async function writeFilesToDirectory(
  assignmentPath: string,
  partPath: string,
  files: FileMap,
  assignmentName: string,
  verbose: boolean,
  events: EventSink
): Promise<string[]> {
  const createdDirs = new Set<string>();
  const hiddenSkipped: string[] = [];
  const basePath = partPath === '.' ? assignmentPath : path.join(assignmentPath, partPath);

  for (const [relativePath, content] of Object.entries(files)) {
    // Pull never writes a dot path (P1), whatever the map holds.
    if (hasDotSegment(relativePath)) { continue; }
    validatePath(basePath, relativePath);
    // Nor through a link into one (P2); the rest of the map is still written.
    if (await skipHiddenTarget(basePath, relativePath, assignmentName, 'write', events)) {
      hiddenSkipped.push(relativePath);
      continue;
    }
    await writeFileUnderBase(basePath, relativePath, content);

    const dirPath = path.dirname(path.join(basePath, relativePath));
    if (!createdDirs.has(dirPath)) {
      createdDirs.add(dirPath);
      if (verbose) {
        events.emit({ level: 'debug', message: `Created ${dirPath}/` });
      }
    }
  }
  return hiddenSkipped;
}

/**
 * The patterns for the `--skip-content` reuse read, relative to the part
 * directory: the built-in `.gitkeep` entries plus each user pattern under each
 * synced directory (leading separators dropped). readDirectory prunes a
 * matching directory, so an excluded tree is never opened.
 *
 * @internal Exported for testing
 */
export function skipContentExcludePatterns(directories: readonly DirectoryType[], userPatterns: readonly string[]): string[] {
  const relative = userPatterns.map((pattern) => pattern.replace(/\\/g, '/').replace(/^\/+/, ''));
  return [
    '.gitkeep',
    '**/.gitkeep',
    ...directories.flatMap((dir) => relative.map((pattern) => `${dir}/${pattern}`)),
  ];
}

async function importAssignment(
  client: VocareumClient,
  courseId: string,
  orphan: OrphanedEntity,
  localPath: string,
  verbose: boolean,
  architecture: 'elite' | 'container' | undefined,
  /** The run's layout resolver; each part's layout comes from its own root. */
  layouts: PartLayoutResolver,
  skipContent: boolean,
  reporter: UnknownFieldReporter | undefined,
  workspaceRoot: string,
  events: EventSink,
  rubricFetcher?: RubricFetcher,
  zip?: PullZipSettings,
  /** `user`: the config's own exclude_patterns (remote walk); `hashing`:
   *  publishExcludePatterns (the hash push compares against). */
  excludes: { user: string[]; hashing: string[] } = { user: [], hashing: publishExcludePatterns({}) },
  /** Absolute config path: a link to it refuses the directory's hash. */
  configPath?: string,
): Promise<ImportResult> {
  const assignmentId = orphan.id;
  // localPath is user-typed at the import prompt — confine it before any writes.
  // Must be realpath confinement, not lexical: a lexical check passes for a path
  // under an in-workspace symlink that points outside, letting the import escape.
  await assertConfinedToWorkspace(workspaceRoot, localPath);
  const localAbs = path.resolve(workspaceRoot, localPath);

  const fullAssignment = await getAssignment(client, courseId, assignmentId);
  const assignmentSettings = mapAssignmentSettings(fullAssignment, reporter, fullAssignment.id);

  if (verbose && Object.keys(assignmentSettings).length > 0) {
    events.emit({ level: 'debug', message: `Imported ${Object.keys(assignmentSettings).length} assignment settings` });
  }

  const parts = await listParts(client, courseId, assignmentId);

  if (verbose) {
    events.emit({ level: 'debug', message: `Found ${parts.length} parts for assignment ${orphan.name}` });
  }

  const configParts: Part[] = [];
  const takenPartPaths = new Set<string>();
  const missingFiles: DownloadFailure[] = [];
  /** Per state key: what the part's read proves (absent: no read, e.g. --skip-content). */
  const readsByKey = new Map<string, DirectoryRead>();
  const unfilteredZip = zip?.enabled === true && excludes.user.length === 0;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];

    const fullPart = await getPart(client, courseId, assignmentId, part.id);
    const partSettings = mapPartSettings(fullPart, reporter, fullPart.id);

    if (verbose && Object.keys(partSettings).length > 0) {
      events.emit({ level: 'debug', message: `Imported ${Object.keys(partSettings).length} settings for part ${part.name}` });
    }

    const partPath = resolvePartPath(part.name, i, parts.length, takenPartPaths);
    const partDir = partPath === '.' ? localAbs : path.join(localAbs, partPath);

    let files: FileMap = {};
    let usedExistingContent = false;
    const partFailures: DownloadFailure[] = [];
    const layout = await layouts.resolve({
      configArchitecture: architecture,
      labtype: partSettings.labtype,
      assignmentId,
      partId: part.id,
      label: path.join(localPath, partPath),
    });
    const downloadPlan = getDownloadPlan(layout);
    let unread: DirectoryType[] = [];
    if (skipContent) {
      // Prefixed per synced directory so readDirectory prunes an excluded tree
      // without opening it (an unreadable venv must not fail the reuse).
      const existing = await readDirectory(partDir, skipContentExcludePatterns(downloadPlan.directories, excludes.user));
      if (Object.keys(existing).length > 0) {
        files = existing;
        usedExistingContent = true;
      }
    }
    if (!usedExistingContent) {
      const managedLinks: string[] = [];
      const absentDirectories: DirectoryType[] = [];
      const walkFetchedDirectories = new Set<DirectoryType>();
      files = await downloadContent(
        client,
        courseId,
        assignmentId,
        part.id,
        downloadPlan.directories,
        downloadPlan.architecture,
        downloadPlan.layoutSource,
        {
          failures: partFailures, zip, excludePatterns: excludes.user,
          managedLinks, absentDirectories, walkFetchedDirectories,
        }
      );
      unread = unreadDirectories(layout, absentDirectories);
      const reads = directoryReads({
        layout, directories: downloadPlan.directories, files, managedLinks, failures: partFailures,
        walkFetched: walkFetchedDirectories, unread: new Set(unread), unfilteredZip,
      });
      for (const [dir, read] of reads) {
        readsByKey.set(partPath === '.' ? path.join(localPath, dir) : path.join(localPath, partPath, dir), read);
      }
      // Recorded as a miss so the directory gets INCOMPLETE_PULL_MARKER below:
      // Vocareum's copy was never read, so no hash can describe it.
      for (const dir of unread) {
        events.emit({
          level: 'warn',
          message: `${path.join(localPath, partPath, dir)}: ${UNREAD_IMPORT_REASON}; it is recorded as incomplete-pull`,
        });
      }
      partFailures.push(...unread.map((dir) => ({ path: dir, reason: UNREAD_IMPORT_REASON })));
      missingFiles.push(...partFailures.map(f => ({
        path: partPath === '.' ? path.join(localPath, f.path) : path.join(localPath, partPath, f.path),
        reason: f.reason,
      })));
    }
    const fileCount = Object.keys(files).length;

    const detectedDirs = fileCount > 0 ? detectDirectories(files) : [];
    const directories = mergeDirectories(downloadPlan.directories, detectedDirs);

    let notWritten: string[] = [];
    if (fileCount > 0 && !usedExistingContent) {
      notWritten = await writeFilesToDirectory(localAbs, partPath, files, orphan.name, verbose, events);
      // Recorded as misses so the directory gets INCOMPLETE_PULL_MARKER: its
      // local copy lacks these files, and a hash would claim it is complete.
      missingFiles.push(...notWritten.map((f) => ({
        path: partPath === '.' ? path.join(localPath, f) : path.join(localPath, partPath, f),
        reason: HIDDEN_TARGET_IMPORT_REASON,
      })));
    }

    // An unread directory is not scaffolded: an empty local copy would claim
    // a state nobody read.
    await ensurePartDirectories(localAbs, partPath, directories.filter((d) => !unread.includes(d)), verbose, events);

    const configPart: Part = {
      part_id: part.id,
      path: partPath,
      name: part.name,
      directories,
      settings: partSettings,
    };

    // The migration path: an empty target imports through here, so rubrics must
    // be captured at import, not only on later drift detection.
    const rubrics = await rubricFetcher?.fetch(assignmentId, part.id);
    if (rubrics !== undefined && rubrics.length > 0) {
      configPart.rubrics = rubrics;
      if (verbose) {
        events.emit({ level: 'debug', message: `Imported ${rubrics.length} rubric criteria for part ${part.name}` });
      }
    }

    configParts.push(configPart);

    if (usedExistingContent) {
      events.emit({ level: 'plain', message: `  Part ${i + 1}/${parts.length}: reused ${fileCount} existing file${fileCount === 1 ? '' : 's'} (--skip-content)` });
    } else if (notWritten.length > 0) {
      const written = fileCount - notWritten.length;
      events.emit({
        level: 'warn',
        message: `  Part ${i + 1}/${parts.length}: wrote ${written} file${written === 1 ? '' : 's'}, ` +
          `${notWritten.length} NOT written (a symlink makes them resolve into a dot-named path; listed above)` +
          (partFailures.length > 0 ? `, ${partFailures.length} could NOT be downloaded (listed above)` : ''),
      });
    } else if (partFailures.length > 0) {
      events.emit({
        level: 'warn',
        message: `  Part ${i + 1}/${parts.length}: downloaded ${fileCount} file${fileCount === 1 ? '' : 's'}, ` +
          `${partFailures.length} could NOT be downloaded (listed above)`,
      });
    } else if (fileCount > 0) {
      events.emit({ level: 'plain', message: `  Part ${i + 1}/${parts.length}: downloaded ${fileCount} file${fileCount === 1 ? '' : 's'}` });
    } else {
      events.emit({ level: 'plain', message: `  Part ${i + 1}/${parts.length}: created empty structure` });
    }
  }

  const assignment: Assignment = {
    assignment_id: assignmentId,
    name: orphan.name,
    path: localPath,
    create_from_template: false,
    settings: assignmentSettings,
    parts: configParts,
  };

  const contentState: Record<string, string> = {};
  const sourceWrites = new Map<string, ContentSource | null>();
  for (const configPart of configParts) {
    const partPath = configPart.path;
    const directories = configPart.directories ?? DEFAULT_PART_DIRECTORIES;

    for (const dir of directories) {
      const stateKey = partPath === '.'
        ? path.join(localPath, dir)
        : path.join(localPath, partPath, dir);

      const dirPath = path.resolve(workspaceRoot, stateKey);

      // Never record the hash of a directory the download could not finish:
      // push would treat it as the true remote state, and its reset:1 upload
      // would delete the files that are missing here.
      if (missingFiles.some(f => f.path === stateKey || f.path.startsWith(stateKey + path.sep))) {
        contentState[stateKey] = INCOMPLETE_PULL_MARKER;
        sourceWrites.set(stateKey, null);
        continue;
      }

      try {
        // A link the walker refuses throws here, so no hash is recorded (spec R4).
        const hash = await calculateDirectoryHash(dirPath, excludes.hashing, { workspaceRoot, configPath, assignmentPath: localPath });
        contentState[stateKey] = hash;
        sourceWrites.set(stateKey, sourceWriteFor(readsByKey.get(stateKey), hash));

        if (verbose) {
          events.emit({ level: 'debug', message: `Content hash for ${stateKey}: ${hash.substring(0, 8)}...` });
        }
      } catch (error) {
        if (verbose) {
          events.emit({ level: 'debug', message: `Could not hash ${dirPath}: ${error instanceof Error ? error.message : 'Unknown'}` });
        }
      }
    }
  }

  return { assignment, contentState, missingFiles, sourceWrites };
}

async function detectSettingsDrift(
  config: {
    assignments: Assignment[];
    vocareum: { course_id: string; excluded_assignments?: string[]; architecture?: 'elite' | 'container' };
    publish_options?: { sync_settings?: boolean };
  },
  client: VocareumClient,
  skipAssignmentIds: Set<string>,
  warnFn: WarnFn,
  reporter?: UnknownFieldReporter,
  rubricFetcher?: RubricFetcher,
  /** Collects assignments whose settings could not be read: unknown, not clean. */
  skipped?: ContentDriftSkip[],
): Promise<AssignmentSettingsDrift[]> {
  const driftList: AssignmentSettingsDrift[] = [];
  const excludedIds = new Set(config.vocareum.excluded_assignments ?? []);

  for (const assignment of config.assignments) {
    if (assignment.assignment_id === undefined || assignment.assignment_id === null || assignment.assignment_id === '') { continue; }
    if (skipAssignmentIds.has(assignment.assignment_id)) { continue; }
    if (excludedIds.has(assignment.assignment_id)) { continue; }

    try {
      const syncAssignmentSettings = shouldSyncAssignmentSettings(config, assignment);
      const syncAnyPartSettings = assignment.parts.some((part) => shouldSyncPartSettings(config, assignment, part));
      if (!syncAssignmentSettings && !syncAnyPartSettings) { continue; }

      let remoteAssignmentSettings: NonNullable<AssignmentSettings> = {};
      let assignmentDiffs: SettingDiff[] = [];
      let asnUnknownsChanged = false;
      let asnObservedChanged = false;
      let asnHasLegacyObservedTopLevel = false;

      if (syncAssignmentSettings) {
        const remoteAssignment = await getAssignment(client, config.vocareum.course_id, assignment.assignment_id);
        remoteAssignmentSettings = mapAssignmentSettings(remoteAssignment, reporter, remoteAssignment.id);

        assignmentDiffs = compareAssignmentSettings(assignment.settings, remoteAssignmentSettings);
        const localAsnUnknowns = assignment.settings?._unknown_settings ?? {};
        const remoteAsnUnknowns = remoteAssignmentSettings._unknown_settings ?? {};
        asnUnknownsChanged = !valuesEqual(
          Object.keys(localAsnUnknowns).length > 0 ? localAsnUnknowns : undefined,
          Object.keys(remoteAsnUnknowns).length > 0 ? remoteAsnUnknowns : undefined
        );
        const localAsnObserved = assignment.settings?._observed_settings ?? {};
        const remoteAsnObserved = remoteAssignmentSettings._observed_settings ?? {};
        asnObservedChanged = !valuesEqual(
          Object.keys(localAsnObserved).length > 0 ? localAsnObserved : undefined,
          Object.keys(remoteAsnObserved).length > 0 ? remoteAsnObserved : undefined
        );
        asnHasLegacyObservedTopLevel = hasObservedTopLevelSettings(
          assignment.settings,
          OBSERVED_ASSIGNMENT_SETTING_KEYS
        );
      }

      const partsDrift: PartSettingsDrift[] = [];
      if (syncAnyPartSettings) {
        const remoteParts = await listParts(client, config.vocareum.course_id, assignment.assignment_id);

        for (const configPart of assignment.parts) {
          if (!shouldSyncPartSettings(config, assignment, configPart)) { continue; }
          if (configPart.part_id === undefined || configPart.part_id === null || configPart.part_id === '') { continue; }

          const remotePart = remoteParts.find(p => p.id === configPart.part_id);
          if (!remotePart) { continue; }

          const fullRemotePart = await getPart(client, config.vocareum.course_id, assignment.assignment_id, configPart.part_id);
          const remotePartSettings = mapPartSettings(fullRemotePart, reporter, fullRemotePart.id);

          // Rubrics live behind their own endpoint and their own optional token
          // scope. The fetcher returns undefined rather than throwing — a throw
          // here would be swallowed by this function's per-assignment catch and
          // would silently discard the assignment's settings drift too.
          let rubricsDrift: RubricsDrift | undefined;
          const remoteRubrics = await rubricFetcher?.fetch(assignment.assignment_id, configPart.part_id);
          if (remoteRubrics !== undefined) {
            const localRubrics = configPart.rubrics ?? [];
            if (!rubricsEqual(localRubrics, remoteRubrics)) {
              rubricsDrift = {
                local: localRubrics,
                remote: remoteRubrics,
                changes: describeRubricChanges(localRubrics, remoteRubrics),
              };
            }
          }

          const partDiffs = comparePartSettings(configPart.settings, remotePartSettings);

          const localPartUnknowns = configPart.settings?._unknown_settings ?? {};
          const remotePartUnknowns = remotePartSettings._unknown_settings ?? {};
          const partUnknownsChanged = !valuesEqual(
            Object.keys(localPartUnknowns).length > 0 ? localPartUnknowns : undefined,
            Object.keys(remotePartUnknowns).length > 0 ? remotePartUnknowns : undefined
          );
          const localPartObserved = configPart.settings?._observed_settings ?? {};
          const remotePartObserved = remotePartSettings._observed_settings ?? {};
          const partObservedChanged = !valuesEqual(
            Object.keys(localPartObserved).length > 0 ? localPartObserved : undefined,
            Object.keys(remotePartObserved).length > 0 ? remotePartObserved : undefined
          );
          const partHasLegacyObservedTopLevel = hasObservedTopLevelSettings(
            configPart.settings,
            OBSERVED_PART_SETTING_KEYS
          );

          if (partDiffs.length > 0 || partUnknownsChanged || partObservedChanged ||
              partHasLegacyObservedTopLevel || rubricsDrift !== undefined) {
            partsDrift.push({
              partId: configPart.part_id,
              partName: configPart.name ?? remotePart.name,
              partPath: configPart.path,
              diffs: partDiffs,
              remoteSettings: remotePartSettings,
              unknownsChanged: partUnknownsChanged,
              observedChanged: partObservedChanged,
              rubricsDrift,
            });
          }
        }
      }

      const hasDrift = assignmentDiffs.length > 0 || asnUnknownsChanged || asnObservedChanged || asnHasLegacyObservedTopLevel ||
        partsDrift.length > 0;

      if (hasDrift) {
        driftList.push({
          assignmentId: assignment.assignment_id,
          assignmentName: assignment.name,
          assignmentPath: assignment.path,
          assignmentDiffs,
          remoteAssignmentSettings,
          partsDrift,
          unknownsChanged: asnUnknownsChanged,
          observedChanged: asnObservedChanged,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      warnFn(`Could not fetch settings for assignment "${assignment.name}" (ID: ${assignment.assignment_id}): ${message}`);
      // An unread assignment is unknown, not in sync: the pull must not print
      // "No sync issues found" or exit 0 over it (an overloaded server made
      // exactly that happen), and a later push would overwrite a remote change
      // this check never saw.
      skipped?.push({ assignmentName: assignment.name, reason: message });
      continue;
    }
  }

  return driftList;
}

/**
 * A local relative path in the '/'-separated form remote FileMap keys use on
 * every platform. On Windows `path.join` yields backslashes, which matched no
 * remote key, so every local file looked remotely deleted and batch apply
 * unlinked it.
 *
 * @internal Exported for testing
 */
export function toRemoteKey(nativeRelativePath: string, sep: string = path.sep): string {
  return sep === '/' ? nativeRelativePath : nativeRelativePath.split(sep).join('/');
}

/**
 * The managed link (e.g. `lib/publicdata`) a remote key sits at or under, if
 * any. `lib/publicdata2` is a sibling, not covered.
 *
 * @internal Exported for testing
 */
export function managedLinkCovering(key: string, links: readonly string[]): string | undefined {
  return links.find(link => key === link || key.startsWith(`${link}/`));
}

/** What {@link walkLocalDirectory} found under one synced directory. */
interface LocalWalk {
  /** Part-relative `/` keys of regular files and symlinks to files. */
  files: string[];
  /** Part-relative keys of entries that resolve outside the part directory. */
  escaped: string[];
  /** Part-relative keys of directories that could not be read. */
  errors: string[];
  /** Part-relative keys of symlinks that do not resolve to a regular file
   *  (dangling, or pointing at a directory). They are not compared, as
   *  before, but their content is unproven, so the directory is never
   *  hash-refreshed while one is present. */
  unresolved: string[];
}

/**
 * Walk one synced directory of a part for the drift check's local side.
 *
 * Excluded entries are tested first, before confinement or stat, so an
 * excluded directory is never opened (an unreadable venv costs nothing) and
 * each one is passed to `onExcluded`. Symlinked directories are not descended
 * into, as with the recursive `readdir` this replaces. An unreadable directory
 * is returned in `errors` rather than swallowed: its files were not compared,
 * and treating them as absent would hide the gap.
 *
 * @param localBaseAbs - The part directory (absolute)
 * @param dir - The synced directory, relative to the part
 * @param isExcluded - True for a directory-relative path to leave out
 * @param onExcluded - Receives the part-relative key of each excluded entry
 */
async function walkLocalDirectory(
  localBaseAbs: string,
  dir: DirectoryType,
  isExcluded: (dirRelative: string) => boolean,
  onExcluded: (partRelativeKey: string) => void,
): Promise<LocalWalk> {
  const fs = await import('fs/promises');
  const result: LocalWalk = { files: [], escaped: [], errors: [], unresolved: [] };

  const walk = async (dirRelative: string): Promise<void> => {
    const nativeDir = dirRelative === '' ? path.join(localBaseAbs, dir) : path.join(localBaseAbs, dir, dirRelative);
    let entries: Dirent[];
    try {
      entries = await fs.readdir(nativeDir, { withFileTypes: true });
    } catch {
      result.errors.push(dirRelative === '' ? dir : toRemoteKey(path.join(dir, dirRelative)));
      return;
    }
    for (const entry of entries) {
      const childRelative = dirRelative === '' ? entry.name : `${dirRelative}/${entry.name}`;
      // Remote keys (and managed links) are '/'-separated on every platform;
      // on Windows path.join gives '\', which matched nothing and made every
      // local file look remotely deleted.
      const key = toRemoteKey(path.join(dir, childRelative));
      if (isExcluded(childRelative)) {
        onExcluded(key);
        continue;
      }
      const fullPath = path.join(localBaseAbs, dir, childRelative);
      if (!await isPathConfinedToBase(localBaseAbs, fullPath)) {
        result.escaped.push(key);
        continue;
      }
      if (entry.isDirectory()) {
        await walk(childRelative);
      } else if (entry.isFile()) {
        result.files.push(key);
      } else if (entry.isSymbolicLink()) {
        let isFile = false;
        try {
          isFile = (await fs.stat(fullPath)).isFile();
        } catch { /* a dangling link is not a file: nothing to compare */ }
        if (isFile) { result.files.push(key); } else { result.unresolved.push(key); }
      }
    }
  };

  await walk('');
  return result;
}

/**
 * Whether a local path is a file link that follows by R1 and whose target's
 * bytes equal Vocareum's (#34 R9). Read-only: the link is never written
 * through. Any doubt (a refusal, a directory target, a read error) is false.
 */
async function linkedFileEqualsRemote(
  linkAbs: string,
  remote: Buffer | string,
  follow: FollowOptions,
): Promise<boolean> {
  const fs = await import('fs/promises');
  try {
    if (!(await fs.lstat(linkAbs)).isSymbolicLink()) { return false; }
  } catch {
    return false;
  }
  return followedPathEqualsRemote(linkAbs, remote, follow);
}

/**
 * Whether a local path, resolved through every link on it, follows by R1 and
 * holds Vocareum's bytes. Read-only. Any doubt (a refusal, a directory, a
 * missing file, a read error) is false.
 */
async function followedPathEqualsRemote(
  localAbs: string,
  remote: Buffer | string,
  follow: FollowOptions,
): Promise<boolean> {
  const fs = await import('fs/promises');
  try {
    const judged = await resolveFollowableLink(localAbs, follow);
    if (!judged.ok) { return false; }
    const local = await fs.readFile(judged.targetAbs);
    return local.equals(Buffer.isBuffer(remote) ? remote : Buffer.from(remote));
  } catch {
    return false;
  }
}

/** History error for a directory left unsynced by another drift-check skip (#30). */
const SKIPPED_NOT_SYNCED =
  'not synced: a symlink or unreadable path in it was skipped, so it may not match Vocareum; its stored hash was not advanced';

/** History error for a directory left unsynced by a hidden-target skip (P2). */
const HIDDEN_TARGET_NOT_WRITTEN =
  'not written: a symlink makes some of its files resolve into a dot-named path; its stored hash was not advanced';

/**
 * The skip reason for marked directories a drift check could not complete.
 * Shared with apply, which records these causes as file failures and must
 * not record them a second time as a skipped check.
 */
function stillIncompleteReason(dirs: readonly DirectoryType[]): string {
  return `${dirs.map(d => `${d}/`).join(', ')} still incomplete: ` +
    `some remote files could not be written locally (see the warnings above)`;
}

/**
 * The exclusion-aware hash of a local directory, or undefined when it is not
 * a directory or cannot be hashed. `calculateDirectoryHash` alone answers the
 * empty digest for a missing directory — the same as one holding only
 * excluded files — so existence is checked first: a vanished directory must
 * never be blessed with the empty hash.
 */
async function directoryHashIfPresent(
  dirAbs: string,
  excludePatterns: string[],
  follow: FollowOptions,
): Promise<string | undefined> {
  const fs = await import('fs/promises');
  try {
    if (!(await fs.stat(dirAbs)).isDirectory()) { return undefined; }
    // A refused link throws SymlinkRefusedError: no hash, so nothing advances (spec R4).
    return await calculateDirectoryHash(dirAbs, excludePatterns, follow);
  } catch {
    return undefined;
  }
}

/**
 * Compare each configured part's remote content with the local workspace.
 *
 * When `refreshes` is given, every configured directory is also hashed before
 * the comparison and again after the local walk; a directory proven complete
 * and identical whose two hashes agree and differ from its stored
 * `content_state` value is appended to `refreshes` (see {@link HashRefresh}).
 * An assignment whose check throws contributes none.
 */
export async function detectContentDrift(
  config: {
    assignments: Assignment[];
    vocareum: { course_id: string; excluded_assignments?: string[]; architecture?: 'elite' | 'container' };
    publish_history?: PublishHistory[];
    publish_options?: Config['publish_options'];
  },
  client: VocareumClient,
  skipAssignmentIds: Set<string>,
  workspaceRoot: string,
  warnFn: WarnFn,
  partIds?: Set<string>,
  /** Receives each assignment whose check was skipped, so the caller can
   *  report the drift result as incomplete rather than clean. */
  skipped?: ContentDriftSkip[],
  /** Zip download settings; absent means the walk. Ignored (the walk is
   *  used) when the config has user exclude patterns. */
  zip?: PullZipSettings,
  /** Receives debug lines, such as each local entry exclude_patterns left out. */
  debug?: (message: string) => void,
  /** Receives directories verified identical whose stored hash is stale.
   *  Absent: no directory is hashed and none is refreshed. */
  refreshes?: HashRefresh[],
  /** The run's layout resolver. Absent: a check-local one over `client`. */
  layouts?: PartLayoutResolver,
  /** Absolute config path: a link to it refuses a directory's hash. */
  configPath?: string,
): Promise<AssignmentContentDrift[]> {
  const driftList: AssignmentContentDrift[] = [];
  const excludedIds = new Set(config.vocareum.excluded_assignments ?? []);
  const userExcludes = userExcludePatterns(config);
  const remoteZip = pullZipFor(zip, config);
  const unfilteredZip = remoteZip?.enabled === true && userExcludes.length === 0;
  const resolver = layouts ?? createPartLayoutResolver(
    (a, p) => listDirectoryBounded(client, config.vocareum.course_id, a, p, '/', { remaining: 1000 }),
  );
  // The local side uses the hashing list, so `.gitkeep` and user patterns are
  // never read as remotely deleted.
  const hashingExcludes = publishExcludePatterns(config);
  const isLocalExcluded = compileExcludedPathMatcher(hashingExcludes);
  const contentState = config.publish_history?.[0]?.content_state ?? {};
  const contentSource = config.publish_history?.[0]?.content_source ?? {};
  const onLocalExcluded = (key: string): void => {
    // `.gitkeep` is a built-in scaffold, not a user exclusion: no line for it.
    if (path.posix.basename(key) === '.gitkeep') { return; }
    debug?.(`Excluded local ${key} (exclude_patterns)`);
  };

  for (const assignment of config.assignments) {
    if (!assignment.assignment_id) { continue; }
    if (skipAssignmentIds.has(assignment.assignment_id)) { continue; }
    if (excludedIds.has(assignment.assignment_id)) { continue; }

    try {
      const partsDrift: PartContentDrift[] = [];
      // Recorded only once the whole assignment was checked: a throw part-way
      // through skips the assignment, and its refreshes with it.
      const assignmentRefreshes: HashRefresh[] = [];

      for (const configPart of assignment.parts) {
        if (!configPart.part_id) { continue; }
        if (partIds !== undefined && (configPart.part_id === null || configPart.part_id === undefined || !partIds.has(configPart.part_id))) {
          continue;
        }

        const localBasePath = configPart.path === '.'
          ? assignment.path
          : path.join(assignment.path, configPart.path);
        const layout = await resolver.resolve({
          configArchitecture: config.vocareum.architecture,
          labtype: configPart.settings?.labtype,
          assignmentId: assignment.assignment_id,
          partId: configPart.part_id,
          label: localBasePath,
        });
        const downloadPlan = getDownloadPlan(layout, configPart.directories);

        const managedLinks: string[] = [];
        const absentDirectories: DirectoryType[] = [];
        const walkFetchedDirectories = new Set<DirectoryType>();
        const fetchedFiles = await downloadContent(
          client,
          config.vocareum.course_id,
          assignment.assignment_id,
          configPart.part_id,
          downloadPlan.directories,
          downloadPlan.architecture,
          downloadPlan.layoutSource,
          {
            strict: true, managedLinks, zip: remoteZip, excludePatterns: userExcludes,
            absentDirectories, walkFetchedDirectories,
          }
        );

        // Unread directories (spec "Pull"): Vocareum says absent, and absent
        // does not count as empty here, so nothing about them is known. They
        // get no diffs, no scaffold, no hash and no source; each is a skip,
        // so the run is partial.
        const unread = new Set(unreadDirectories(layout, absentDirectories));
        for (const dir of unread) {
          const reason = unreadDriftReason(dir);
          if (layout.source === 'part' && !layoutDirectories(layout.architecture).includes(dir)) {
            warnFn(
              `Part ${localBasePath}: Vocareum reports ${dir}/ absent, and this part's ${layout.architecture} layout ` +
              `has no ${dir}/; it was not read, and nothing local was changed. ` +
              `If the part should not have it, remove it from this part's \`directories\` in vocareum.yaml.`,
              { code: 'directory_outside_layout', data: { path: localBasePath, directory: dir, architecture: layout.architecture } },
            );
          } else {
            warnFn(`"${assignment.name}" (${localBasePath}): ${reason}`);
          }
          skipped?.push({ assignmentName: assignment.name, reason });
        }
        const remoteFiles: FileMap = {};
        for (const [key, bytes] of Object.entries(fetchedFiles)) {
          // Dot paths are never compared or written by pull (P1): `key` is relative
          // to the part directory, so a part under `.course/` is unaffected.
          if (hasDotSegment(key)) { continue; }
          if (!unread.has(key.split('/')[0] as DirectoryType)) { remoteFiles[key] = bytes; }
        }
        const directories = downloadPlan.directories.filter((dir) => !unread.has(dir));

        const fileDiffs: FileDiff[] = [];

        await assertConfinedToWorkspace(workspaceRoot, localBasePath);
        const localBaseAbs = path.resolve(workspaceRoot, localBasePath);

        // When the whole part directory has been deleted, the base does not exist:
        // there are no local files or symlinks to read through, so every remote
        // file is a fresh add. Skip the per-file confinement/symlink checks in that
        // case — otherwise isPathConfinedToBase's realpath(base) throws ENOENT and
        // every file is falsely reported as an escaping symlink. apply recreates the
        // base via writeFileUnderBase, which confines each individual write.
        const baseExists = await pathExists(localBaseAbs);

        // The hash of what is about to be compared, taken before the
        // comparison reads a file: an edit before this point shows up as a
        // diff, an edit after it changes the second hash below.
        // The hash follows links only by R1, so a link out of the workspace
        // (`data -> $HOME`) is refused before anything is read, and what a
        // link brings in is bounded by the walker's budget. A directory
        // linked out of the part is hashed too: D8 compares it read-only and
        // may refresh it. A directory absent here has no `before` and is
        // never refreshed.
        const checkedHashes = new Map<DirectoryType, string>();
        if (refreshes !== undefined && baseExists) {
          for (const dir of directories) {
            const dirAbs = path.join(localBaseAbs, dir);
            if (!await pathExists(dirAbs)) { continue; }
            const hash = await directoryHashIfPresent(dirAbs, hashingExcludes, { workspaceRoot, configPath, assignmentPath: assignment.path });
            if (hash !== undefined) { checkedHashes.set(dir, hash); }
          }
        }

        // Remote files whose local path is confined to the part directory. apply
        // writes this map verbatim through writeFileUnderBase (which THROWS on an
        // escape), so escaping entries are excluded here — otherwise apply would
        // abort before restoring the confined files.
        const safeRemoteFiles: FileMap = {};
        // Directories with a remote file this check could NOT materialize
        // locally (escaping or symlinked local path). Such a directory is not
        // complete, so its incomplete-pull marker must survive recovery.
        const omittedDirs = new Set<string>();
        // Paths dropped because a link resolves them into a dot path: unlike
        // other omissions they leave a directory pull cannot finish, so they
        // travel to apply (FW1) instead of ending as a warning.
        const hiddenTargetSkipped: string[] = [];
        // Other skips (#30): they leave their directory unproven.
        const unsyncedSkips: UnsyncedSkip[] = [];
        // Directories whose trust a skipped file link drops (#34 D6). Only
        // keys with a stored source: dropping none changes nothing.
        const trustDrops = new Set<string>();
        // Remote paths whose local file link leaves the part but follows by
        // R1 to Vocareum's bytes (#34 R9): compared and equal, so the local
        // walk must not count them as escaped either.
        const equalEscapingLinks = new Set<string>();
        const follow: FollowOptions = {
          workspaceRoot, assignmentPath: assignment.path, ...(configPath !== undefined ? { configPath } : {}),
        };
        /** Drop the stored trust of the directory holding a part-relative path (D6, D8). */
        const dropTrust = (partRelative: string): void => {
          const key = path.join(localBasePath, partRelative.split('/')[0]);
          if (Object.hasOwn(contentSource, key)) { trustDrops.add(key); }
        };
        // A skipped remote file whose local path is a file link: unless the
        // link follows and its bytes equal Vocareum's, Vocareum's copy may
        // hold an edit no local hash describes, so the directory's stored
        // hash is no longer trusted to describe Vocareum (D6).
        const dropTrustUnlessEqual = async (
          remotePath: string, localPath: string, remote: Buffer | string,
        ): Promise<void> => {
          const fsp = await import('fs/promises');
          const isLink = await fsp.lstat(localPath).then((st) => st.isSymbolicLink(), () => false);
          if (!isLink || await linkedFileEqualsRemote(localPath, remote, follow)) { return; }
          dropTrust(remotePath);
        };

        const shadowedByLink = new Set<string>();
        // D8: what a path leaving the part brings in, listed read-only by the
        // push walker (R1, dot entries, budget) once per synced directory,
        // before any of its bytes are read: only admitted keys are compared.
        // Undefined: refused, or not listable (reported once, trust dropped).
        const escapeListings = new Map<DirectoryType, Map<string, UploadTreeEntry> | undefined>();
        // Directory-relative folders under a link that could not be read:
        // nothing under them was compared.
        const unreadableViaLink = new Map<DirectoryType, string[]>();
        const reportUnreadable = (dir: DirectoryType, shown: string, why: string): void => {
          warnFn(`Could not read local "${shown}"${why} in content drift check for "${assignment.name}"; it was not compared`);
          skipped?.push({ assignmentName: assignment.name, reason: `could not read local ${shown}${why}; it was not compared` });
          omittedDirs.add(dir);
          unsyncedSkips.push({ path: shown, reason: 'unreadable', remote: false });
          // Vocareum's copy of what the link brings in may hold an edit or a
          // deletion no local hash describes (D8).
          dropTrust(dir);
        };
        const escapeListing = async (dir: DirectoryType): Promise<Map<string, UploadTreeEntry> | undefined> => {
          if (escapeListings.has(dir)) { return escapeListings.get(dir); }
          let admitted: Map<string, UploadTreeEntry> | undefined;
          try {
            const listing = await listUploadTree(
              path.join(localBaseAbs, dir), hashingExcludes, follow, { tolerateUnreadable: true },
            );
            if (listing.refusal === undefined) { admitted = new Map(listing.entries.map((e) => [e.key, e])); }
            // A folder no link brings in is the local walk's to report (it
            // marks the directory unproven). Only one reached through a link
            // is reported here.
            const viaLink = (listing.unreadable ?? []).filter((u) => u.viaLink).map((u) => u.key);
            unreadableViaLink.set(dir, viaLink);
            for (const folder of viaLink) {
              reportUnreadable(dir, folder === '.' ? dir : `${dir}/${folder}`, ', reached through a symlink,');
            }
          } catch {
            // Any other failure (a stat on a linked file): the paths leaving
            // the part could not be listed, so none of them was compared.
            reportUnreadable(dir, dir, ' to compare its paths that leave the part through a symlink');
          }
          escapeListings.set(dir, admitted);
          return admitted;
        };
        /**
         * Whether an admitted entry's bytes equal Vocareum's. Read-only; any
         * doubt is false. The lexical path must still resolve where the walk
         * judged it: a link retargeted between the listing and this read is
         * not compared, and nothing is read.
         */
        const admittedEqualsRemote = async (
          lexicalAbs: string, entry: UploadTreeEntry, remote: Buffer | string,
        ): Promise<boolean> => {
          try {
            if (await fsPromises.realpath(lexicalAbs) !== entry.absPath) { return false; }
            const local = await fsPromises.readFile(entry.absPath);
            return local.equals(Buffer.isBuffer(remote) ? remote : Buffer.from(remote));
          } catch {
            return false;
          }
        };

        for (const [remotePath, remoteContent] of Object.entries(remoteFiles)) {
          validatePath(localBaseAbs, remotePath);
          const localPath = path.join(localBaseAbs, remotePath);
          if (baseExists) {
            if (!await isPathConfinedToBase(localBaseAbs, localPath)) {
              // A path that leaves the part through a link, a file link (R9)
              // or a directory link (D8), is compared read-only, and only when
              // the bounded walk admits it (R1, dot entries, budget). Equal
              // bytes count as compared; it is never written.
              const escDir = remotePath.split('/')[0] as DirectoryType;
              const entry = (await escapeListing(escDir))?.get(remotePath.slice(escDir.length + 1));
              if (entry !== undefined && await admittedEqualsRemote(localPath, entry, remoteContent)) {
                equalEscapingLinks.add(remotePath);
                continue;
              }
              // A single escaping symlink must not abort drift detection for the
              // whole assignment — skip just this file so the rest of the part
              // (including locally-deleted directories that need restoring) is
              // still compared. The write side keeps its own confinement, so
              // nothing is ever materialized through the escaping symlink.
              warnFn(`Skipping "${remotePath}" in content drift check for "${assignment.name}": path escapes the local part directory through a symlink`,
                { code: 'symlink_skipped', data: { assignment: assignment.name, path: remotePath, reason: 'escapes_part' } });
              omittedDirs.add(remotePath.split('/')[0]);
              unsyncedSkips.push({ path: remotePath, reason: 'escapes_part', remote: true });
              // Different bytes, or a path that does not follow: Vocareum's
              // copy may hold an edit no local hash describes (D6, D8).
              dropTrust(remotePath);
              continue;
            }
            // A link that resolves into a dot path (`alias -> ../.private`):
            // writing through it would change a dot file, which pull never
            // does (P2). Dropped from the write map too, since apply writes
            // that map in full.
            if (await resolvesToHiddenTarget(localBaseAbs, remotePath)) {
              warnFn(`Skipping "${remotePath}" in content drift check for "${assignment.name}": a symlink makes it resolve into a dot-named path`,
                { code: 'symlink_skipped', data: { assignment: assignment.name, path: remotePath, reason: 'hidden_target' } });
              omittedDirs.add(remotePath.split('/')[0]);
              hiddenTargetSkipped.push(remotePath);
              await dropTrustUnlessEqual(remotePath, localPath, remoteContent);
              continue;
            }
            // apply writes this file through writeFileUnderBase, which refuses to
            // write through ANY final symlink target — even one pointing inside the
            // part. Skip such files at detection time (lstat, so broken symlinks are
            // caught too) so a single symlinked file can't abort the whole part's
            // restore; the user resolves the symlink manually.
            const fsp = await import('fs/promises');
            let localIsSymlink = false;
            try {
              localIsSymlink = (await fsp.lstat(localPath)).isSymbolicLink();
            } catch { /* ENOENT (e.g. locally-deleted path) → not a symlink */ }
            if (localIsSymlink) {
              // A link that follows by R1 to Vocareum's bytes is compared and
              // equal (#34 R9): hashes follow links now, so its directory can
              // be proven to match. It is never added to the write map:
              // writeFileUnderBase refuses a final link, and the link must not
              // be written through. The read (directoryReads) still counts it.
              if (await linkedFileEqualsRemote(localPath, remoteContent, follow)) { continue; }
              warnFn(`Skipping "${remotePath}" in content drift check for "${assignment.name}": local path is a symlink and cannot be safely overwritten`,
                { code: 'symlink_skipped', data: { assignment: assignment.name, path: remotePath, reason: 'local_symlink' } });
              omittedDirs.add(remotePath.split('/')[0]);
              unsyncedSkips.push({ path: remotePath, reason: 'local_symlink', remote: true });
              await dropTrustUnlessEqual(remotePath, localPath, remoteContent);
              continue;
            }
          }
          safeRemoteFiles[remotePath] = remoteContent;

          if (baseExists && await pathExists(localPath)) {
            const fs = await import('fs/promises');
            const localContent = await fs.readFile(localPath);
            const remoteBuffer = Buffer.isBuffer(remoteContent)
              ? remoteContent
              : Buffer.from(remoteContent);

            if (!localContent.equals(remoteBuffer)) {
              fileDiffs.push({ filePath: remotePath, status: 'modified' });
            }
          } else {
            fileDiffs.push({ filePath: remotePath, status: 'added' });
          }
        }

        // Directories whose local side was not fully read: never refreshed.
        const unproven = new Set<DirectoryType>();
        /**
         * Whether everything a part-relative path that leaves the part brings
         * in was compared equal with Vocareum: every local file under it has
         * a remote file the remote loop found equal, and every remote file
         * under it was found equal. A local file missing on Vocareum, or a
         * path the walker refuses, is not. A local file under a
         * Vocareum-managed link (`lib/publicdata`) cannot be read remotely,
         * so it is shadowed, as in the in-part walk, not missing. Read-only:
         * nothing is written or deleted through the link (D4).
         */
        const escapeComparedEqual = async (dir: DirectoryType, partKey: string): Promise<boolean> => {
          const admitted = await escapeListing(dir);
          if (admitted === undefined) { return false; }
          const prefix = partKey === dir ? '' : partKey.slice(dir.length + 1);
          const under = (k: string): boolean => prefix === '' || k === prefix || k.startsWith(`${prefix}/`);
          // An unreadable folder in what this path brings in (or above it):
          // its files were not compared.
          const blind = (unreadableViaLink.get(dir) ?? []).some((f) =>
            f === '.' || under(f) || prefix === f || prefix.startsWith(`${f}/`));
          if (blind) { return false; }
          let equal = true;
          for (const key of admitted.keys()) {
            if (!under(key)) { continue; }
            const remoteKey = `${dir}/${key}`;
            const managed = managedLinkCovering(remoteKey, managedLinks);
            if (managed !== undefined) { shadowedByLink.add(managed); continue; }
            if (!equalEscapingLinks.has(remoteKey)) { equal = false; }
          }
          const remoteBase = prefix === '' ? dir : `${dir}/${prefix}`;
          for (const remoteKey of Object.keys(remoteFiles)) {
            const inside = remoteKey === remoteBase || remoteKey.startsWith(`${remoteBase}/`);
            if (inside && !equalEscapingLinks.has(remoteKey)) { equal = false; }
          }
          return equal;
        };
        for (const dir of directories) {
          const localDirPath = path.join(localBaseAbs, dir);
          if (!await pathExists(localDirPath)) { continue; }
          // Never walk a directory that resolves outside the part directory — a
          // 'deleted' diff here would make apply's fs.unlink follow the symlink
          // and remove a file outside the workspace. It is compared read-only
          // instead (D8): fully equal counts as compared.
          if (!await isPathConfinedToBase(localBaseAbs, localDirPath)) {
            if (await escapeComparedEqual(dir, dir)) { continue; }
            dropTrust(dir);
            unproven.add(dir);
            warnFn(`Skipping "${dir}/" in content drift check for "${assignment.name}": path escapes the local part directory through a symlink`,
              { code: 'symlink_skipped', data: { assignment: assignment.name, path: `${dir}/`, reason: 'escapes_part' } });
            // Its remote files were already skipped above, one by one.
            omittedDirs.add(dir);
            if (!unsyncedSkips.some((s) => s.path.startsWith(`${dir}/`))) {
              unsyncedSkips.push({ path: `${dir}/`, reason: 'escapes_part', remote: false });
            }
            continue;
          }

          const walked = await walkLocalDirectory(localBaseAbs, dir, isLocalExcluded, onLocalExcluded);
          // An escaping link whose every file the remote-file loop compared
          // equal is compared, not an escape (R9, D8). Any other escape may
          // hide a Vocareum edit or deletion no local hash describes: the
          // directory's trust is dropped (D8), and nothing is written or
          // deleted through the link.
          const stillEscaped: string[] = [];
          for (const escapedKey of walked.escaped) {
            // Vocareum's side of a managed link cannot be read: shadowed, as
            // the in-part walk treats it, not a difference.
            const managed = managedLinkCovering(escapedKey, managedLinks);
            if (managed !== undefined) { shadowedByLink.add(managed); continue; }
            if (equalEscapingLinks.has(escapedKey) || await escapeComparedEqual(dir, escapedKey)) { continue; }
            stillEscaped.push(escapedKey);
            dropTrust(escapedKey);
          }
          walked.escaped = stillEscaped;
          if (walked.escaped.length > 0 || walked.errors.length > 0 || walked.unresolved.length > 0) {
            unproven.add(dir);
          }
          for (const relativePath of walked.escaped) {
            // Nested entries that resolve outside the part directory (an
            // escaping symlink below a confined dir) are skipped for the same
            // reason. Not silent: it was the one symlink skip with no warning.
            warnFn(`Skipping "${relativePath}" in content drift check for "${assignment.name}": path escapes the local part directory through a symlink`,
              { code: 'symlink_skipped', data: { assignment: assignment.name, path: relativePath, reason: 'escapes_part' } });
            omittedDirs.add(dir);
            // Already recorded by the remote-file loop when Vocareum has it,
            // or has files under it.
            if (!unsyncedSkips.some((s) => s.path === relativePath || s.path.startsWith(`${relativePath}/`))) {
              unsyncedSkips.push({ path: relativePath, reason: 'escapes_part', remote: false });
            }
          }
          for (const unreadable of walked.errors) {
            // Its files were not compared: the check is incomplete, not clean.
            warnFn(`Could not read local "${unreadable}" in content drift check for "${assignment.name}"; it was not compared`);
            skipped?.push({ assignmentName: assignment.name, reason: `could not read local ${unreadable}; it was not compared` });
            omittedDirs.add(dir);
            unsyncedSkips.push({ path: unreadable, reason: 'unreadable', remote: false });
          }
          for (const relativePath of walked.files) {
            // A local dot path is never planned for deletion (P1).
            if (hasDotSegment(relativePath)) { continue; }
            if (remoteFiles[relativePath] !== undefined) { continue; }
            // Under a Vocareum-managed link the remote content is unreadable,
            // not deleted: never plan an unlink there. Report the check as
            // incomplete instead (the pull exits 6, partial; nothing is removed).
            const underLink = managedLinkCovering(relativePath, managedLinks);
            if (underLink !== undefined) {
              shadowedByLink.add(underLink);
              continue;
            }
            // Reached through a link into a dot path: unlinking it would
            // delete a dot file (P2).
            if (await resolvesToHiddenTarget(localBaseAbs, relativePath)) {
              warnFn(`Skipping "${relativePath}" in content drift check for "${assignment.name}": a symlink makes it resolve into a dot-named path`,
                { code: 'symlink_skipped', data: { assignment: assignment.name, path: relativePath, reason: 'hidden_target' } });
              omittedDirs.add(relativePath.split('/')[0]);
              hiddenTargetSkipped.push(relativePath);
              continue;
            }
            fileDiffs.push({ filePath: relativePath, status: 'deleted' });
          }
        }

        if (shadowedByLink.size > 0) {
          const reason = `local files under ${[...shadowedByLink].map(l => `${l}/`).join(', ')} were not compared: ` +
            `on Vocareum that path is a link it manages, which cannot be read. Move them elsewhere; ` +
            `they are not deleted.`;
          warnFn(`"${assignment.name}": ${reason}`);
          skipped?.push({ assignmentName: assignment.name, reason });
        }

        const reads = directoryReads({
          layout, directories, files: remoteFiles, managedLinks, failures: [],
          walkFetched: walkFetchedDirectories, unread, omitted: omittedDirs, unfilteredZip,
        });

        // Spec rule 1: a directory is proven identical when every remote file
        // was compared and equal, no local file is extra, and nothing under it
        // was skipped, omitted, unreadable or shadowed by a managed link.
        const refreshed = new Set<DirectoryType>();
        if (refreshes !== undefined) {
          const drifted = new Set(fileDiffs.map(d => d.filePath.split('/')[0]));
          const shadowedDirs = new Set([...shadowedByLink].map(link => link.split('/')[0]));
          for (const dir of directories) {
            const before = checkedHashes.get(dir);
            const stateKey = path.join(localBasePath, dir);
            // Already current: nothing to refresh, so no second full read.
            // Unless its source is missing (a trust drop removed it) and this
            // read would give one: the check just proved Vocareum matches the
            // stored hash, so the source comes back (round 3). A read that
            // gives no source leaves a no-op pull a no-op.
            // Missing, incomplete-pull and push-incomplete values all differ
            // from a real hash: the check just proved what they say is unknown.
            const current = before !== undefined && contentState[stateKey] === before &&
              (Object.hasOwn(contentSource, stateKey) || sourceWriteFor(reads.get(dir), before) === null);
            if (before === undefined || current || drifted.has(dir) ||
                omittedDirs.has(dir) || unproven.has(dir) || shadowedDirs.has(dir)) {
              continue;
            }
            const after = await directoryHashIfPresent(
              path.join(localBaseAbs, dir), hashingExcludes, { workspaceRoot, configPath, assignmentPath: assignment.path },
            );
            if (after !== before) { continue; }
            assignmentRefreshes.push({
              assignmentName: assignment.name,
              stateKey,
              directoryAbs: path.join(localBaseAbs, dir),
              hash: after,
              assignmentPath: assignment.path,
              read: reads.get(dir),
            });
            refreshed.add(dir);
          }
        }

        const markedDirs = directories.filter(
          dir => contentState[path.join(localBasePath, dir)] === INCOMPLETE_PULL_MARKER
        );
        // A marked directory proven identical is refreshed instead: its marker
        // is replaced by a hash without a content-drift entry or prompt.
        const incompleteDirectories = markedDirs.filter(dir => !omittedDirs.has(dir) && !refreshed.has(dir));
        const stillIncomplete = markedDirs.filter(dir => omittedDirs.has(dir));
        if (stillIncomplete.length > 0) {
          // Recovery cannot finish these: report the check as incomplete (the
          // pull exits 6, partial) and keep their markers, or push would reset:1-delete
          // the remote files that could not be written here.
          skipped?.push({ assignmentName: assignment.name, reason: stillIncompleteReason(stillIncomplete) });
        }
        // A still-incomplete directory with nothing else to change must still
        // reach apply, or its failed recovery leaves no publish_history entry
        // (AGENTS.md #9) and a mixed run can record plain success.
        // A hidden-target skip must reach apply too: with nothing else to
        // change the run would otherwise read as clean (exit 0).
        // A trust drop alone reaches apply as well, which drops the source
        // without a prompt (#34 D6).
        if (fileDiffs.length > 0 || incompleteDirectories.length > 0 || stillIncomplete.length > 0 ||
            hiddenTargetSkipped.length > 0 || trustDrops.size > 0) {
          partsDrift.push({
            partId: configPart.part_id,
            partName: configPart.name ?? 'Part',
            partPath: configPart.path,
            fileDiffs,
            remoteFiles: safeRemoteFiles,
            directories,
            directoryReads: Object.fromEntries(reads),
            ...(incompleteDirectories.length > 0 ? { incompleteDirectories } : {}),
            ...(stillIncomplete.length > 0 ? { stillIncompleteDirectories: stillIncomplete } : {}),
            ...(hiddenTargetSkipped.length > 0 ? { hiddenTargetSkipped: [...hiddenTargetSkipped].sort() } : {}),
            ...(unsyncedSkips.length > 0 ? { unsyncedSkips } : {}),
            ...(trustDrops.size > 0 ? { trustDrops: [...trustDrops].sort() } : {}),
          });
        }
      }

      refreshes?.push(...assignmentRefreshes);
      if (partsDrift.length > 0) {
        driftList.push({
          assignmentId: assignment.assignment_id,
          assignmentName: assignment.name,
          assignmentPath: assignment.path,
          partsDrift,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      warnFn(`Skipping content drift check for "${assignment.name}": ${message}`);
      skipped?.push({ assignmentName: assignment.name, reason: message });
    }
  }

  return driftList;
}

// ── Public service functions ─────────────────────────────────────────────────

/**
 * Inspect the current pull state: detect orphans, stale assignments,
 * settings drift, and (optionally) content drift.
 */
export async function inspectPull(
  ctx: PullContext,
  req: PullRequest,
  reporter?: UnknownFieldReporter
): Promise<PullInspection> {
  const { effectiveConfig: config, client, workspaceRoot, events } = ctx;
  const warnFn: WarnFn = (msg, diagnostic) => events.emit(warnEvent(msg, diagnostic));

  // Once per run, not per directory.
  for (const d of excludePatternDiagnostics(config)) {
    warnFn(d.message, { code: d.code, data: d.data });
  }

  // Run reconciliation to find orphans and stale assignments.
  // Pass ctx.events so "Fetching current state from Vocareum..." goes through events.
  // walkCreates off: pull never uses a create's hashes, and an unreadable
  // pending-create directory must not abort it (final review m2).
  const plan = await reconcile(config, client, undefined, {
    workspaceRoot, configPath: path.resolve(workspaceRoot, ctx.configPath), events, walkCreates: false,
  });

  const staleAssignmentIds = new Set(plan.staleInConfig.map(s => s.assignment_id));
  const rubricFetcher = createRubricFetcher(
    client,
    config.vocareum.course_id,
    shouldSyncRubrics(config),
    warnFn
  );
  const settingsDriftIncomplete: ContentDriftSkip[] = [];
  const settingsDrift = await detectSettingsDrift(
    config, client, staleAssignmentIds, warnFn, reporter, rubricFetcher, settingsDriftIncomplete,
  );

  let contentDrift: AssignmentContentDrift[] = [];
  const contentDriftIncomplete: ContentDriftSkip[] = [];
  const hashRefresh: HashRefresh[] = [];
  const layouts = layoutResolverFor(ctx);
  if (req.content) {
    const scoped = scopeAssignmentsForContent(
      config.assignments,
      req.assignment ?? [],
      req.part ?? [],
    );
    contentDrift = await detectContentDrift(
      { ...config, assignments: scoped.assignments },
      client,
      staleAssignmentIds,
      workspaceRoot,
      warnFn,
      scoped.partIds,
      contentDriftIncomplete,
      req.zip,
      (message) => events.emit({ level: 'debug', message }),
      hashRefresh,
      layouts,
      path.resolve(workspaceRoot, ctx.configPath),
    );
  }
  emitOwnLayoutUnproven(ctx, layouts);

  return {
    orphans: plan.orphanedInVocareum,
    stale: plan.staleInConfig,
    settingsDrift,
    contentDrift,
    contentDriftIncomplete,
    settingsDriftIncomplete,
    hashRefresh,
  };
}

/**
 * Apply resolutions to the detected pull issues, writing config updates
 * through the locked session.
 */
export async function applyPull(
  session: LockedSession,
  ctx: PullContext,
  req: PullRequest,
  inspection: PullInspection,
  resolver: PullResolver,
  reporter?: UnknownFieldReporter
): Promise<PullResult> {
  const { effectiveConfig: config, client, workspaceRoot, events } = ctx;
  const absConfigPath = path.resolve(workspaceRoot, ctx.configPath);
  const verbose = req.verbose ?? false;
  const skipContent = req.skipContent ?? false;
  const layouts = layoutResolverFor(ctx);
  const rubricFetcher = createRubricFetcher(
    client,
    config.vocareum.course_id,
    shouldSyncRubrics(config),
    (msg, diagnostic) => events.emit(warnEvent(msg, diagnostic))
  );

  const result: PullResult = {
    imported: 0,
    excluded: 0,
    skipped: 0,
    removed: 0,
    reset: 0,
    settingsPulled: 0,
    contentPulled: 0,
    filesNotDownloaded: 0,
    directoriesNotRead: 0,
    importsFailed: 0,
    hashesRefreshed: 0,
    sourcesDropped: 0,
    filesNotWritten: 0,
    directoriesNotSynced: 0,
  };

  const newAssignments: Partial<Assignment>[] = [];
  const newExclusions: string[] = [];
  const assignmentsToRemove: string[] = [];
  const assignmentsToReset: string[] = [];
  const settingsUpdates: Map<string, {
    assignmentSettings?: NonNullable<AssignmentSettings>;
    partSettings?: Map<string, NonNullable<PartSettings>>;
    partRubrics?: Map<string, Rubric[]>;
  }> = new Map();
  const importedContentState: Record<string, string> = {};
  /** `content_source` writes beside `importedContentState`: `null` deletes the key's source. */
  const sourceWrites = new Map<string, ContentSource | null>();
  /** True when a post-apply rehash refused by a link dropped a stored source. */
  let rehashDroppedSource = false;
  /** Misses from incomplete imports, recorded in publish_history (AGENTS.md #9). */
  const importMisses: DownloadFailure[] = [];
  /** Imports that failed outright: not saved, but recorded in history (AGENTS.md #9). */
  const importFailures: HistoryFailedEntity[] = [];
  /** Marked directories a content-drift pull could not complete (marker kept). */
  const driftStillIncomplete: HistoryFailedEntity[] = [];
  const stillIncompleteSeen: HistoryFailedEntity[] = [];

  // ── Process orphaned assignments ──────────────────────────────────────────
  if (inspection.orphans.length > 0) {
    events.emit({ level: 'info', message: `Found ${inspection.orphans.length} orphaned assignment(s) in Vocareum.` });
    events.emit({ level: 'newline' });

    for (let i = 0; i < inspection.orphans.length; i++) {
      const orphan = inspection.orphans[i];
      const issue: PullIssueOrphan = { kind: 'orphan', orphan, index: i, total: inspection.orphans.length };

      events.emit({ level: 'plain', message: `[${i + 1}/${inspection.orphans.length}] ${orphan.name} (ID: ${orphan.id})` });

      const action = await resolver.resolveOrphanAction(issue);

      if (action === 'import') {
        const defaultSlug = slugify(orphan.name);

        const reuseName = skipContent
          ? await findExistingImportTarget(workspaceRoot, defaultSlug)
          : null;
        const suggestedName = reuseName ?? await getUniqueDirectoryName(workspaceRoot, defaultSlug);

        const finalDirName = ((req.batch ?? false) || reuseName !== null)
          ? suggestedName
          : await resolver.resolveImportPath(issue, suggestedName);

        try {
          const { assignment, contentState, missingFiles, sourceWrites: importSources } = await importAssignment(
            client,
            config.vocareum.course_id,
            orphan,
            finalDirName,
            verbose,
            config.vocareum.architecture,
            layouts,
            skipContent,
            reporter,
            workspaceRoot,
            events,
            rubricFetcher,
            pullZipFor(req.zip, config),
            { user: userExcludePatterns(config), hashing: publishExcludePatterns(config) },
            absConfigPath,
          );

          newAssignments.push(assignment);
          Object.assign(importedContentState, contentState);
          for (const [key, source] of importSources) { sourceWrites.set(key, source); }
          result.imported++;
          if (missingFiles.length > 0) {
            // Saved so the user keeps what did arrive, but never shown as a
            // clean success: this is the line a 1,386-file loss hid behind.
            // An unread directory is not a file: count and say it apart.
            const unreadDirs = missingFiles.filter((f) => f.reason === UNREAD_IMPORT_REASON).length;
            const notWritten = missingFiles.filter((f) => f.reason === HIDDEN_TARGET_IMPORT_REASON).length;
            const fileMisses = missingFiles.length - unreadDirs - notWritten;
            result.filesNotDownloaded += fileMisses;
            result.directoriesNotRead += unreadDirs;
            result.filesNotWritten += notWritten;
            importMisses.push(...missingFiles);
            const what: string[] = [];
            if (fileMisses > 0) {
              what.push(`${fileMisses} file${fileMisses === 1 ? '' : 's'} could not be downloaded`);
            }
            if (notWritten > 0) {
              what.push(`${notWritten} file${notWritten === 1 ? '' : 's'} not written (a symlink makes them resolve into a dot-named path)`);
            }
            if (unreadDirs > 0) {
              what.push(`${unreadDirs} director${unreadDirs === 1 ? 'y' : 'ies'} Vocareum reports absent were not read`);
            }
            events.emit({
              level: 'warn',
              message: `Imported "${orphan.name}" to ${finalDirName}/ INCOMPLETE: ${what.join('; ')}`,
            });
          } else {
            events.emit({ level: 'success', message: `Imported "${orphan.name}" to ${finalDirName}/` });
          }
        } catch (error) {
          // A failed import is not a skip the user asked for: counting it as one
          // let a pull that imported nothing exit 0.
          const reason = error instanceof Error ? error.message : 'Unknown';
          events.emit({ level: 'error', message: `Failed to import "${orphan.name}": ${reason}` });
          result.importsFailed++;
          importFailures.push({ type: 'assignment', id: orphan.id, error: `import of "${orphan.name}" failed: ${reason}` });
        }
      } else if (action === 'exclude') {
        newExclusions.push(orphan.id);
        result.excluded++;
        events.emit({ level: 'success', message: `Excluded "${orphan.name}" from orphan detection` });
      } else {
        result.skipped++;
        events.emit({ level: 'plain', message: '  Skipped' });
      }

      events.emit({ level: 'newline' });
    }
  }

  // ── Process stale assignments ─────────────────────────────────────────────
  if (inspection.stale.length > 0) {
    events.emit({ level: 'info', message: `Found ${inspection.stale.length} stale assignment(s) in config (deleted from Vocareum).` });
    events.emit({ level: 'newline' });

    for (let i = 0; i < inspection.stale.length; i++) {
      const stale = inspection.stale[i];
      const issue: PullIssueStale = { kind: 'stale', stale, index: i, total: inspection.stale.length };

      events.emit({ level: 'plain', message: `[${i + 1}/${inspection.stale.length}] ${stale.name} (ID: ${stale.assignment_id}, path: ${stale.path})` });

      const action = await resolver.resolveStaleAction(issue);

      if (action === 'reset') {
        assignmentsToReset.push(stale.path);
        result.reset++;
        events.emit({ level: 'success', message: `Reset ID for "${stale.name}" - will be re-created on next publish` });
      } else if (action === 'remove') {
        assignmentsToRemove.push(stale.path);
        result.removed++;
        events.emit({ level: 'success', message: `Removed "${stale.name}" from config` });
      } else if (action === 'exclude') {
        newExclusions.push(stale.assignment_id);
        result.excluded++;
        events.emit({ level: 'success', message: `Excluded "${stale.name}" from sync` });
      } else {
        result.skipped++;
        events.emit({ level: 'plain', message: '  Skipped' });
      }

      events.emit({ level: 'newline' });
    }
  }

  // ── Process settings drift ────────────────────────────────────────────────
  if (inspection.settingsDrift.length > 0) {
    events.emit({ level: 'info', message: `Found ${inspection.settingsDrift.length} assignment(s) with settings drift.` });
    events.emit({ level: 'newline' });

    for (let i = 0; i < inspection.settingsDrift.length; i++) {
      const drift = inspection.settingsDrift[i];
      const issue: PullIssueSettingsDrift = { kind: 'settings-drift', drift, index: i, total: inspection.settingsDrift.length };

      events.emit({ level: 'plain', message: `[${i + 1}/${inspection.settingsDrift.length}] ${drift.assignmentName} (ID: ${drift.assignmentId})` });

      if (drift.assignmentDiffs.length > 0) {
        events.emit({ level: 'plain', message: '  Assignment settings changed in Vocareum:' });
        for (const diff of drift.assignmentDiffs) {
          events.emit({ level: 'plain', message: `    - ${diff.key}: ${formatValue(diff.localValue)} → ${formatValue(diff.remoteValue)}` });
        }
      }
      if (drift.unknownsChanged) {
        events.emit({ level: 'plain', message: '  Unknown settings changed (see end-of-run summary for fields)' });
      }
      if (drift.observedChanged) {
        events.emit({ level: 'plain', message: '  Observed read-only settings changed' });
      }

      for (const partDrift of drift.partsDrift) {
        if (partDrift.diffs.length > 0) {
          events.emit({ level: 'plain', message: `  Part "${partDrift.partName}" settings changed:` });
          for (const diff of partDrift.diffs) {
            events.emit({ level: 'plain', message: `    - ${diff.key}: ${formatValue(diff.localValue)} → ${formatValue(diff.remoteValue)}` });
          }
        }
        if (partDrift.unknownsChanged) {
          events.emit({ level: 'plain', message: `  Part "${partDrift.partName}" unknown settings changed (see end-of-run summary for fields)` });
        }
        if (partDrift.observedChanged) {
          events.emit({ level: 'plain', message: `  Part "${partDrift.partName}" observed read-only settings changed` });
        }
        if (partDrift.rubricsDrift) {
          const { changes, local, remote } = partDrift.rubricsDrift;
          events.emit({
            level: 'plain',
            message: `  Part "${partDrift.partName}" rubrics changed (${local.length} local → ${remote.length} remote):`,
          });
          for (const name of changes.added) {
            events.emit({ level: 'plain', message: `    + ${name} (new on remote)` });
          }
          for (const name of changes.changed) {
            events.emit({ level: 'plain', message: `    ~ ${name} (changed)` });
          }
          for (const name of changes.removed) {
            events.emit({ level: 'plain', message: `    - ${name} (not on remote)` });
          }
          // rubricsEqual compares positionally, so a hand-reordered local list
          // with the same criteria differs by comparison but leaves every
          // describeRubricChanges bucket empty — without this, the header
          // above would be followed by no lines at all.
          if (changes.added.length === 0 && changes.changed.length === 0 && changes.removed.length === 0) {
            events.emit({ level: 'plain', message: '    (order differs)' });
          }
          // Accurate about the limits, not just the mechanism: push can create a
          // criterion missing remotely and update one whose values differ, but it
          // never deletes a remote criterion that's absent locally (an orphan-only
          // drift here — remote has it, local doesn't — is never resolved by push,
          // it will keep showing up on every future pull) and criterion order is
          // immutable server-side (an order-only drift is never resolved either).
          events.emit({ level: 'plain', message: '    (push can create/update criteria from local, but never deletes a remote-only criterion or reorders them)' });
        }
      }

      const action = await resolver.resolveSettingsDriftAction(issue);

      if (action === 'pull') {
        const partSettingsMap = new Map<string, NonNullable<PartSettings>>();
        for (const partDrift of drift.partsDrift) {
          if (partDrift.diffs.length > 0 || partDrift.unknownsChanged || partDrift.observedChanged) {
            partSettingsMap.set(partDrift.partPath, partDrift.remoteSettings);
          }
        }

        const partRubricsMap = new Map<string, Rubric[]>();
        for (const partDrift of drift.partsDrift) {
          if (partDrift.rubricsDrift) {
            partRubricsMap.set(partDrift.partPath, partDrift.rubricsDrift.remote);
          }
        }

        settingsUpdates.set(drift.assignmentPath, {
          assignmentSettings: (drift.assignmentDiffs.length > 0 || drift.unknownsChanged || drift.observedChanged)
            ? drift.remoteAssignmentSettings
            : undefined,
          partSettings: partSettingsMap.size > 0 ? partSettingsMap : undefined,
          partRubrics: partRubricsMap.size > 0 ? partRubricsMap : undefined,
        });

        result.settingsPulled++;
        events.emit({ level: 'success', message: `Will update local settings for "${drift.assignmentName}"` });
      } else if (action === 'keep') {
        // If any part's drift included rubrics, push will create/update criteria
        // to match the kept local config, which can change the part's derived
        // max_points — but push cannot delete a remote-only criterion or reorder
        // criteria, so a kept local deletion or reordering will not be honoured
        // (that drift will keep reappearing on future pulls). Say so explicitly —
        // this is the last message a user sees before that happens.
        const hasRubricsDrift = drift.partsDrift.some((partDrift) => partDrift.rubricsDrift !== undefined);
        const keepMessage = hasRubricsDrift
          ? '  Keeping local settings (will push to Vocareum on next publish; rubric creates/updates apply, but push never deletes a remote-only criterion or reorders them)'
          : '  Keeping local settings (will push to Vocareum on next publish)';
        events.emit({ level: 'plain', message: keepMessage });
      } else {
        result.skipped++;
        events.emit({ level: 'plain', message: '  Skipped' });
      }

      events.emit({ level: 'newline' });
    }
  }

  // ── Announce hash refreshes ───────────────────────────────────────────────
  // Listed before the content-drift prompts so an interactive user sees every
  // change the pull will make. They run in every mode (spec rule 5): they
  // write no file, and the apply-time re-hash below proves them.
  const hashRefresh = inspection.hashRefresh ?? [];
  for (const entry of hashRefresh) {
    events.emit({ level: 'plain', message: `Will refresh the stored hash of ${entry.stateKey}/ (unchanged content; no files are written)` });
  }
  if (hashRefresh.length > 0) { events.emit({ level: 'newline' }); }

  // ── Process content drift ─────────────────────────────────────────────────
  // An assignment whose only finding is a trust drop (#34 D6) has nothing to
  // pull, keep or skip: it is not prompted, and its drop is applied below.
  const promptedDrift = inspection.contentDrift.filter((drift) => drift.partsDrift.some((pd) =>
    pd.fileDiffs.length > 0 || (pd.incompleteDirectories?.length ?? 0) > 0 ||
    (pd.stillIncompleteDirectories?.length ?? 0) > 0 || (pd.hiddenTargetSkipped?.length ?? 0) > 0));
  if (promptedDrift.length > 0) {
    events.emit({ level: 'info', message: `Found ${promptedDrift.length} assignment(s) with content changes on Vocareum.` });
    events.emit({ level: 'newline' });

    for (let i = 0; i < promptedDrift.length; i++) {
      const drift = promptedDrift[i];
      const issue: PullIssueContentDrift = { kind: 'content-drift', drift, index: i, total: promptedDrift.length };

      events.emit({ level: 'plain', message: `[${i + 1}/${promptedDrift.length}] ${drift.assignmentName} (ID: ${drift.assignmentId})` });

      for (const partDrift of drift.partsDrift) {
        const partLabel = partDrift.partPath === '.' ? '' : ` (${partDrift.partName})`;
        events.emit({ level: 'plain', message: `  Content changes${partLabel}:` });

        const modified = partDrift.fileDiffs.filter(f => f.status === 'modified');
        const added = partDrift.fileDiffs.filter(f => f.status === 'added');
        const deleted = partDrift.fileDiffs.filter(f => f.status === 'deleted');

        for (const file of modified) {
          events.emit({ level: 'plain', message: `    ~ ${file.filePath} (modified)` });
        }
        for (const file of added) {
          events.emit({ level: 'plain', message: `    + ${file.filePath} (new on remote)` });
        }
        for (const file of deleted) {
          events.emit({ level: 'plain', message: `    - ${file.filePath} (deleted on remote)` });
        }
        for (const dir of partDrift.incompleteDirectories ?? []) {
          events.emit({ level: 'plain', message: `    ! ${dir}/ (an earlier pull was incomplete; pulling completes it and unblocks push)` });
        }
        for (const dir of partDrift.stillIncompleteDirectories ?? []) {
          events.emit({ level: 'plain', message: `    ! ${dir}/ (still incomplete: some remote files cannot be written locally, so pull cannot finish it and push still refuses it)` });
          // Recorded whatever the user chooses below, so a history entry this
          // run writes for other reasons never says success (round-4 review).
          stillIncompleteSeen.push({
            type: 'file',
            id: path.join(drift.assignmentPath, partDrift.partPath === '.' ? '' : partDrift.partPath, dir),
            error: 'still incomplete: some remote files could not be written locally; push still refuses it',
          });
        }
        for (const filePath of partDrift.hiddenTargetSkipped ?? []) {
          events.emit({ level: 'plain', message: `    ! ${filePath} (not written: a symlink makes it resolve into a dot-named path)` });
        }
        // Not written whatever the user chooses: no answer lets pull write
        // these, so the run is partial (exit 6) and never reads as clean.
        result.filesNotWritten += partDrift.hiddenTargetSkipped?.length ?? 0;
        for (const dir of new Set((partDrift.hiddenTargetSkipped ?? []).map((f) => f.split('/')[0]))) {
          stillIncompleteSeen.push({
            type: 'file',
            id: path.join(drift.assignmentPath, partDrift.partPath === '.' ? '' : partDrift.partPath, dir),
            error: HIDDEN_TARGET_NOT_WRITTEN,
          });
        }
      }

      const action = await resolver.resolveContentDriftAction(issue);

      if (action === 'pull') {
        for (const partDrift of drift.partsDrift) {
          const localBasePath = partDrift.partPath === '.'
            ? drift.assignmentPath
            : path.join(drift.assignmentPath, partDrift.partPath);

          await assertConfinedToWorkspace(workspaceRoot, localBasePath);
          const localBaseAbs = path.resolve(workspaceRoot, localBasePath);

          // Three phases, so a failed write never costs a local file the
          // pull did not need to remove first:
          //   1. write every remote file that no deleted path stands in the way of;
          //   2. unlink the paths the remote deleted;
          //   3. write the rest — those a deleted local file blocks.
          // A throw in phase 1 leaves every deleted file in place (and saves
          // no content_state), exactly as before delete-first ordering.
          const deletedPaths = partDrift.fileDiffs
            .filter(d => d.status === 'deleted')
            .map(d => d.filePath);
          const { first, blocked } = splitWritesByDeletion(partDrift.remoteFiles, deletedPaths);
          const assignmentAbs = path.resolve(workspaceRoot, drift.assignmentPath);

          // Paths skipped at write time because a symlink now resolves them
          // into a dot path (P2): the tree changed since planning.
          const hiddenSkipped = await writeFilesToDirectory(
            assignmentAbs, partDrift.partPath, first, drift.assignmentName, verbose, events);

          for (const filePath of deletedPaths) {
            const { hiddenTarget } = await unlinkDeletedFile(localBaseAbs, filePath, drift.assignmentName, verbose, events);
            if (hiddenTarget) { hiddenSkipped.push(filePath); }
          }

          hiddenSkipped.push(...await writeFilesToDirectory(
            assignmentAbs, partDrift.partPath, blocked, drift.assignmentName, verbose, events));
          result.filesNotWritten += hiddenSkipped.length;
          // Planning-time skips were counted above; their directories are
          // left unsynced below exactly like write-time ones.
          hiddenSkipped.push(...(partDrift.hiddenTargetSkipped ?? []));

          // Scaffold the part's configured directories (parity with import): any
          // declared directory that is empty on the remote — so it received no
          // files above — is created with a .gitkeep, matching what a fresh
          // orphan-import produces. Dirs that received content are left untouched.
          await ensurePartDirectories(
            path.resolve(workspaceRoot, drift.assignmentPath),
            partDrift.partPath,
            partDrift.directories,
            verbose,
            events
          );

          const excludePatterns = publishExcludePatterns(config);
          const directories = new Set<DirectoryType>();
          for (const fileDiff of partDrift.fileDiffs) {
            const dir = fileDiff.filePath.split('/')[0] as DirectoryType;
            directories.add(dir);
          }
          for (const dir of partDrift.incompleteDirectories ?? []) {
            directories.add(dir);
          }
          // The directories this pull would hash, taken before any removal:
          // each skip below is judged against it, whichever removal comes first.
          const wouldHash = new Set(directories);
          const previousState = config.publish_history?.[0]?.content_state ?? {};
          const unsynced = new Set<DirectoryType>();
          // A directory pull wrote into but could not finish does not match
          // Vocareum. Its stored hash is not advanced and the run records a
          // failure (AGENTS.md #9). Its stored source is dropped, so a push
          // that would replace it checks Vocareum's copy first; with no stored
          // value that check never runs, so it is marked incomplete-pull and
          // push refuses it until a pull completes it (#30).
          const leaveUnsynced = (dir: DirectoryType, error: string): void => {
            directories.delete(dir);
            const stateKey = path.join(localBasePath, dir);
            sourceWrites.set(stateKey, null);
            if (!Object.hasOwn(previousState, stateKey)) {
              importedContentState[stateKey] = INCOMPLETE_PULL_MARKER;
            }
            if (unsynced.has(dir)) { return; }
            unsynced.add(dir);
            driftStillIncomplete.push({ type: 'file', id: stateKey, error });
          };
          for (const dir of partDrift.stillIncompleteDirectories ?? []) {
            directories.delete(dir);
            unsynced.add(dir);
            driftStillIncomplete.push({
              type: 'file',
              id: path.join(localBasePath, dir),
              error: 'still incomplete: some remote files could not be written locally; push still refuses it',
            });
          }
          for (const dir of new Set(hiddenSkipped.map((f) => f.split('/')[0] as DirectoryType))) {
            leaveUnsynced(dir, HIDDEN_TARGET_NOT_WRITTEN);
          }
          // Another skip (#30) matters only where this pull wrote: a skip in a
          // directory with nothing else to pull keeps its stored hash and
          // stays a warning.
          const skipsByDir = new Map<DirectoryType, UnsyncedSkip[]>();
          for (const skip of partDrift.unsyncedSkips ?? []) {
            const dir = skip.path.split('/')[0] as DirectoryType;
            skipsByDir.set(dir, [...(skipsByDir.get(dir) ?? []), skip]);
          }
          for (const [dir, skips] of skipsByDir) {
            if (!wouldHash.has(dir)) { continue; }
            result.filesNotWritten += skips.filter((s) => s.remote).length;
            result.directoriesNotSynced += 1;
            leaveUnsynced(dir, SKIPPED_NOT_SYNCED);
          }

          for (const dir of directories) {
            const stateKey = path.join(localBasePath, dir);
            const dirPath = path.join(localBaseAbs, dir);
            try {
              // A refused link throws here: the stored hash is not advanced (spec R4).
              const hash = await calculateDirectoryHash(
                dirPath, excludePatterns, { workspaceRoot, configPath: absConfigPath, assignmentPath: drift.assignmentPath },
              );
              importedContentState[stateKey] = hash;
              sourceWrites.set(stateKey, sourceWriteFor(partDrift.directoryReads?.[dir], hash));
            } catch (error) {
              // A refused link: pull wrote into the directory but cannot hash
              // it, so the stored hash no longer describes the disk and the
              // stored trust in Vocareum's copy is dropped (constraint 9, G6).
              if (error instanceof SymlinkRefusedError) {
                sourceWrites.set(stateKey, null);
                if (Object.hasOwn(config.publish_history?.[0]?.content_source ?? {}, stateKey)) {
                  rehashDroppedSource = true;
                  result.sourcesDropped++;
                  events.emit({
                    level: 'warn',
                    message: `${stateKey}/: pull wrote into it but a symlink in it is refused (${error.refusal.case}: ` +
                      `${error.refusal.path}), so its stored hash was not advanced; ` +
                      `the next push that uploads this directory checks Vocareum's copy first`,
                  });
                }
              }
              // Otherwise the directory may not exist.
            }
          }
        }

        const pulledSomething = drift.partsDrift.some(
          pd => pd.fileDiffs.length > 0 || (pd.incompleteDirectories?.length ?? 0) > 0
        );
        if (pulledSomething) {
          result.contentPulled++;
          events.emit({ level: 'success', message: `Pulled content changes for "${drift.assignmentName}"` });
        }
      } else if (action === 'keep') {
        events.emit({ level: 'plain', message: '  Keeping local files (will push to Vocareum on next push)' });
      } else {
        result.skipped++;
        events.emit({ level: 'plain', message: '  Skipped' });
      }

      events.emit({ level: 'newline' });
    }
  }

  // ── Drop trust (#34 D6) ───────────────────────────────────────────────────
  // Whatever the action, including skip and keep: Vocareum's copy of a linked
  // file differs from local (or the link does not follow), so the stored
  // hash no longer describes Vocareum. Applied after every content write, so
  // nothing above re-sets these sources; hash refresh never covers them (the
  // check omitted their directories).
  const previousSources = config.publish_history?.[0]?.content_source ?? {};
  let trustDropped = false;
  for (const drift of inspection.contentDrift) {
    for (const partDrift of drift.partsDrift) {
      for (const key of partDrift.trustDrops ?? []) {
        sourceWrites.set(key, null);
        if (Object.hasOwn(previousSources, key)) {
          trustDropped = true;
          result.sourcesDropped++;
          events.emit({
            level: 'info',
            message: `${key}/: a linked path in it was not proven equal to Vocareum's copy; ` +
              `the next push that uploads this directory checks Vocareum's copy first`,
          });
        }
      }
    }
  }

  // ── Apply hash refreshes ──────────────────────────────────────────────────
  const refreshExcludes = publishExcludePatterns(config);
  for (const entry of hashRefresh) {
    // A directory a content-drift pull just rehashed already has its value.
    if (importedContentState[entry.stateKey] !== undefined) { continue; }
    // Spec rule 4: no blind blessing. The directory must still be there and
    // hash to what the check compared, or a file edited (or the directory
    // removed) while a prompt was open would be recorded as pushed.
    const current = await directoryHashIfPresent(
      entry.directoryAbs, refreshExcludes, { workspaceRoot, configPath: absConfigPath, assignmentPath: entry.assignmentPath },
    );
    if (current === entry.hash) {
      importedContentState[entry.stateKey] = current;
      sourceWrites.set(entry.stateKey, sourceWriteFor(entry.read, current));
      result.hashesRefreshed++;
      // A current hash refreshed only to restore a dropped or missing source.
      const sourceOnly = config.publish_history?.[0]?.content_state?.[entry.stateKey] === current;
      events.emit({
        level: 'info',
        message: sourceOnly
          ? `Restored the stored source of ${entry.stateKey}/: Vocareum's copy matches its stored hash (no files changed)`
          : `Refreshed the stored hash of ${entry.stateKey}/ (no files changed)`,
      });
    } else {
      events.emit({ level: 'info', message: `${entry.stateKey}/ changed during the pull; its stored hash was not refreshed` });
    }
  }

  emitOwnLayoutUnproven(ctx, layouts);

  // ── Write config updates ──────────────────────────────────────────────────
  const hasChanges = newAssignments.length > 0 ||
    newExclusions.length > 0 ||
    assignmentsToRemove.length > 0 ||
    assignmentsToReset.length > 0 ||
    settingsUpdates.size > 0;

  // Deduplicate: an accepted part is in both lists.
  const stillIncompleteFailures = [...new Map(
    [...driftStillIncomplete, ...stillIncompleteSeen].map(f => [f.id, f])
  ).values()];
  // A history entry written while some drift check was skipped (for example
  // one recording a refresh) must not read as a clean run (AGENTS.md #9).
  // Still-incomplete directories are already listed above, one file entry
  // each; their skip is the same cause and is not recorded twice.
  const stillIncompleteSkips = new Set(inspection.contentDrift.flatMap(drift => drift.partsDrift
    .filter(pd => (pd.stillIncompleteDirectories?.length ?? 0) > 0)
    .map(pd => `${drift.assignmentName}\0${stillIncompleteReason(pd.stillIncompleteDirectories ?? [])}`)));
  const driftCheckSkips: HistoryFailedEntity[] = (inspection.contentDriftIncomplete ?? [])
    .filter(skip => !stillIncompleteSkips.has(`${skip.assignmentName}\0${skip.reason}`))
    .map(skip => ({
      type: 'assignment',
      id: skip.assignmentName,
      error: `content drift check skipped: ${skip.reason}`,
    }));
  const historyFailed: HistoryFailedEntity[] = [
    ...importFailures, ...stillIncompleteFailures, ...driftCheckSkips, ...historyFailuresFor(importMisses),
  ];

  let newPublishHistory: PublishHistory[] | undefined;
  // A skipped or kept check writes nothing on its own (the help promises no
  // changes then); only an entry written for other reasons reports it.
  // A dropped source is a change to record, even with nothing else written.
  if (Object.keys(importedContentState).length > 0 || importFailures.length > 0 || driftStillIncomplete.length > 0 ||
      trustDropped || rehashDroppedSource) {
    const commitSha = await getCommitSha(workspaceRoot).catch(() => 'unknown');
    const gitUserName = await getGitUserName(workspaceRoot).catch(() => null);
    const publishedBy = gitUserName ?? 'pull-command';

    const previousEntry = config.publish_history?.[0];
    const previousContentState = previousEntry?.content_state ?? {};
    const mergedContentState = {
      ...previousContentState,
      ...importedContentState,
    };
    // Carried like content_state: every key this run wrote gets its source
    // written or deleted in the same step; the rest keep theirs.
    const mergedContentSource: Record<string, ContentSource> = { ...previousEntry?.content_source };
    for (const [key, source] of sourceWrites) {
      if (source === null) {
        delete mergedContentSource[key];
      } else {
        mergedContentSource[key] = source;
      }
    }

    const historyEntry: PublishHistory = {
      timestamp: new Date().toISOString(),
      commit_sha: commitSha,
      published_by: publishedBy,
      // An import that missed files is a failed run, recorded as one (AGENTS.md
      // #9). Its directories carry INCOMPLETE_PULL_MARKER, not a hash.
      // A run with any miss or failed import is failed, even if others succeeded.
      // A skipped drift check is failed too: its directories were not proven.
      status: historyFailed.length > 0 ? 'failed' : 'success',
      content_state: mergedContentState,
      ...(Object.keys(mergedContentSource).length > 0 ? { content_source: mergedContentSource } : {}),
      // Push owns these and seeds its next run from the newest entry: a pull
      // entry that dropped them would make the next push re-send every
      // accepted-unverified setting and re-plan size-tracked files.
      ...(previousEntry?.settings_state !== undefined ? { settings_state: previousEntry.settings_state } : {}),
      ...(previousEntry?.file_size_state !== undefined ? { file_size_state: previousEntry.file_size_state } : {}),
      ...(historyFailed.length > 0 ? { failed: historyFailed } : {}),
    };

    newPublishHistory = [historyEntry];
  }

  if (hasChanges || newPublishHistory) {
    const assignmentUpdates: Partial<Assignment>[] = [...newAssignments];

    for (const [assignmentPath, updates] of settingsUpdates) {
      const existingAssignment = config.assignments.find(a => a.path === assignmentPath);
      if (!existingAssignment) { continue; }

      const assignmentUpdate: Partial<Assignment> = {
        path: assignmentPath,
      };

      if (updates.assignmentSettings) {
        const mergedSettings = {
          ...existingAssignment.settings,
          ...updates.assignmentSettings,
        };
        clearObservedTopLevelSettings(mergedSettings, OBSERVED_ASSIGNMENT_SETTING_KEYS);
        dropTypedCopiesOfUnreadableRemote(mergedSettings, updates.assignmentSettings._unknown_settings);
        if (updates.assignmentSettings._unknown_settings === undefined) {
          delete mergedSettings._unknown_settings;
        }
        if (updates.assignmentSettings._observed_settings === undefined) {
          delete mergedSettings._observed_settings;
        }
        assignmentUpdate.settings = mergedSettings;
      }

      const hasPartUpdates =
        (updates.partSettings?.size ?? 0) > 0 || (updates.partRubrics?.size ?? 0) > 0;

      if (hasPartUpdates) {
        assignmentUpdate.parts = existingAssignment.parts.map(part => {
          let nextPart = part;

          const newPartSettings = updates.partSettings?.get(part.path);
          if (newPartSettings) {
            const mergedPartSettings = {
              ...part.settings,
              ...newPartSettings,
            };
            clearObservedTopLevelSettings(mergedPartSettings, OBSERVED_PART_SETTING_KEYS);
            dropTypedCopiesOfUnreadableRemote(mergedPartSettings, newPartSettings._unknown_settings);
            if (newPartSettings._unknown_settings === undefined) {
              delete mergedPartSettings._unknown_settings;
            }
            if (newPartSettings._observed_settings === undefined) {
              delete mergedPartSettings._observed_settings;
            }
            nextPart = { ...nextPart, settings: mergedPartSettings };
          }

          // An absent map entry means "no rubric drift for this part" (leave
          // it untouched); a present-but-empty array means "remote has none",
          // so the key is removed rather than replaced with [].
          const newRubrics = updates.partRubrics?.get(part.path);
          if (newRubrics) {
            if (newRubrics.length > 0) {
              // Remote is authoritative on pull: replace wholesale, never merge.
              // A merge would resurrect criteria deleted in the Vocareum UI.
              nextPart = { ...nextPart, rubrics: newRubrics };
            } else {
              // Delete on a copy rather than destructuring off a rest sibling:
              // .eslintrc.js sets no-unused-vars with argsIgnorePattern only, which
              // does not cover variables, and ignoreRestSiblings defaults to false —
              // `const { rubrics: _x, ...rest }` would fail `npm run lint`. This also
              // matches how the settings branch above clears keys.
              const partWithoutRubrics = { ...nextPart };
              delete partWithoutRubrics.rubrics;
              nextPart = partWithoutRubrics;
            }
          }

          return nextPart;
        });
      }

      assignmentUpdates.push(assignmentUpdate);
    }

    await session.applyConfigUpdate({
      assignments: assignmentUpdates.length > 0 ? assignmentUpdates : undefined,
      excluded_assignments: newExclusions.length > 0 ? newExclusions : undefined,
      remove_assignments: assignmentsToRemove.length > 0 ? assignmentsToRemove : undefined,
      reset_assignment_ids: assignmentsToReset.length > 0 ? assignmentsToReset : undefined,
      publish_history: newPublishHistory,
    });

    events.emit({ level: 'info', message: 'Updated vocareum.yaml' });
  }

  return result;
}
