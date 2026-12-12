/**
 * Internal State Types
 *
 * Types used for validation, reconciliation, and publish operations.
 */

import type { Assignment, Part, DirectoryType, Config } from './config';
import type { RubricSyncPlan, RemoteRubric } from './api';
import type { DirectoryBlockedReason } from '../core/diagnostics';
import type { ContentSource, LayoutSource } from '../core/provenance';
import type { FollowedLink, FollowOptions } from '../utils/upload-tree';

/**
 * A directory push refuses to upload, and why. `dir` is the path within the
 * part; every consumer that builds a path or a list from blocks takes `.dir`.
 */
export interface BlockedDirectory {
  dir: DirectoryType;
  reason: DirectoryBlockedReason;
  /** `layout-unverified` only: which check refused it (picks the message). */
  check?: 'mismatch' | 'zip' | 'layout-unknown';
  /** `layout-unverified` and `hidden-check-incomplete`: the sanitized reason
   *  shown in the message. `symlink`: `"<case>: <link path>"`, the refusal case
   *  (`outside`, `dot-key`, ...) and the link's path within the directory. */
  detail?: string;
  /** `hidden-files` only: the first 20 remote dot paths an upload would destroy, collapsed to their first dot segment. */
  paths?: string[];
  /** `hidden-files` only: the total number of such paths (may exceed `paths.length`). */
  count?: number;
  /** `hidden-files` only: copying the remote files into the repository could
   *  clear the refusal (none is under `.git/` or push-excluded), decided on
   *  the uncollapsed remote paths. Picks the message's advice. */
  copyable?: boolean;
}

/**
 * Validation error types
 */
export type ValidationErrorType =
  | 'missing_folder'
  | 'missing_yaml_entry'
  | 'invalid_structure'
  | 'missing_course'
  | 'invalid_id';

/**
 * Validation warning types
 */
export type ValidationWarningType =
  | 'orphaned_folder'
  | 'orphaned_assignment'
  | 'optional_dir_missing';

/**
 * Validation error with fix suggestion
 */
export interface ValidationError {
  type: ValidationErrorType;
  path: string;
  message: string;
  fix?: string;
}

/**
 * Validation warning
 */
export interface ValidationWarning {
  type: ValidationWarningType;
  path: string;
  message: string;
}

/**
 * Result of validation operation
 */
export interface ValidationResult {
  valid: boolean;
  errors: ValidationError[];
  warnings: ValidationWarning[];
}

/**
 * Action types for reconciliation
 */
export type ActionType = 'create' | 'update' | 'skip' | 'error';

/**
 * Part action in reconciliation plan
 */
