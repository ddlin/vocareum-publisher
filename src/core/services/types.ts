import type { Config, DirectoryType, PublishHistory } from '../../types/config';
import type { ReconciliationPlan, BlockedDirectory } from '../../types/state';
import type { RubricSyncPlan } from '../../types/api';
import type { PullZipSettings } from '../../utils/zip-switches';
import type { LayoutSource } from '../provenance';

// Per-invocation options (NOT in the context — the context is the durable
// environment; the request is what this call does). Mirror today's options.
export interface PushRequest {
  dryRun?: boolean; nonInteractive?: boolean; autoCommit?: boolean;
  syncDeletes?: boolean; onMissingId?: 'skip' | 'abort'; abortOnError?: boolean;
  assignment?: string; part?: string; forceAll?: boolean; verbose?: boolean;
  /**
   * Internal single-session compatibility switch. The CLI resolves deletions
   * after upload, preserving its historical API-call order. Detached callers
   * omit this so exact delete paths are captured before confirmation.
   */
  deferDeleteResolution?: boolean;
  /**
   * `--replace-hidden` values (spec C1): `<assignment>/<part>/<dir>` keys or
   * bare directory names whose `hidden-files` refusal on an existing part may
   * proceed. A value that names no directory planned for upload on an
   * existing part is a usage error.
   */
  replaceHidden?: string[];
}
export interface PullRequest {
  batch?: boolean; nonInteractive?: boolean; skipContent?: boolean;
  content?: boolean; assignment?: string[]; part?: string[]; verbose?: boolean;
  /** Zip download settings, resolved by the command before any request.
   *  Absent: every directory is walked file by file, as before. */
  zip?: PullZipSettings;
}

// Canonical, immutable description of EVERY intended mutation (review P0 #1/#3).
// Derived from the reconciliation plan; this — not result types — is what the
// fingerprint hashes and what executePush consumes.
export type AssignmentAction = 'create' | 'update' | 'skip';
export interface PartIntent {
  partId: string | null;                       // null = to be created
  path: string;
  settingsPayload?: Record<string, unknown>;   // canonical settings to PUT
  contentHashes: Record<string, string>;       // per-directory hash of intended upload
  /** Exact `directory/relative-path` files approved for deletion. Empty means none. */
  deletePaths?: string[];
  /** Deletion sets that can only be resolved after a new assignment is copied. */
  reconcileDeleteDirectories?: string[];
  /** Rubric criteria executePush will create/update on this part. Included in the
   *  fingerprint (see plan-fingerprint.ts) so a maxscore change shifts it. */
  rubricPlan?: RubricSyncPlan;
  /** Set when the plan-time rubric read for this part failed. Carried through so
   *  executePush can fail the run instead of reporting success having migrated no
   *  points; included in the fingerprint so a newly-failing/newly-recovering read
   *  shifts it. */
  rubricReadFailed?: string;
  /** Directories push refuses, with the reason (`incomplete-pull`,
   *  `container-asnlib` or `layout-unverified`, with its check and detail).
   *  executePush reports and refuses each; included in the fingerprint
   *  (AGENTS.md #15), reason and all. */
  blockedDirectories?: BlockedDirectory[];
  /** Directories of a part created in this push that executePush checks for
   *  remote dot paths after the template copy, before uploading (spec U7).
   *  Sorted; in the fingerprint (AGENTS.md #15): the marker, not a result. */
  guardAfterCreate?: DirectoryType[];
  /** Directories whose `hidden-files` refusal `--replace-hidden` allowed, with
   *  the dot paths the upload deletes (spec C1) and their total `count`.
   *  Sorted by dir; in the fingerprint (AGENTS.md #15). */
  hiddenReplaced?: { dir: DirectoryType; paths: string[]; count: number }[];
  /** Directories planned with an empty upload map, so the hidden-files guard
   *  did not read Vocareum's copy. executePush refuses any that has files to
   *  upload by then. Sorted; in the fingerprint (AGENTS.md #15). */
  emptyAtPlan?: DirectoryType[];
  /** The API path family every read and upload of this part uses. Execution
   *  never resolves it again (spec "Push"). */
  apiArchitecture: 'elite' | 'container';
  /** How `apiArchitecture` was established: the configured value, the part's
   *  own root listing, or the labtype guess. */
  layoutSource: LayoutSource;
}
export interface AssignmentIntent {
  path: string;
  name: string;
  assignmentId: string | null;                 // null = create-from-template
  templateAssignmentId?: string;               // template assignment identity for creation
  templateCourseId?: string;                   // course the template lives in (cross-course creation)
  action: AssignmentAction;
  settingsPayload?: Record<string, unknown>;
  parts: PartIntent[];
}
export interface PushIntent {
  assignments: AssignmentIntent[];
  /** Canonical course-settings payload that executePush will send (populated when coursesToUpdate > 0). */
  courseSettings?: Record<string, unknown>;
}

export interface RemoteAssumption {
  assignmentPath: string;
  assignmentId: string | null;
  exists: boolean;                             // false for a planned create (duplicate guard)
  partIds: string[];
}
export interface PushPreconditions {
  configDigest: string;                        // hash of persisted YAML text
  contentHashes: Record<string, string>;       // local dir hashes plan was computed from
  assignmentIds: string[];
  partIds: string[];
  remoteAssumptions: RemoteAssumption[];
}
export interface PushPlan {
  intent: PushIntent;
  preconditions: PushPreconditions;
  semanticFingerprint: string;                 // hash of the WHOLE intent (Task 9)
  summary: string;
  /** True when there is at least one change to push (course, assignment, part, or ID discovery). */
  hasChanges: boolean;
  /**
   * Plain-data context needed for persistence and result reporting. Remote
   * mutations remain governed by `intent`.
   */
  execution: {
    reconciliation: ReconciliationPlan;
    workingConfig: Config;
    lastHistory?: PublishHistory;
  };
}
