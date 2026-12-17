/**
 * Status Service — pure data computation, no human rendering.
 *
 * `inspectStatus` returns a `StatusReport` capturing all information needed to
 * render the status command in any format (human, JSON). It MUST NOT emit human
 * log lines; the JSON path depends on this invariant (P1 #7).
 *
 * IMPORTANT: This file MUST NOT import logger or LoggerEventSink.
 */

import { getCurrentBranch, getCommitSha, hasUncommittedChanges, isGitRepo } from '../../utils/git';
import { scanLocalContent, latestHistoryEntry } from '../local-scan';
import type { AssignmentScan, LocalScanResult } from '../local-scan';
import type { ApiTargetFacts, StatusContext } from './context';
import type { EventSink } from './event-sink';

export interface InspectStatusOptions {
  /**
   * When true, run `scanLocalContent` to populate `assignments` and `summary`
   * (used by `status --json`). When false or omitted, the scan is skipped and
   * `assignments` is an empty array — the human renderer derives counts from
   * config-supplied options instead. Skipping keeps human `status` fast and
   * avoids unnecessary filesystem traversal.
   */
  scanContent?: boolean;
}

/**
 * Version of the status JSON payload. The shared envelope has its own string
 * schema_version; this numeric version tracks only the status payload shape.
 */
const STATUS_JSON_SCHEMA_VERSION = 2;

// ---------------------------------------------------------------------------
// StatusReport — mirrors today's JSON document shape exactly
// ---------------------------------------------------------------------------

export interface StatusReport {
  schema_version: typeof STATUS_JSON_SCHEMA_VERSION;
  /** Statuses cover CONTENT change detection only (settings drift needs the API). */
  scope: 'content';
  generated_at: string;
  config_path: string;
  course: {
    org_id: string;
    course_id: string;
  };
  auth: {
    mode: 'token' | 'oauth';
    configured: boolean;
  };
  /** API host pull/push would target (additive field; null if not resolved). */
  api: ApiTargetFacts | null;
  runtime: string;
  git: { repo: true; branch: string; commit: string; dirty: boolean } | { repo: false };
  last_push: {
    timestamp: string;
    status: string;
    published_by: string;
    commit_sha: string;
  } | null;
  assignments: AssignmentScan[];
  summary: LocalScanResult['summary'];
}