export interface PartAction {
  type: ActionType;
  part: Part;
  contentChanged: boolean;
  changedDirectories?: DirectoryType[];
  /**
   * Per-directory hashes computed by the reconciler during change detection.
   * Keys are directory names (e.g. 'startercode'); values are the SHA-256
   * hashes produced by calculateDirectoryHash with the effective exclude
   * patterns. planPush reads these instead of recomputing (Stage 1a Fix 3).
   * Set on create actions too, so a refused link is known before display.
   */
  dirHashes?: Record<string, string>;
  /** True when part metadata (name) differs from remote and needs updating */
  metadataChanged?: boolean;
  /**
   * cleanup_time is set locally but this part does not store it (Elite
   * architecture reading back 0). The part payload must then omit it, so a
   * push sent for another setting does not carry it either.
   */
  cleanupTimeIgnored?: boolean;
  /** Directories push must not upload, each with its reason:
   *  - `incomplete-pull`: the last pull of it was incomplete (INCOMPLETE_PULL_MARKER
   *    in content_state). Uploading it with reset:1 would delete the remote files
   *    the pull missed.
   *  - `container-asnlib`: `asnlib` on a course not positively Elite, where an
   *    upload could replace the `docs`/`data` aliases it holds.
   *  - `layout-unverified`: its stored hash is untrusted and could not be
   *    verified against Vocareum's copy (`check` says why).
   *  - `symlink`: a link in it is refused (spec R3; `detail` names the case
   *    and the link). Judged on every configured directory, changed or not.
   *  Never in `changedDirectories`. */
  blockedDirectories?: BlockedDirectory[];
  /** The links each directory in `changedDirectories` follows (spec R5), keyed
   *  by directory; only directories with at least one. Absent when none.
   *  Computed by the reconciler before planPush displays anything, on create
   *  as on update. */
  followedLinks?: Partial<Record<DirectoryType, FollowedLink[]>>;
  /** Create only: the planned directories of a part this push creates, sorted.
   *  The part has nothing to list at planning, so executePush runs the
   *  hidden-files guard on each after the template copy and before its
   *  upload (spec U7). Set by push planning only. */
  guardAfterCreate?: DirectoryType[];
  /** Update only: directories whose `hidden-files` refusal the user allowed
   *  with `--replace-hidden` (spec C1), each with the reported dot paths the
   *  upload will delete (the first 20, collapsed) and `count`, the total.
   *  They stay in `changedDirectories` with their real hashes. Set by push
   *  planning only. */
  hiddenReplaced?: { dir: DirectoryType; paths: string[]; count: number }[];
  /** Update only: planned directories the hidden-files guard passed without
   *  reading Vocareum, because nothing in them would be uploaded. Execution
   *  refuses one that has files by then (FW5). Sorted. Set by push planning only. */
  emptyAtPlan?: DirectoryType[];
  /** The architecture whose paths this part's uploads use: configured, proven
   *  from the part's root, or the labtype guess. Set by push planning only. */
  apiArchitecture?: 'elite' | 'container';
  /** How `apiArchitecture` was established. Set by push planning only. */
  layoutSource?: LayoutSource;
  /** The refusal message for a `container-asnlib` block, naming the evidence
   *  (or its absence) the reconciler saw. Shown in the plan summary and emitted
   *  as `directory_blocked` by executePush. */
  asnlibRefusal?: string;
  /** Rubric work this part needs, when rubric sync is enabled and the part has
   *  `rubrics` in config. Present only when non-empty — a part whose rubrics already
   *  match carries no plan and stays a `skip`. */
  rubricPlan?: RubricSyncPlan;
  /** The part's remote rubric rows as read during reconciliation, carried so the push
   *  confirmation can project the point total without a second fetch. */
  remoteRubrics?: RemoteRubric[];
  /** Set when the rubric read at plan time failed (403, body-encoded failure, pagination
   *  shortfall, etc.) — the error message. `rubricPlan` stays undefined in this case, but
   *  this must still reach execute: a green push that silently migrated no points is the
   *  failure this feature exists to prevent, so a part with no other drift is promoted to
   *  `update` (never a bare `skip`) when this is set, and executePush fails the run. */
  rubricReadFailed?: string;
  reason?: string;
}

/**
 * Assignment action in reconciliation plan
 */
export interface AssignmentAction {
  type: ActionType;
  assignment: Assignment;
  parts: PartAction[];
  reason?: string;
  willCreate?: boolean;
  templateId?: string;
  /** Course ID where the template assignment exists (for cross-course templates) */
  templateCourseId?: string;
  /** True when assignment_id was discovered via name lookup and should be persisted */
  idDiscoveredByName?: boolean;
  /** True when part_ids were discovered and should be persisted */
  partIdsDiscovered?: boolean;
  /** True when assignment metadata differs from remote and needs updating */
  assignmentMetadataChanged?: boolean;
  /**
   * Vocareum's stored peer_review_toggle, when the reconciler read it. A config
   * that sets peer options without the toggle is checked against this: the
   * API rejects a true option while the stored toggle is off.
   */
  remotePeerReviewToggle?: boolean;
}

/**
 * Course action in reconciliation plan
 */
export interface CourseAction {
  type: ActionType;
  reason?: string;
}

/**
 * Summary of reconciliation plan
 */
export interface ReconciliationSummary {
  coursesToUpdate: number;
  assignmentsToCreate: number;
  assignmentsToUpdate: number;
  assignmentsWithDiscoveredIds: number;
  assignmentsToSkip: number;
  partsToCreate: number;
  partsToUpdate: number;
  estimatedApiCalls: number;
}

/**
 * Full reconciliation plan
 */
export interface ReconciliationPlan {
  config: Config;
  course: CourseAction;
  assignments: AssignmentAction[];
  summary: ReconciliationSummary;
  orphanedInVocareum: OrphanedEntity[];
  /** Assignments in config but deleted from Vocareum */
  staleInConfig: StaleAssignment[];
}

/**
 * Part mapping between config and API
 */
export interface PartMapping {
  configPart: Part;
  apiPartId: string;
  seqnum: string;
}

/**
 * Created entity record
 */
export interface CreatedEntity {
  type: 'assignment' | 'part';
  id: string;
  parts?: string[];
}

/**
 * Updated entity record
 */
export interface UpdatedEntity {
  type: 'assignment' | 'part';
  id: string;
  parts?: string[];
}

/**
 * Skipped entity record
 */
export interface SkippedEntity {
  type: 'assignment' | 'part';
  id: string;
  reason: string;
}

/**
 * Failed entity record
 */
export interface FailedEntity {
  type: 'assignment' | 'part' | 'file';
  id: string;
  error: unknown;
}

/**
 * Deleted entity record (for sync_deletes)
 */
export interface DeletedEntity {
  type: 'file';
  path: string;
  partId: string;
}

/**
 * Orphaned entity in Vocareum (not in config)
 */
export interface OrphanedEntity {
  type: 'assignment';
  id: string;
  name: string;
  message: string;
}

/**
 * Stale assignment in config (deleted from Vocareum)
 */
export interface StaleAssignment {
  assignment_id: string;
  name: string;
  path: string;
}

/**
 * Result of publish operation
 */
export interface PublishResult {
  success: boolean;
  created: CreatedEntity[];
  updated: UpdatedEntity[];
  skipped: SkippedEntity[];
  failed: FailedEntity[];
  deleted?: DeletedEntity[];
  orphanedInVocareum?: OrphanedEntity[];
  configUpdates?: {
    assignments?: Partial<Assignment>[];
  };
  contentState: Record<string, string>;
  /**
   * Who produced each `contentState` value, keyed the same way. Starts from the
   * previous entry's `content_source`; written or deleted beside every
   * `contentState` write (spec "Hash provenance", writer table).
   */
  contentSource: Record<string, ContentSource>;
  summary: string;
}

/**
 * Options for publish operation
 */
export interface PublishOperationOptions {
  dryRun?: boolean;
  nonInteractive?: boolean;
  autoCommit?: boolean;
  syncDeletes?: boolean;
  onMissingId?: 'skip' | 'abort';
  abortOnError?: boolean;
  configPath?: string;
  /** Absolute directory assignment/part paths resolve against (defaults to cwd) */
  workspaceRoot?: string;
  assignment?: string;
  part?: string;
  forceAll?: boolean;
  verbose?: boolean;
}

/**
 * Options for upload operation
 */
export interface UploadOptions {
  excludePatterns?: string[];
  /**
   * The user's own exclude_patterns (no built-in defaults). Remote paths they
   * match, or whose descendants they could match, are never deleted.
   */
  userExcludePatterns?: string[];
  forceAll?: boolean;
  syncDeletes?: boolean;
  /**
   * Exact remote-relative paths approved by the push intent for this directory.
   * When supplied (including an empty array), syncDirectory must not relist.
   */
  plannedDeletePaths?: string[];
  concurrency?: number;
  /** Absolute confinement boundary for local reads (defaults to cwd) */
  workspaceRoot?: string;
  /**
   * The upload map, already walked and checked against the plan's hash. When
   * given, it is what is uploaded and hashed: the directory is not read again,
   * so the bytes sent are the bytes the caller compared (spec G5).
   */
  files?: Record<string, Buffer>;
  /**
   * How links are judged when the uploader walks the directory itself (no
   * `files`). Defaults to `{ workspaceRoot }`; push passes the config path and
   * assignment path, as planning does.
   */
  follow?: FollowOptions;
  /** Course workspace architecture — determines API path prefix for file listing */
  architecture?: 'elite' | 'container';
  /** How `architecture` was established (the push intent's `layoutSource`). */
  layoutSource?: LayoutSource;
  onProgress?: (progress: UploadProgress) => void;
}

/**
 * Upload progress information
 */
export interface UploadProgress {
  directory: DirectoryType;
  current: number;
  total: number;
  fileName: string;
}

/**
 * Fix action types
 */
export type FixType = 'add_yaml' | 'create_folder' | 'remove_yaml';

/**
 * Fix action to apply
 */
export interface Fix {
  type: FixType;
  path: string;
  assignment?: {
    name: string;
    numParts: number;
  };
}

/**
 * Options for fix operation
 */
export interface FixOptions {
  nonInteractive?: boolean;
  generateYaml?: boolean;
  createFolders?: boolean;
}