function hasNonEmptyId(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Compute the full status report from the workspace described by `ctx`.
 * Returns pure data — no human rendering, no logger calls.
 *
 * Pass `{ scanContent: true }` (i.e. `--json`) to populate `assignments` and
 * `summary` via a local filesystem scan. Omitting it (the human path) skips
 * the scan for performance — `assignments` will be an empty array and
 * `summary` will be all-zeros; the human renderer reads counts from its own
 * config-derived options instead.
 */
export async function inspectStatus(ctx: StatusContext, opts: InspectStatusOptions = {}): Promise<StatusReport> {
  const { configPath, workspaceRoot, persistedConfig: config } = ctx;
  const { authMode, credentialsConfigured, ci, ciProvider } = ctx.runtime;

  const runtimeLabel = ci ? `CI (${ciProvider ?? 'unknown'})` : 'local';

  const lastPush = latestHistoryEntry(config);

  const insideRepo = await isGitRepo(workspaceRoot);
  let branch = 'n/a';
  let commit = 'n/a';
  let dirty = false;
  if (insideRepo) {
    try {
      branch = await getCurrentBranch(workspaceRoot);
    } catch {
      branch = 'unknown';
    }
    try {
      commit = await getCommitSha(workspaceRoot);
    } catch {
      commit = 'none';
    }
    dirty = await hasUncommittedChanges(workspaceRoot);
  }

  const emptySummary: LocalScanResult['summary'] = {
    synced: 0, needs_publish: 0, unknown: 0, pending_create: 0, unlinked: 0, error: 0,
  };

  let assignments: AssignmentScan[] = [];
  let summary: LocalScanResult['summary'] = emptySummary;

  if (opts.scanContent === true) {
    const scan = await scanLocalContent(config, workspaceRoot, configPath);
    for (const d of scan.diagnostics) {
      ctx.events.emit({ level: d.level, code: d.code, message: d.message, data: d.data });
    }
    assignments = scan.assignments;
    summary = scan.summary;
  }

  return {
    schema_version: STATUS_JSON_SCHEMA_VERSION,
    scope: 'content',
    generated_at: new Date().toISOString(),
    config_path: configPath,
    course: {
      org_id: config.vocareum.org_id,
      course_id: config.vocareum.course_id,
    },
    auth: { mode: authMode, configured: credentialsConfigured },
    api: ctx.runtime.api ?? null,
    runtime: runtimeLabel,
    git: insideRepo ? { repo: true, branch, commit, dirty } : { repo: false },
    last_push: lastPush === undefined ? null : {
      timestamp: lastPush.timestamp,
      status: lastPush.status ?? 'success',
      published_by: lastPush.published_by,
      commit_sha: lastPush.commit_sha,
    },
    assignments,
    summary,
  };
}

/** One row in the verbose Assignment Details section, derived from config. */
export interface AssignmentDetailRow {
  /** Relative path from the workspace root (same as config `path`). */
  path: string;
  /** assignment_id from config, or null/empty string if not yet linked. */
  assignmentId: string | null | undefined;
  /** Number of parts whose `part_id` is a non-empty string. */
  linkedParts: number;
  /** Total number of parts listed in config. */
  totalParts: number;
}

export interface RenderStatusHumanOptions {
  verbose?: boolean;
  /** Total configured templates (legacy + new). Required for human rendering. */
  templateCount: number;
  /** Number of excluded assignment IDs. Required for human rendering. */
  excludedCount: number;
  /** content_state keys an incomplete pull marked (push refuses them). Read
   *  from config, so the human path stays scan-free (AGENTS.md #16). */
  incompleteDirectories?: string[];
  /**
   * Config-derived assignment/part counts. Callers MUST compute these from
   * the persisted config (not from `report.assignments`) so that human status
   * does not depend on a content scan.
   */
  assignmentCount: number;
  linkedAssignmentCount: number;
  totalPartCount: number;
  linkedPartCount: number;
  /**
   * Per-assignment detail rows for the verbose section. Callers MUST compute
   * these from config (not from `report.assignments`) so that `--verbose` on
   * the human path does not require a content scan.
   */
  assignmentDetails: AssignmentDetailRow[];
}

/**
 * Render the status report as human-readable lines via `events`.
 * Assignment/part counts come from `options` (config-derived by the caller)
 * rather than from `report.assignments` — the human path skips the content
 * scan, so `report.assignments` may be empty.
 * `templateCount` and `excludedCount` must be supplied by the caller as they
 * are not included in the JSON document.
 */
export function renderStatusHuman(
  report: StatusReport,
  events: EventSink,
  options: RenderStatusHumanOptions
): void {
  // Counts come from config-derived options, not the (potentially empty) scan.
  const assignmentCount = options.assignmentCount;
  const linkedAssignmentCount = options.linkedAssignmentCount;
  const totalPartCount = options.totalPartCount;
  const linkedPartCount = options.linkedPartCount;

  const authMode = report.auth.mode;
  const credentialLabel = authMode === 'oauth' ? 'OAuth client credentials' : 'API key';

  const gitStatus = report.git.repo
    ? `repo on ${report.git.branch} @ ${report.git.commit}${report.git.dirty ? ' (dirty)' : ''}`
    : 'not a git repository';

  events.emit({ level: 'plain', message: 'Current Vocareum Publisher status' });
  events.emit({ level: 'newline' });
  events.emit({ level: 'plain', message: 'Readiness' });
  events.emit({ level: 'plain', message: `- Auth (${authMode}): ${credentialLabel} ${report.auth.configured ? 'configured' : 'missing'}` });
  if (report.api !== null) {
    const api = report.api;
    const region = api.region === null ? 'custom host' : api.region.toUpperCase();
    const envVar = report.auth.mode === 'oauth' ? 'VOCAREUM_API_V3_BASE_URL' : 'VOCAREUM_API_BASE_URL';
    const from = api.source === 'env' ? envVar
      : api.source === 'config' ? 'vocareum.yaml'
      : api.source === 'flag' ? '--api-base-url'
      : 'default';
    const gate = api.malformed
      ? ' — MALFORMED: remove any query (?), fragment (#), credentials (user@) or whitespace; requests will be refused'
      : api.allowlisted ? '' : ' — NOT allowlisted; requests will be refused unless VOCAREUM_ALLOW_CUSTOM_BASE_URL=1';
    events.emit({ level: 'plain', message: `- API host: ${api.host} (${region}, from ${from})${gate}` });
  }
  events.emit({ level: 'plain', message: `- Runtime: ${report.runtime}` });

  events.emit({ level: 'newline' });
  events.emit({ level: 'plain', message: 'Workspace' });
  events.emit({ level: 'plain', message: `- Config: ${report.config_path}` });
  events.emit({ level: 'plain', message: `- Org/Course: ${report.course.org_id}/${report.course.course_id}` });
  events.emit({ level: 'plain', message: `- Git: ${gitStatus}` });

  events.emit({ level: 'newline' });
  events.emit({ level: 'plain', message: 'Sync Summary' });
  if (report.last_push === null) {
    events.emit({ level: 'plain', message: '- Last push: never' });
  } else {
    events.emit({ level: 'plain', message: `- Last push: ${report.last_push.timestamp} (${report.last_push.status}) by ${report.last_push.published_by} @ ${report.last_push.commit_sha}` });
  }
  events.emit({ level: 'plain', message: `- Assignments: ${assignmentCount} total (${linkedAssignmentCount} linked, ${assignmentCount - linkedAssignmentCount} pending create)` });
  events.emit({ level: 'plain', message: `- Parts: ${totalPartCount} total (${linkedPartCount} linked, ${totalPartCount - linkedPartCount} pending map)` });

  events.emit({ level: 'plain', message: `- Templates configured: ${options.templateCount}` });
  events.emit({ level: 'plain', message: `- Excluded assignment IDs: ${options.excludedCount}` });
  const incomplete = options.incompleteDirectories ?? [];
  if (incomplete.length > 0) {
    events.emit({
      level: 'warn',
      message: `Incomplete pull: push refuses ${incomplete.length} director${incomplete.length === 1 ? 'y' : 'ies'} ` +
        `until a complete pull (\`vocgit pull --batch --content --assignment <name>\`): ${incomplete.join(', ')}`,
    });
  }

  if (options.verbose === true && options.assignmentDetails.length > 0) {
    events.emit({ level: 'newline' });
    events.emit({ level: 'plain', message: 'Assignment Details' });
    for (const a of options.assignmentDetails) {
      const assignmentId = hasNonEmptyId(a.assignmentId) ? a.assignmentId : 'pending';
      events.emit({ level: 'plain', message: `- ${a.path} (id=${assignmentId}, parts=${a.linkedParts}/${a.totalParts})` });
    }
  }
}
