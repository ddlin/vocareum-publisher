/**
 * Push Service
 *
 * Splits the publish workflow into two pure phases:
 *   planPush    — READ-ONLY: reconcile + build PushIntent + compute preconditions
 *   executePush — MUTATING: apply the change set, write state
 *
 * IMPORTANT: This file MUST NOT import logger. All output is emitted via ctx.events.
 * It MUST NOT import from '../publisher' to avoid circular dependencies.
 */

import * as path from 'path';
import { createHash } from 'node:crypto';
import type { Config, PublishHistory, PartSettings, DirectoryType } from '../../types/config';
import { normalizeSubmissionFilters, nullToUndefined,
  resolveArchitecture,
} from '../../types/config';
import type {
  AssignmentSettingsPayload,
  VocareumPartResponse,
  RubricSyncPlan,
  RemoteRubric,
} from '../../types/api';
import type { HistorySettingChange, HistoryFileChange, HistoryRubricChange, AssignmentSettings } from '../../types/config';
import type { PublishResult, ReconciliationPlan, PartAction, BlockedDirectory } from '../../types/state';
import { screenExcludedDeletes } from '../excluded-deletes';
import {
  reconcile, displayPlan, type HiddenReplaceTarget, type LayoutReadArgs, type LayoutVerifyArgs,
} from '../reconciler';
import {
  createPartLayoutResolver, emitLayoutUnproven, type PartLayout, type PartLayoutResolver,
} from '../part-layout';
import { guardDirectoryForHidden, hiddenOutcomeBlock } from '../hidden-guard';
import { newZipPartState, type ZipPartState } from '../../api/zip-directory';
import { readRemoteDirectory, verifyDirectory, type RemoteRead, type VerifyOutcome } from '../layout-verification';
import { resolveZipTimeoutMs } from '../../utils/zip-switches';
import { warnEvent } from '../diagnostics';
import { isTrusted, sourceOf } from '../provenance';
import {
  assertConfinedToWorkspace,
  publishExcludePatterns,
  userExcludePatterns,
  excludePatternDiagnostics,
  PUSH_INCOMPLETE_MARKER,
  INCOMPLETE_PULL_MARKER,
  symlinkBlock,
} from '../local-scan';
import { readFile as readTextFile, hashFileMap } from '../../utils/files';
import { readUploadTree, SymlinkRefusedError, type FollowOptions, type SymlinkRefusalCase } from '../../utils/upload-tree';
import { copyAssignment, getAssignment, updateAssignment } from '../../api/assignments';
import { updateCourse } from '../../api/courses';
import { getPart, updatePart } from '../../api/parts';
import { createRubrics, updateRubrics } from '../../api/rubrics';
import { projectedPoints } from '../../utils/rubrics';
import { PEER_REVIEW_DATE_KEYS } from '../../utils/known-settings';
import { ForbiddenError } from '../../api/client';
import { UsageError } from '../../utils/command-failure';
import { mapParts } from '../mapper';
import { syncDirectory } from '../uploader';
import { listDirectoryBounded, listFiles, probeRemoteDirectory } from '../../api/content';
import { commitChanges, getCommitSha, getGitUserName } from '../../utils/git';
import { mapAssignmentSettings, mapPartSettings } from '../../utils/settings';
import type { UnknownFieldReporter } from '../../utils/unknown-field-reporter';
import {
  shouldSyncAssignmentSettings,
  shouldSyncCourseSettings,
  shouldSyncPartSettings,
} from '../../utils/settings-sync';
import type { PushContext } from './context';
import type { LockedSession } from '../session';
import type { PushRequest, PushPlan, PushIntent, PushPreconditions, AssignmentIntent, PartIntent } from './types';
import type { EventSink } from './event-sink';
import { semanticFingerprint } from './plan-fingerprint';

/**
 * Render one part's rubric plan into confirmation-facing lines: creates/updates
 * counts, each orphan by name, the projected point total, and the never-deletes
 * reminder. Exported so both plan-display branches in `planPush` (verbose
 * `displayPlan` and the compact "Found:" summary) share one rendering, and so the
 * rename hazard — a renamed criterion reads as a duplicate, inflating the part's
 * points — is visible in the ordinary interactive confirmation, not only
 * `--verbose`/`--dry-run`.
 */
export function emitRubricPlanSummary(
  events: EventSink,
  partLabel: string,
  rubricPlan: RubricSyncPlan,
  remoteRubrics: RemoteRubric[] | undefined,
): void {
  if (rubricPlan.duplicateNames.length > 0) {
    events.emit({
      level: 'warn',
      message:
        `Rubrics for "${partLabel}": duplicate criterion names ` +
        `(${rubricPlan.duplicateNames.join(', ')}); rubrics will not be pushed for this part.`,
    });
    return;
  }

  const criterionWord = rubricPlan.creates.length === 1 ? 'criterion' : 'criteria';
  events.emit({
    level: 'plain',
    message:
      `Rubrics for "${partLabel}": ${rubricPlan.creates.length} rubric ${criterionWord} to create, ` +
      `${rubricPlan.updates.length} to update`,
  });

  for (const orphan of rubricPlan.orphans) {
    events.emit({
      level: 'warn',
      message: `  "${orphan.name}" has no local counterpart and will be left in place`,
    });
  }

  const { before, after, unparseable } = projectedPoints(remoteRubrics ?? [], rubricPlan);
  if (unparseable.length > 0) {
    events.emit({
      level: 'warn',
      message:
        `  Points total could not be computed — unparseable maxscore on: ${unparseable.join(', ')}`,
    });
  } else {
    events.emit({
      level: 'plain',
      message: `  Points would go from ${before} to ${after} (projected from plan-time state, not a promise)`,
    });
  }
  events.emit({
    level: 'plain',
    message: '  This plan is a snapshot as of planning; changes made in Vocareum since then are not reflected.',
  });

  events.emit({ level: 'plain', message: '  Push never deletes rubric criteria.' });
}

/** Emit `emitRubricPlanSummary` for every part in the plan that carries a rubricPlan. */
function emitRubricPlanSummaries(reconPlan: ReconciliationPlan, events: EventSink): void {
  for (const assignmentAction of reconPlan.assignments) {
    if (assignmentAction.type === 'error' || assignmentAction.type === 'skip') { continue; }
    for (const partAction of assignmentAction.parts) {
      if (partAction.type === 'skip' || partAction.rubricPlan === undefined) { continue; }
      emitRubricPlanSummary(
        events,
        partAction.part.name ?? partAction.part.path,
        partAction.rubricPlan,
        partAction.remoteRubrics,
      );
    }
  }
}

function validateExecutableIntent(plan: PushPlan): void {
  const actionableAssignments = plan.execution.reconciliation.assignments.filter(
    (action) => action.type === 'create' || action.type === 'update',
  );
  const actionsByPath = new Map(
    actionableAssignments.map((action) => [action.assignment.path, action]),
  );

  if (actionsByPath.size !== plan.intent.assignments.length) {
    throw new Error('Push intent does not match the planned assignment mutation set');
  }

  for (const assignmentIntent of plan.intent.assignments) {
    const action = actionsByPath.get(assignmentIntent.path);
    if (action === undefined) {
      throw new Error(`Push intent does not match assignment "${assignmentIntent.path}"`);
    }
    if (action.type !== assignmentIntent.action) {
      throw new Error(`Push intent does not match assignment "${assignmentIntent.path}"`);
    }
    if (action.assignment.name !== assignmentIntent.name) {
      throw new Error(`Push intent assignment name changed for "${assignmentIntent.path}"`);
    }
    if (
      assignmentIntent.action === 'update' &&
      action.assignment.assignment_id !== assignmentIntent.assignmentId
    ) {
      throw new Error(`Push intent assignment ID changed for "${assignmentIntent.path}"`);
    }

    const actionableParts = action.parts.filter((partAction) => partAction.type !== 'skip');
    const partActionsByPath = new Map(
      actionableParts.map((partAction) => [partAction.part.path, partAction]),
    );
    if (partActionsByPath.size !== assignmentIntent.parts.length) {
      throw new Error(`Push intent does not match parts for "${assignmentIntent.path}"`);
    }
    for (const partIntent of assignmentIntent.parts) {
      const partAction = partActionsByPath.get(partIntent.path);
      if (partAction === undefined) {
        throw new Error(
          `Push intent does not match part "${assignmentIntent.path}/${partIntent.path}"`
        );
      }
      if (
        assignmentIntent.action === 'update' &&
        partAction.part.part_id !== partIntent.partId
      ) {
        throw new Error(
          `Push intent part ID changed for "${assignmentIntent.path}/${partIntent.path}"`
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers — imported from payload-helpers (no cycle: push-service ← payload-helpers)
// ---------------------------------------------------------------------------

import {
  RESERVED_ASSIGNMENT_KEYS,
  isHttp400,
  describeApiError,
  sanitizeSubmissionFilters,
  filterUnknownSettingsForPayload,
  hasSettingValue,
  pushSettingChange,
  buildPartSettingsPayload,
  omitPlatformKeysForUpdate,
  peerReviewPayload,
  findPlatformFieldDrift,
  collectSettingsState,
  withoutUndefined,
} from '../payload-helpers';
import { writePartSettingsWithFallback } from './part-settings-writer';

/** What each refused-link case means, and the one way out the spec gives for it (R3). */
const SYMLINK_REFUSALS: Record<SymlinkRefusalCase, { what: string; fix: string }> = {
  outside: {
    what: 'points outside the repository',
    fix: 'point the link inside the repository at a non-dot path, or replace it with a copy',
  },
  'dot-target': {
    what: 'points at a dot-named path, which push never uploads through a link',
    fix: 'point the link inside the repository at a non-dot path, or replace it with a copy',
  },
  'config-file': {
    what: 'points at the workspace config file',
    fix: 'point the link inside the repository at a non-dot path, or replace it with a copy',
  },
  'dot-key': {
    what: 'is a dot-named path brought in by a link, which push never uploads (it may hold secrets)',
    fix: 'exclude the path with an exclude pattern on the link path, or remove it from the linked folder',
  },
  broken: { what: 'is a broken link', fix: 'fix or remove the link' },
  loop: { what: 'is a link that loops back into its own tree', fix: 'fix or remove the link' },
  'not-a-file': { what: 'points at something that is neither a file nor a directory', fix: 'fix or remove the link' },
  'not-a-directory': { what: 'is a synced directory that links to a file', fix: 'fix or remove the link' },
  'too-large': {
    what: 'brings in too much through links',
    fix: 'the links reach more than 20,000 files or 2 GiB; exclude part of the linked tree',
  },
};

/**
 * The message for a `symlink` refusal. `detail` is `"<case>: <link path>"`
 * (local-scan's `symlinkBlock`); the case has no colon, so the first `: `
 * splits it even when the path holds one.
 */
function symlinkBlockedMessage(dirKey: string, detail: string | undefined): string {
  const raw = detail ?? '';
  const at = raw.indexOf(': ');
  const refusalCase = (at >= 0 ? raw.slice(0, at) : raw) as SymlinkRefusalCase;
  const linkPath = at >= 0 ? raw.slice(at + 2) : '';
  const known = Object.hasOwn(SYMLINK_REFUSALS, refusalCase) ? SYMLINK_REFUSALS[refusalCase] : undefined;
  const what = known?.what ?? `was refused (${refusalCase || 'unknown'})`;
  const fix = known?.fix ?? 'fix or remove the link';
  // A synced directory that is itself a link is named by its key.
  const subject = linkPath === '.' ? 'the directory itself, a link,' : `\`${linkPath}\``;
  return `Not pushing ${dirKey}: ${subject} ${what}, so nothing in this directory is uploaded. ` +
    `To proceed: ${fix}.`;
}

/**
 * The message for one refused directory. Shared by the plan summary and the
 * execute-time `directory_blocked`, so the user confirms against the same text
 * the run then reports.
 *
 * @internal Exported for testing
 */
export function blockedDirectoryMessage(
  assignment: { path: string; name: string },
  partAction: Pick<PartAction, 'part' | 'asnlibRefusal'>,
  block: BlockedDirectory,
  options: {
    /** The part was created in this run: `--replace-hidden` never applies to it (U7). */
    createdThisRun?: boolean;
  } = {},
): string {
  const dirKey = path.join(assignment.path, partAction.part.path, block.dir);
  // A created part is checked again by the next push as an existing part
  // (U1), where the usual ways out, the replace flag included, apply.
  const pushAgain = 'This part was created by this push: push again now that the part exists, ' +
    'and vocgit checks it as an existing part.';
  if (block.reason === 'container-asnlib') {
    // The reconciler names the evidence it saw; this fallback is the alias case.
    return partAction.asnlibRefusal ??
      `Not pushing \`${dirKey}\`: this is a Container course, where \`asnlib\` holds aliases of ` +
      '`docs` and `data`. Uploading it could replace those aliases on Vocareum. ' +
      'vocgit refuses it until this is verified.';
  }
  if (block.reason === 'hidden-files') {
    const paths = block.paths ?? [];
    const more = (block.count ?? paths.length) - paths.length;
    const list = paths.map((p) => `  ${p}`).join('\n') + (more > 0 ? `\n  and ${more} more` : '');
    // A file under .git/ or matching a push exclude is never uploaded, so
    // copying it into the repository would not make the refusal go away. The
    // guard decided that on the full remote paths (FW4); the collapsed names
    // listed here cannot. A block without the decision offers no copy.
    const ways: string[] = [];
    if (block.copyable === true) {
      ways.push(`copy them into ${dirKey} in the repository`);
    }
    ways.push("remove them in Vocareum's web interface");
    if (options.createdThisRun !== true) {
      ways.push(`push with \`--replace-hidden ${dirKey}\` to delete them on purpose`);
    }
    return `Not pushing ${dirKey}: Vocareum holds dot-named files that this push would not re-send, ` +
      `and uploading replaces the directory, so it would DELETE them:\n${list}\n` +
      `To proceed: ${ways.join('; or ')}.` + (options.createdThisRun === true ? ` ${pushAgain}` : '');
  }
  if (block.reason === 'hidden-check-incomplete') {
    const detail = block.detail ?? 'unknown';
    // Only the file-count cap is adjustable; byte and depth limits are not,
    // so the env var is named for the count causes alone (content.ts says
    // "more than N files"; the zip listing reports `listing_over_budget`).
    let advice = ' Retry, or fix the cause named above.';
    if (/VOCAREUM_MAX_DOWNLOAD_FILES/.test(detail)) {
      advice = ' Raise the limit and retry.';
    } else if (/more than \d+ files|listing_over_budget/.test(detail)) {
      advice = ' Raise `VOCAREUM_MAX_DOWNLOAD_FILES` and retry.';
    } else if (/^(budget|zip_over_budget)$/.test(detail)) {
      // Zip budget failures cover the file count and the total bytes alike.
      advice = ' If there are too many files, raise `VOCAREUM_MAX_DOWNLOAD_FILES`; if they are too large, ' +
        'reduce or remove files in Vocareum (the byte limit cannot be raised). Then retry.';
    } else if (/download limit|over_limit|over_budget|budget/i.test(detail)) {
      advice = ' That limit cannot be raised: reduce or remove files in Vocareum, then retry.';
    }
    return `Not pushing ${dirKey}: vocgit could not finish checking Vocareum's copy for dot-named files ` +
      `(${detail}), so it cannot tell whether uploading would delete any.${advice}` +
      (options.createdThisRun === true ? ` ${pushAgain}` : '');
  }
  if (block.reason === 'symlink') {
    return symlinkBlockedMessage(dirKey, block.detail);
  }
  if (block.reason === 'changed-since-plan' && block.detail === 'content-changed') {
    // The re-walk after the prompt hashed differently from the plan (G5).
    return `Not pushing \`${dirKey}\`: its files changed after the plan was shown. ` +
      'Run `vocgit push` again to review and push the current files.';
  }
  if (block.reason === 'changed-since-plan') {
    // Planned empty, so the guard never read Vocareum's copy (FW5).
    return `Not pushing ${dirKey}: it had no files to upload when this push was planned, so ` +
      "Vocareum's copy was not checked for dot-named files; it has files now. The directory changed " +
      'after the push was planned: push again to plan it with its current files.';
  }
  if (block.reason === 'layout-unverified') {
    // Texts from the spec's "Push → Messages"; `detail` is already sanitized.
    const reason = block.detail ?? 'unknown';
    if (block.check === 'layout-unknown') {
      return `Not pushing ${dirKey}: vocgit could not list this part's workspace (${reason}), ` +
        'so it cannot check the directory before replacing it. Retry, or set `vocareum.architecture`.';
    }
    if (block.check === 'zip') {
      return `Not pushing ${dirKey}: vocgit could not read Vocareum's copy of it as a zip (${reason}), ` +
        'so it cannot check the directory before replacing it. Retry later; if it keeps failing, see ' +
        '\'Layout check after upgrading\' in the README.';
    }
    const base = `Not pushing ${dirKey}: Vocareum's copy does not match what vocgit last recorded for it ` +
      `(key \`${dirKey}\`). Uploading would replace Vocareum's copy and delete files that are only there. ` +
      `Run \`vocgit pull --content --assignment ${assignment.name}\` and review the differences first.`;
    // Pull cannot clear these two on its own, so say what will.
    if (block.detail === 'absent') {
      return base + ' Vocareum reports this directory absent for this part, so pull cannot record it either: ' +
        'if the part does not have it, remove it from this part\'s `directories` in vocareum.yaml; ' +
        'if it should, check `vocareum.architecture`.';
    }
    if (block.detail === 'nothing to compare') {
      return base + ' vocgit has no hash for it that a push or a complete read recorded.';
    }
    return base;
  }
  // Uploading uses reset:1, which clears the directory on Vocareum first:
  // pushing a partially-pulled directory would delete every remote file
  // the pull could not download. Refuse, and say how to complete it.
  return `Not pushing ${dirKey}: the last pull could not download every file in it, ` +
    `so uploading it would DELETE those files on Vocareum. Complete it first with ` +
    `\`vocgit pull --batch --content --assignment ${assignment.name}\`.`;
}

/**
 * A `--replace-hidden` value or a workspace key in one comparable form:
 * backslashes become `/`, `.` and `..` segments and repeated slashes are
 * resolved (`path.posix.normalize`), and a leading `./` and trailing `/` are
 * dropped. So `lab1\part1\startercode`, `./lab1/part1/startercode/` and the
 * key a refusal message prints (`path.join`) all compare equal.
 */
function normaliseReplaceKey(value: string): string {
  const normalised = path.posix.normalize(value.trim().replace(/\\/g, '/'));
  if (normalised === '.') { return ''; }
  return normalised.replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * The raw shape of a `--replace-hidden` value: trimmed, backslashes as `/`,
 * leading `./` and trailing `/` dropped, and nothing else resolved. A value
 * is a bare directory name only if this has exactly one segment, so
 * `lab1/../startercode` can never widen into every part's `startercode`.
 */
function rawReplaceSegments(value: string): string[] {
  const raw = value.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  return raw === '' ? [] : raw.split('/');
}

/**
 * Rejects `--replace-hidden` values that cannot name one directory safely
 * (FW2): empty after trimming, absolute (`/x`, `C:\x`), or with a `..`
 * segment. `..` would normalise a scoped key into a bare name that matches
 * every part, and in an unattended run the flag is the only consent.
 *
 * @param values - The flag's values, already split on commas
 * @throws UsageError naming each rejected value
 */
export function validateReplaceHiddenValues(values: readonly string[]): void {
  const bad: string[] = [];
  for (const value of values) {
    const slashed = value.trim().replace(/\\/g, '/');
    if (slashed === '') {
      bad.push(`"${value}" (empty)`);
    } else if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) {
      bad.push(`"${value}" (absolute path)`);
    } else if (slashed.split('/').includes('..')) {
      bad.push(`"${value}" (contains a .. segment)`);
    }
  }
  if (bad.length > 0) {
    throw new UsageError(
      `--replace-hidden ${bad.join(', ')} is not a directory name. Name the directory as the refusal message does ` +
      '(<assignment>/<part>/<dir>, relative to the workspace, with no `..`) or by its bare directory name.',
    );
  }
}

/**
 * True when one of the `--replace-hidden` values names this directory (spec
 * C1): either the full key `<assignment>/<part>/<dir>`, compared after
 * {@link normaliseReplaceKey} on both sides, or a bare directory name (one
 * segment as typed, see {@link rawReplaceSegments}), which names that
 * directory in every part in scope. A partial key such as `<part>/<dir>`, and
 * any value with a `..` segment, names nothing.
 *
 * @param values - The flag's values, already split on commas
 * @param assignmentPath - The assignment's `path` in vocareum.yaml
 * @param partPath - The part's `path` in vocareum.yaml
 * @param dir - The content directory
 * @returns whether any value names the directory
 */
export function matchesReplaceHidden(
  values: readonly string[],
  assignmentPath: string,
  partPath: string,
  dir: DirectoryType,
): boolean {
  const full = normaliseReplaceKey(`${assignmentPath}/${partPath}/${dir}`);
  return values.some((value) => {
    const segments = rawReplaceSegments(value);
    if (segments.length === 0 || segments.includes('..')) { return false; }
    if (segments.length === 1) { return segments[0] === dir; }
    return normaliseReplaceKey(value) === full;
  });
}

/** The question an interactive `--replace-hidden` asks before deleting remote dot paths. */
function replaceHiddenPrompt(target: HiddenReplaceTarget): string {
  const more = target.count - target.paths.length;
  const list = target.paths.map((p) => `  ${p}`).join('\n') + (more > 0 ? `\n  and ${more} more` : '');
  return `${target.dirKey}: Vocareum holds dot-named files that this push would not re-send. ` +
    `Uploading replaces the directory, so it would DELETE them:\n${list}\n` +
    'Delete them and upload (--replace-hidden)?';
}

/**
 * The `directory_blocked` data for one refused directory: the same shape from
 * the plan's block pass and from the after-creation guard (spec U6, U7).
 */
function directoryBlockedData(partId: string, block: BlockedDirectory): Record<string, unknown> {
  return {
    part_id: partId, directory: block.dir, reason: block.reason,
    ...(block.reason === 'hidden-files' ? { paths: block.paths ?? [], count: block.count ?? 0 } : {}),
    ...(block.reason === 'symlink' ? { detail: block.detail ?? '' } : {}),
    // FW5's planned-empty case carries no detail; the hash mismatch does.
    ...(block.reason === 'changed-since-plan' && block.detail !== undefined ? { detail: block.detail } : {}),
  };
}

/**
 * One `symlink_followed` per (assignment, part, directory, link path) per
 * run (spec R5). `seen` holds the keys already emitted this run, so a link
 * planning meets twice is warned once.
 */
function emitFollowedLinks(
  assignment: { path: string; name: string },
  partAction: Pick<PartAction, 'part' | 'followedLinks'>,
  events: EventSink,
  seen: Set<string>,
): void {
  const partPath = partAction.part.path.replace(/\\/g, '/');
  const byDir = partAction.followedLinks ?? {};
  for (const dir of Object.keys(byDir).sort() as DirectoryType[]) {
    for (const link of byDir[dir] ?? []) {
      const dedupKey = `${assignment.name}\0${partPath}\0${dir}\0${link.path}`;
      if (seen.has(dedupKey)) { continue; }
      seen.add(dedupKey);
      const dirKey = path.join(assignment.path, partAction.part.path, dir);
      const linkKey = link.path === '.' ? dirKey : path.join(dirKey, link.path);
      events.emit({
        level: 'warn',
        code: 'symlink_followed',
        message: `Following the symlink ${linkKey}: Vocareum will receive a copy of \`${link.target}\`, not a link.`,
        data: { assignment: assignment.name, part: partPath, directory: dir, path: link.path, target: link.target },
      });
    }
  }
}

/**
 * The layout a part's intent carries. Push planning always sets it on update
 * and create actions; without it (a reconcile run with no layout check) the
 * configured architecture, else the labtype guess with a blank labtype stored
 * as `container`, the paths `toApiDirPath` uses for it.
 */
function intentLayout(
  config: Config,
  partAction: Pick<PartAction, 'part' | 'apiArchitecture' | 'layoutSource'>,
): Pick<PartIntent, 'apiArchitecture' | 'layoutSource'> {
  if (partAction.apiArchitecture !== undefined && partAction.layoutSource !== undefined) {
    return { apiArchitecture: partAction.apiArchitecture, layoutSource: partAction.layoutSource };
  }
  if (config.vocareum.architecture !== undefined) {
    return { apiArchitecture: config.vocareum.architecture, layoutSource: 'config' };
  }
  return {
    apiArchitecture: resolveArchitecture(undefined, partAction.part.settings?.labtype) ?? 'container',
    layoutSource: 'unproven',
  };
}

// ---------------------------------------------------------------------------
// planPush — READ-ONLY
// ---------------------------------------------------------------------------

/**
 * Plan a push operation: reconcile + build PushIntent + compute preconditions.
 * Performs only GETs. No mutations. No state writes.
 */
export async function planPush(
  ctx: PushContext,
  req: PushRequest,
): Promise<PushPlan> {
  const { persistedConfig, effectiveConfig, configPath, workspaceRoot, events } = ctx;

  const parseCsv = (value?: string): string[] =>
    value
      ?.split(',')
      .map((v) => v.trim())
      .filter((v) => v.length > 0) ?? [];

  const assignmentFilters = parseCsv(req.assignment);
  const partFilters = parseCsv(req.part);

  // Once per run, from the full config so --assignment filters do not hide a typo.
  for (const d of excludePatternDiagnostics(effectiveConfig)) {
    events.emit(warnEvent(d.message, { code: d.code, data: d.data }));
  }

  // --part is not unique across assignments, and rubric writes (which change
  // a part's points) must never escape scope because a path collided across
  // unrelated assignments. pull enforces the identical rule for the same
  // reason (pull-service.ts) — mirror it here so both commands read consistently.
  if (partFilters.length > 0 && assignmentFilters.length !== 1) {
    throw new UsageError(
      '--part requires exactly one --assignment (part selectors are not unique across assignments).'
    );
  }

  // Build working config (filtered copy)
  const workingConfig: Config = {
    ...effectiveConfig,
    assignments: effectiveConfig.assignments.map((assignment) => ({
      ...assignment,
      parts: assignment.parts.map((part) => ({ ...part })),
    })),
  };

  if (assignmentFilters.length > 0) {
    workingConfig.assignments = workingConfig.assignments.filter(
      (assignment) =>
        assignmentFilters.includes(assignment.path) ||
        assignmentFilters.includes(assignment.name) ||
        (assignment.assignment_id !== null && assignmentFilters.includes(assignment.assignment_id)),
    );
  }

  if (partFilters.length > 0) {
    workingConfig.assignments = workingConfig.assignments
      .map((assignment) => ({
        ...assignment,
        parts: assignment.parts.filter(
          (part) =>
            partFilters.includes(part.path) ||
            (part.name !== undefined && partFilters.includes(part.name)) ||
            (part.part_id !== null && partFilters.includes(part.part_id)),
        ),
      }))
      .filter((assignment) => assignment.parts.length > 0);
  }

  const lastHistory = persistedConfig.publish_history?.[0];

  events.emit({ level: 'info', message: 'Analyzing changes...' });

  // One resolver per run: commands create it so planning and execution share
  // its listings; a caller without one gets a run-local one here.
  const courseId = workingConfig.vocareum.course_id;
  const resolver = ctx.partLayouts ?? createPartLayoutResolver(
    (a, p) => listDirectoryBounded(ctx.client, courseId, a, p, '/', { remaining: 1000 }),
  );
  const pushExcludePatterns = publishExcludePatterns(workingConfig);
  // Read here, before reconcile: a typo is a usage error for the whole run,
  // not a part failure. Only the timeout: verification is zip-only whatever
  // VOCAREUM_PULL_ZIP says, so that variable is not read (or validated) here.
  const zipTimeoutMs = resolveZipTimeoutMs();
  const verify = (args: LayoutVerifyArgs): Promise<VerifyOutcome> => verifyDirectory({
    ...args, client: ctx.client, courseId, events, timeoutMs: zipTimeoutMs, pushExcludePatterns,
  });

  // The hidden-files guard reads exactly as verification does (spec U3).
  const readRemote = (args: LayoutReadArgs): Promise<RemoteRead> => readRemoteDirectory({
    ...args, client: ctx.client, courseId, events, timeoutMs: zipTimeoutMs,
  });

  // --replace-hidden (C1): only a value naming the directory allows it. An
  // unattended run (--non-interactive, --json, CI: req.nonInteractive) and a
  // dry run take the flag as the answer; an interactive run asks, default no.
  const replaceValues = req.replaceHidden ?? [];
  validateReplaceHiddenValues(replaceValues);
  const allowHiddenReplace = replaceValues.length > 0
    ? async (target: HiddenReplaceTarget): Promise<boolean> => {
      if (!matchesReplaceHidden(replaceValues, target.assignmentPath, target.partPath, target.dir)) { return false; }
      if (req.nonInteractive === true || req.dryRun === true) { return true; }
      return ctx.prompter.confirm(replaceHiddenPrompt(target), false);
    }
    : undefined;

  const reconPlan = await reconcile(workingConfig, ctx.client, lastHistory, {
    forceAll: req.forceAll,
    onMissingId: req.onMissingId,
    workspaceRoot,
    configPath: path.resolve(workspaceRoot, configPath),
    events,
    planRubrics: true,
    // Unfiltered: a created assignment's evidence is the first configured part
    // of the whole course, even when --assignment selects only the new one.
    asnlibGuard: { courseAssignments: effectiveConfig.assignments },
    layoutCheck: { resolver, verify, readRemote, pushExcludePatterns },
    ...(allowHiddenReplace !== undefined ? { allowHiddenReplace } : {}),
  });
  emitLayoutUnproven(events, resolver);

  // A value that names nothing push planned to upload on an existing part is
  // a typo or a created part (never replaced, U7): say so rather than ignore it.
  // A planned directory refused for another reason still counts as named, so
  // its own refusal is what the user sees.
  if (replaceValues.length > 0) {
    const planned: Array<{ assignmentPath: string; partPath: string; dir: DirectoryType }> = [];
    for (const action of reconPlan.assignments) {
      if (action.type !== 'update') { continue; }
      for (const partAction of action.parts) {
        if (partAction.type !== 'update') { continue; }
        const dirs = [
          ...(partAction.changedDirectories ?? []),
          ...(partAction.blockedDirectories ?? []).map((block) => block.dir),
        ];
        for (const dir of dirs) {
          planned.push({ assignmentPath: action.assignment.path, partPath: partAction.part.path, dir });
        }
      }
    }
    const unmatched = replaceValues.filter((value) => !planned.some(
      (t) => matchesReplaceHidden([value], t.assignmentPath, t.partPath, t.dir),
    ));
    if (unmatched.length > 0) {
      throw new UsageError(
        `--replace-hidden ${unmatched.map((v) => `"${v}"`).join(', ')} matched no directory this push plans ` +
        'to upload on an existing part. Name it as the refusal message does (<assignment>/<part>/<dir>) or by ' +
        'its bare directory name, for a directory with local changes. A part created by this push is never ' +
        'replaced: push again once it exists.',
      );
    }
  }

  if (assignmentFilters.length > 0 || partFilters.length > 0) {
    reconPlan.orphanedInVocareum = [];
  }

  // Display plan
  const hasDiscoveredIds = reconPlan.assignments.some((a) => a.idDiscoveredByName === true);
  const hasErrorsInPlan = reconPlan.assignments.some((a) => a.type === 'error');
  const hasChanges =
    reconPlan.summary.assignmentsToCreate > 0 ||
    reconPlan.summary.assignmentsToUpdate > 0 ||
    reconPlan.summary.partsToUpdate > 0 ||
    reconPlan.summary.coursesToUpdate > 0 ||
    hasDiscoveredIds ||
    hasErrorsInPlan;

  if ((req.verbose ?? false) || (req.dryRun ?? false)) {
    displayPlan(reconPlan, events);
    emitRubricPlanSummaries(reconPlan, events);
  } else if (hasChanges) {
    const extras: string[] = [];
    if (reconPlan.summary.coursesToUpdate > 0) { extras.push('course settings update'); }
    if (hasDiscoveredIds) { extras.push('assignment ID sync'); }
    events.emit({
      level: 'info',
      message:
        `Found: ${reconPlan.summary.assignmentsToCreate} to create, ` +
        `${reconPlan.summary.assignmentsToUpdate} to update, ` +
        `${reconPlan.summary.assignmentsToSkip} unchanged` +
        (extras.length > 0 ? ` (${extras.join(', ')})` : ''),
    });
    // The rename hazard (a renamed criterion re-creates as a duplicate and
    // inflates the part's points) must be visible here too — this compact
    // branch, not displayPlan's --verbose/--dry-run form, is the summary the
    // ordinary interactive user confirms from.
    emitRubricPlanSummaries(reconPlan, events);
  }

  // Refused directories are listed always, not only under --verbose/--dry-run,
  // so the reason is on screen before "Proceed with push?". Uncoded on purpose:
  // the execute-time directory_blocked is the diagnostic; a plan line is not.
  // Followed links are warned here too, for the directories this push will
  // upload (spec R5): the reconciler already narrowed `followedLinks` to them.
  const followedSeen = new Set<string>();
  for (const action of reconPlan.assignments) {
    for (const partAction of action.parts) {
      emitFollowedLinks(action.assignment, partAction, events, followedSeen);
      for (const block of partAction.blockedDirectories ?? []) {
        events.emit({
          level: 'warn',
          message: `Blocked (${block.reason}): ${blockedDirectoryMessage(action.assignment, partAction, block)}`,
        });
      }
      // An allowed replacement is shown the same way, before "Proceed with push?".
      for (const replaced of partAction.hiddenReplaced ?? []) {
        const dirKey = path.join(action.assignment.path, partAction.part.path, replaced.dir);
        const more = replaced.count - replaced.paths.length;
        events.emit({
          level: 'warn',
          message: `Replacing dot-named files in ${dirKey} (--replace-hidden): uploading deletes them on Vocareum:\n` +
            replaced.paths.map((p) => `  ${p}`).join('\n') + (more > 0 ? `\n  and ${more} more` : ''),
        });
      }
    }
  }

  // Build the configDigest from the persisted YAML text.
  // Fail-closed: a plan whose config precondition can't be captured must not
  // be executed or cached — an empty-string sentinel would let stale-plan
  // detection pass on garbage in Stage 1b.
  // Uses readTextFile (from utils/files) so test mocks intercept the read.
  let configDigest: string;
  try {
    const yamlText = await readTextFile(configPath);
    configDigest = createHash('sha256').update(yamlText).digest('hex');
  } catch (err) {
    // A config the tool cannot read is the caller's to fix, not a bug to file.
    throw new UsageError(
      `Cannot compute push preconditions: failed to read config file "${configPath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // Effective exclude patterns — same set the reconciler/uploader use so hashes
  // computed here agree with the hashes recorded after execution.
  const effectiveExcludePatterns = publishExcludePatterns(workingConfig);

  // Build PushIntent from the reconciliation plan.
  //
  // The intent is the authoritative mutation contract. The reconciliation
  // snapshot is retained only as plain-data context for persistence, reporting,
  // and mapping IDs returned by assignment creation.
  const intentAssignments: AssignmentIntent[] = [];
  // Accumulate local directory hashes for preconditions (same values as intent contentHashes).
  const preconditionContentHashes: Record<string, string> = {};

  for (const action of reconPlan.assignments) {
    if (action.type === 'error' || action.type === 'skip') { continue; }

    // Build assignment-level settings payload (mirrors executePush ~line 506-534).
    let assignmentSettingsPayload: Record<string, unknown> | undefined;
    if (
      action.type === 'update' &&
      action.assignmentMetadataChanged === true &&
      shouldSyncAssignmentSettings(workingConfig, action.assignment)
    ) {
      const asnSettings = action.assignment.settings;
      const knownPayload: Record<string, unknown> = { name: action.assignment.name };
      if (asnSettings) {
        const asnKeys = [
          'nosubmit', 'publish', 'publish_grades', 'auto_submit', 'grading_on_submit',
          'noworkarea', 'exam_mode', 'exam_duration', 'num_attempts', 'show_end_exam_button',
          'lti_on', 'anonymous_grading', 'grading_visibility', 'live_code_comments',
        ] as const;
        for (const key of asnKeys) {
          const v = asnSettings[key];
          if (v !== undefined && v !== null) { knownPayload[key] = v; }
        }
        // Same builder as executePush, so the fingerprint covers exactly what is sent.
        const peerOptions = { remoteToggle: action.remotePeerReviewToggle };
        Object.assign(knownPayload, peerReviewPayload(asnSettings, peerOptions));
        const filteredUnknowns = filterUnknownSettingsForPayload(
          asnSettings._unknown_settings,
          RESERVED_ASSIGNMENT_KEYS,
          'assignment',
          action.assignment.name,
        );
        if (Object.keys(filteredUnknowns).length > 0) {
          Object.assign(knownPayload, filteredUnknowns);
        }
      }
      assignmentSettingsPayload = knownPayload;
    }

    const parts: PartIntent[] = [];
    for (const partAction of action.parts) {
      if (partAction.type === 'skip') { continue; }
      // Planning resolved the layout once; every read and upload of this part,
      // here and in execution, uses it (spec "Push": execution never resolves L).
      const layout = intentLayout(workingConfig, partAction);

      // Per-directory content hashes: the reconciler's walk, on update and
      // create alike (#34), so the followed links reported above are exactly
      // the ones these hashes cover. Nothing is hashed after the plan is
      // shown: a walk here could follow a link nobody was warned about.
      const contentHashes: Record<string, string> = {};
      for (const dir of partAction.changedDirectories ?? []) {
        const dirKey = path.join(action.assignment.path, partAction.part.path, dir);
        // Fail-closed: a plan without a real hash has uncapturable
        // preconditions and must not be executed or cached.
        const hash = partAction.dirHashes?.[dir];
        if (hash === undefined) {
          throw new Error(
            `Cannot compute push preconditions: failed to hash directory "${dirKey}": planning recorded no hash for it`
          );
        }
        contentHashes[dir] = hash;
        preconditionContentHashes[dirKey] = hash;
      }

      // Part-level settings payload (mirrors executePush ~line 660).
      let partSettingsPayload: Record<string, unknown> | undefined;
      if (
        partAction.metadataChanged === true &&
        action.willCreate !== true &&
        shouldSyncPartSettings(workingConfig, action.assignment, partAction.part)
      ) {
        partSettingsPayload = omitPlatformKeysForUpdate(
          buildPartSettingsPayload(
            partAction.part.name ?? partAction.part.path,
            partAction.part.settings,
            'full',
          ),
        );
        // The reconciler found this part does not store cleanup_time; a PUT made
        // for another setting must not carry it (and the warning says so).
        if (partAction.cleanupTimeIgnored === true) {
          delete partSettingsPayload.cleanup_time;
        }
      }

      // Existing parts get an exact approved deletion set. New assignments have
      // no remote part yet, so the intent records the directories whose delete
      // sets must be reconciled after creation.
      let deletePaths: string[] | undefined;
      let reconcileDeleteDirectories: string[] | undefined;
      if (
        req.syncDeletes === true &&
        (partAction.changedDirectories?.length ?? 0) > 0
      ) {
        const allDirsToCheck = partAction.changedDirectories ?? [];
        if (action.willCreate === true || req.deferDeleteResolution === true) {
          reconcileDeleteDirectories = [...allDirsToCheck];
        } else if (
          action.assignment.assignment_id !== null &&
          action.assignment.assignment_id !== undefined &&
          partAction.part.part_id !== null &&
          partAction.part.part_id !== undefined
        ) {
          deletePaths = [];
          for (const dir of allDirsToCheck) {
            const dirKey = path.join(action.assignment.path, partAction.part.path, dir);
            const localDirPath = path.resolve(workspaceRoot, dirKey);
            let remoteFiles: Awaited<ReturnType<typeof listFiles>>;
            let localFiles: Record<string, Buffer>;
            try {
              [remoteFiles, localFiles] = await Promise.all([
                listFiles(
                  ctx.client,
                  workingConfig.vocareum.course_id,
                  action.assignment.assignment_id,
                  partAction.part.part_id,
                  dir,
                  layout.apiArchitecture,
                  layout.layoutSource,
                ),
                // The follow-aware walk: a followed link's key is uploaded,
                // so it must not be planned as a remote file to delete.
                readUploadTree(localDirPath, effectiveExcludePatterns, {
                  workspaceRoot,
                  configPath: path.resolve(workspaceRoot, configPath),
                  assignmentPath: action.assignment.path,
                }).then((walked) => {
                  if (walked.refusal !== undefined) { throw new SymlinkRefusedError(walked.refusal); }
                  return walked.files;
                }),
              ]);
            } catch (err) {
              throw new Error(
                `Cannot compute push intent: failed to resolve deletions for "${dirKey}": ${err instanceof Error ? err.message : String(err)}`
              );
            }
            const localFileSet = new Set(Object.keys(localFiles));
            // Same screening as the uploader's relist, so the approved set is
            // what execution would delete (constraint 15).
            let screened: Awaited<ReturnType<typeof screenExcludedDeletes>>;
            try {
              screened = await screenExcludedDeletes(
                remoteFiles.filter((remoteFile) => !localFileSet.has(remoteFile.path)).map((f) => f.path),
                userExcludePatterns(workingConfig),
                (entry) => probeRemoteDirectory(
                  ctx.client,
                  workingConfig.vocareum.course_id,
                  action.assignment.assignment_id as string,
                  partAction.part.part_id as string,
                  dir,
                  entry,
                  layout.apiArchitecture,
                  layout.layoutSource,
                ),
              );
            } catch (err) {
              throw new Error(
                `Cannot compute push intent: failed to resolve deletions for "${dirKey}": ${err instanceof Error ? err.message : String(err)}`
              );
            }
            for (const kept of screened.keptDirectories) {
              events.emit({
                level: 'info',
                message: `Not deleting remote ${dir}/${kept}/: it may hold content matched by exclude_patterns`,
              });
            }
            if (screened.probeFailed.length > 0) {
              const first = screened.probeFailed[0];
              throw new Error(
                `Cannot compute push intent: failed to resolve deletions for "${dirKey}": could not tell whether "${first.path}" holds excluded content (${first.reason})`
              );
            }
            for (const remotePath of screened.deletable) {
              deletePaths.push(path.posix.join(dir, remotePath.replace(/\\/g, '/')));
            }
          }
        }
      }

      parts.push({
        partId: partAction.part.part_id ?? null,
        path: partAction.part.path,
        contentHashes,
        ...(partSettingsPayload !== undefined ? { settingsPayload: partSettingsPayload } : {}),
        ...(deletePaths !== undefined ? { deletePaths } : {}),
        ...(reconcileDeleteDirectories !== undefined ? { reconcileDeleteDirectories } : {}),
        rubricPlan: partAction.rubricPlan,
        rubricReadFailed: partAction.rubricReadFailed,
        ...(partAction.blockedDirectories !== undefined
          ? { blockedDirectories: partAction.blockedDirectories.map((block) => ({ ...block })) }
          : {}),
        ...(partAction.guardAfterCreate !== undefined
          ? { guardAfterCreate: [...partAction.guardAfterCreate].sort() }
          : {}),
        ...(partAction.hiddenReplaced !== undefined
          ? {
            hiddenReplaced: [...partAction.hiddenReplaced]
              .sort((a, b) => a.dir.localeCompare(b.dir))
              .map((r) => ({ dir: r.dir, paths: [...r.paths], count: r.count })),
          }
          : {}),
        ...(partAction.emptyAtPlan !== undefined
          ? { emptyAtPlan: [...partAction.emptyAtPlan].sort() }
          : {}),
        apiArchitecture: layout.apiArchitecture,
        layoutSource: layout.layoutSource,
      });
    }

    intentAssignments.push({
      path: action.assignment.path,
      name: action.assignment.name,
      assignmentId: action.assignment.assignment_id ?? null,
      templateAssignmentId: action.templateId,
      ...(action.templateCourseId !== undefined ? { templateCourseId: action.templateCourseId } : {}),
      action: action.type === 'create' ? 'create' : 'update',
      ...(assignmentSettingsPayload !== undefined ? { settingsPayload: assignmentSettingsPayload } : {}),
      parts,
    });
  }

  // Course-settings intent: encode what executePush will send so a change in
  // course settings shifts the fingerprint.
  let courseSettingsPayload: Record<string, unknown> | undefined;
  if (
    reconPlan.course.type === 'update' &&
    workingConfig.vocareum.course_settings &&
    reconPlan.summary.coursesToUpdate > 0 &&
    shouldSyncCourseSettings(workingConfig)
  ) {
    courseSettingsPayload = {
      name: workingConfig.vocareum.course_settings.name,
      description: workingConfig.vocareum.course_settings.description,
    };
  }

  const intent: PushIntent = {
    assignments: intentAssignments,
    ...(courseSettingsPayload !== undefined ? { courseSettings: courseSettingsPayload } : {}),
  };

  // Preconditions
  const assignmentIds = reconPlan.assignments
    .filter((a) => a.assignment.assignment_id !== null)
    .map((a) => a.assignment.assignment_id as string);
  const partIds = reconPlan.assignments.flatMap((a) =>
    a.assignment.parts
      .filter((p) => p.part_id !== null)
      .map((p) => p.part_id as string),
  );
  const remoteAssumptions = reconPlan.assignments
    .filter((a) => a.type !== 'skip')
    .map((a) => ({
      assignmentPath: a.assignment.path,
      assignmentId: a.assignment.assignment_id ?? null,
      exists: a.type !== 'create',
      partIds: a.assignment.parts.filter((p) => p.part_id !== null).map((p) => p.part_id as string),
    }));

  const preconditions: PushPreconditions = {
    configDigest,
    // Local directory hashes the plan was computed from — same real values
    // recorded in intent.contentHashes so preconditions match the intent.
    contentHashes: preconditionContentHashes,
    assignmentIds,
    partIds,
    remoteAssumptions,
  };

  const fingerprint = semanticFingerprint(intent);

  // Human-readable summary
  const summaryParts: string[] = [];
  if (reconPlan.summary.assignmentsToCreate > 0) { summaryParts.push(`${reconPlan.summary.assignmentsToCreate} to create`); }
  if (reconPlan.summary.assignmentsToUpdate > 0) { summaryParts.push(`${reconPlan.summary.assignmentsToUpdate} to update`); }
  if (reconPlan.summary.assignmentsToSkip > 0) { summaryParts.push(`${reconPlan.summary.assignmentsToSkip} unchanged`); }
  const summary = summaryParts.length > 0 ? summaryParts.join(', ') : 'No changes';

  const plan: PushPlan = {
    intent,
    preconditions,
    semanticFingerprint: fingerprint,
    summary,
    hasChanges,
    execution: {
      reconciliation: reconPlan,
      workingConfig,
      ...(lastHistory !== undefined ? { lastHistory } : {}),
    },
  };
  return plan;
}

// ---------------------------------------------------------------------------
// executePush — MUTATING
// ---------------------------------------------------------------------------

/**
 * Execute a planned push: apply the change set, write state via session.
 * Emits progress via ctx.events. Does NOT prompt for confirmation.
 */
export async function executePush(
  session: LockedSession,
  ctx: PushContext,
  req: PushRequest,
  plan: PushPlan,
  reporter?: UnknownFieldReporter,
): Promise<PublishResult> {
  if (semanticFingerprint(plan.intent) !== plan.semanticFingerprint) {
    throw new Error('Push plan intent changed after confirmation; refusing to execute');
  }
  validateExecutableIntent(plan);
  const reconPlan = plan.execution.reconciliation;
  const workingConfig = plan.execution.workingConfig;
  const lastHistory = plan.execution.lastHistory;
  const { workspaceRoot, configPath, events } = ctx;
  const abortOnError = req.abortOnError ?? false;
  // The resolver planning used (it memoizes root listings), else a run-local
  // one; only the after-creation guard lists, and only parts created here.
  let runLayouts: PartLayoutResolver | undefined = ctx.partLayouts;
  const executionLayouts = (): PartLayoutResolver => {
    runLayouts ??= createPartLayoutResolver(
      (a, p) => listDirectoryBounded(ctx.client, workingConfig.vocareum.course_id, a, p, '/', { remaining: 1000 }),
    );
    return runLayouts;
  };

  // Dry run
  if (req.dryRun === true) {
    events.emit({ level: 'info', message: 'Dry run complete. No changes made.' });
    return {
      success: true,
      created: [],
      updated: [],
      skipped: [],
      failed: [],
      contentState: {},
      contentSource: {},
      summary: 'Dry run complete',
    };
  }

  // No changes
  if (!plan.hasChanges) {
    events.emit({ level: 'success', message: 'No changes detected. Everything is up to date.' });
    return {
      success: true,
      created: [],
      updated: [],
      skipped: [],
      failed: [],
      contentState: { ...lastHistory?.content_state },
      contentSource: { ...lastHistory?.content_source },
      summary: 'No changes to push',
    };
  }

  // Git state
  const commitSha = await getCommitSha(workspaceRoot).catch((err: unknown) => {
    events.emit({ level: 'debug', message: `Could not get git commit SHA: ${err instanceof Error ? err.message : String(err)}` });
    return 'unknown';
  });
  const userName =
    (await getGitUserName(workspaceRoot).catch((err: unknown) => {
      events.emit({ level: 'debug', message: `Could not get git user name: ${err instanceof Error ? err.message : String(err)}` });
      return null;
    })) ?? 'unknown';

  events.emit({ level: 'info', message: 'Executing push...' });

  const result: PublishResult = {
    success: true,
    created: [],
    updated: [],
    skipped: [],
    failed: [],
    contentState: { ...lastHistory?.content_state },
    // Carried like content_state: every write below writes or deletes the
    // key's source in the same step (spec "Hash provenance", writer table).
    contentSource: { ...lastHistory?.content_source },
    summary: '',
  };

  // Markers first: before anything below can `break assignmentLoop`, every
  // refused asnlib with a trusted value gets push-incomplete (source `push`:
  // push owes this upload). Keeping its old hash is not enough: after a
  // --force-all refusal that hash may equal local, and an earlier abort would
  // then leave asnlib never planned again. On update an untrusted value is
  // left as it is, with its source, so it stays verifiable. On create any
  // retained value is rewritten: the target is a fresh template clone the
  // upload is meant to replace, and a retained hash equal to local would
  // otherwise skip asnlib on every later push (final review I1). An absent
  // value stays absent (a new asnlib stays new and the guard decides again
  // next push). An incomplete-pull value is never overwritten: push-incomplete
  // would make the next push upload the partly pulled directory with reset:1,
  // deleting what the pull missed.
  for (const assignmentIntent of plan.intent.assignments) {
    for (const partIntent of assignmentIntent.parts) {
      for (const block of partIntent.blockedDirectories ?? []) {
        if (block.reason !== 'container-asnlib') { continue; }
        const key = path.join(assignmentIntent.path, partIntent.path, block.dir);
        const currentValue = Object.hasOwn(result.contentState, key) ? result.contentState[key] : undefined;
        if (currentValue === undefined || currentValue === INCOMPLETE_PULL_MARKER) { continue; }
        if (assignmentIntent.action !== 'create') {
          const layout = { source: partIntent.layoutSource, architecture: partIntent.apiArchitecture };
          if (!isTrusted(currentValue, sourceOf(result.contentSource, key), layout)) { continue; }
        }
        result.contentState[key] = PUSH_INCOMPLETE_MARKER;
        result.contentSource[key] = 'push';
      }
    }
  }

  const configUpdates: Config['assignments'] = [];
  let configChanged = false;
  let shouldAbort = false;
  // Once a 403 is hit, the token lacks the rubrics scope for the rest of this
  // run — every subsequently planned rubric write must be recorded as failed,
  // never silently skipped (rule: a 403 fails the run, it does not degrade).
  let rubricsAvailable = true;
  const settingChanges: HistorySettingChange[] = [];
  const fileChanges: HistoryFileChange[] = [];
  const rubricChanges: HistoryRubricChange[] = [];
  const fileSizeState: Record<string, number> = { ...(lastHistory?.file_size_state ?? {}) };
  const intentAssignmentsByPath = new Map(
    plan.intent.assignments.map((assignmentIntent) => [assignmentIntent.path, assignmentIntent]),
  );

  // Course updates
  if (plan.intent.courseSettings !== undefined) {
    try {
      events.emit({ level: 'info', message: 'Updating course settings...' });
      await updateCourse(ctx.client, workingConfig.vocareum.course_id, {
        name: typeof plan.intent.courseSettings.name === 'string'
          ? plan.intent.courseSettings.name
          : undefined,
        description: typeof plan.intent.courseSettings.description === 'string'
          ? plan.intent.courseSettings.description
          : undefined,
      });
      events.emit({ level: 'success', message: 'Course settings updated' });
    } catch (error) {
      events.emit({
        level: 'error',
        message: `Failed to update course settings: ${error instanceof Error ? error.message : 'Unknown'}`,
      });
      result.failed.push({ type: 'assignment', id: 'course', error });
      result.success = false;
      if (abortOnError) { shouldAbort = true; }
    }
  }

  assignmentLoop:
  for (const action of reconPlan.assignments) {
    if (shouldAbort) { break assignmentLoop; }

    let currentUpdateEntry: { type: 'assignment'; id: string; parts: string[] } | null = null;
    /**
     * Did anything at ASSIGNMENT level actually land (metadata write, id
     * discovery)? An `updated` entry with no parts is legitimate when only
     * assignment metadata changed, so the phantom entry can only be pruned when
     * nothing landed at either level.
     */
    let assignmentLevelApplied = false;

    if (action.type === 'error') {
      result.failed.push({
        type: 'assignment',
        id: action.assignment.assignment_id ?? action.assignment.name,
        error: action.reason ?? 'Assignment reconciliation failed',
      });
      result.success = false;
      if (abortOnError) { shouldAbort = true; break assignmentLoop; }
      continue;
    }

    const assignmentIntent = intentAssignmentsByPath.get(action.assignment.path);
    if (action.type === 'skip') {
      for (const partAction of action.parts) {
        result.skipped.push({
          type: 'part',
          id: partAction.part.part_id ?? 'unknown',
          reason: 'No changes',
        });
      }
      continue;
    }
    if (assignmentIntent === undefined) {
      throw new Error(`Push intent is missing assignment "${action.assignment.path}"`);
    }

    if (assignmentIntent.action === 'create') {
      if (assignmentIntent.templateAssignmentId === undefined) {
        events.emit({ level: 'error', message: `Cannot create assignment "${action.assignment.name}": No template ID configured.` });
        events.emit({ level: 'error', message: '' });
        events.emit({ level: 'error', message: 'To fix, add a template to your vocareum.yaml:' });
        events.emit({ level: 'error', message: '  vocareum:' });
        events.emit({ level: 'error', message: '    templates:' });
        events.emit({ level: 'error', message: '      - id: "YOUR_TEMPLATE_ID"' });
        events.emit({ level: 'error', message: '        name: default' });
        events.emit({ level: 'error', message: '' });
        events.emit({ level: 'error', message: 'Then reference it in your assignment with create_from_template: default' });
        result.failed.push({ type: 'assignment', id: action.assignment.name, error: 'Missing template ID' });
        result.success = false;
        if (abortOnError) { shouldAbort = true; break assignmentLoop; }
        continue;
      }

      try {
        events.emit({ level: 'info', message: `Creating assignment: ${action.assignment.name}` });
        const copyResult = await copyAssignment(
          ctx.client,
          assignmentIntent.templateAssignmentId,
          assignmentIntent.name,
          workingConfig.vocareum.course_id,
          assignmentIntent.templateCourseId,
        );
        events.emit({ level: 'success', message: `Created assignment ${action.assignment.name} (${copyResult.assignment_id})` });

        if ((action.assignment.parts ?? []).some((part) => part.rubrics !== undefined)) {
          events.emit({
            level: 'warn',
            message:
              `Rubrics for "${action.assignment.name}" were not reconciled: it was created ` +
              `in this run and carries its template's criteria. Run push again to reconcile ` +
              `them against vocareum.yaml.`,
          });
        }

        action.assignment.assignment_id = copyResult.assignment_id;
        const mapped = mapParts(
          action.assignment.parts,
          copyResult.parts.map((p) => ({ id: p.part_id, seqnum: p.seqnum })),
        );
        for (const m of mapped) { m.configPart.part_id = m.apiPartId; }

        try {
          const fullAssignment = await getAssignment(ctx.client, workingConfig.vocareum.course_id, copyResult.assignment_id);
          const templateSettings = mapAssignmentSettings(fullAssignment, reporter, copyResult.assignment_id);
          if (Object.keys(templateSettings).length > 0) {
            action.assignment.settings = { ...templateSettings, ...action.assignment.settings };
            events.emit({ level: 'debug', message: `Pulled ${Object.keys(templateSettings).length} settings from template` });
          }
          for (const m of mapped) {
            const fullPart = await getPart(ctx.client, workingConfig.vocareum.course_id, copyResult.assignment_id, m.apiPartId);
            const partSettings = mapPartSettings(fullPart, reporter, m.apiPartId);
            if (Object.keys(partSettings).length > 0) {
              m.configPart.settings = { ...partSettings, ...m.configPart.settings };
            }
          }
        } catch (settingsError) {
          events.emit({ level: 'warn', message: `Could not pull template settings: ${settingsError instanceof Error ? settingsError.message : 'Unknown error'}` });
        }

        result.created.push({ type: 'assignment', id: copyResult.assignment_id, parts: mapped.map((m) => m.apiPartId) });
        configUpdates.push(action.assignment);
        configChanged = true;
      } catch (error) {
        events.emit({ level: 'error', message: `Failed to create assignment ${action.assignment.name}`, data: { error } });
        result.failed.push({ type: 'assignment', id: action.assignment.name, error });
        result.success = false;
        continue;
      }
    } else if (assignmentIntent.action === 'update') {
      const updateId = assignmentIntent.assignmentId;
      if (!updateId) {
        events.emit({ level: 'error', message: `Update action for "${action.assignment.name}" has no assignment_id - skipping` });
        result.failed.push({ type: 'assignment', id: action.assignment.name, error: 'Missing assignment_id on update' });
        result.success = false;
        if (abortOnError) { shouldAbort = true; break assignmentLoop; }
        continue;
      }

      currentUpdateEntry = { type: 'assignment', id: updateId, parts: [] };
      assignmentLevelApplied = false;
      result.updated.push(currentUpdateEntry);

      if (action.idDiscoveredByName === true || action.partIdsDiscovered === true) {
        assignmentLevelApplied = true;
        configUpdates.push(action.assignment);
        configChanged = true;
      }

      if (assignmentIntent.settingsPayload !== undefined) {
        try {
          const remoteAssignment = await getAssignment(
            ctx.client,
            workingConfig.vocareum.course_id,
            updateId,
          );
          if (reporter) {
            mapAssignmentSettings(remoteAssignment, reporter, updateId);
          }
          const asnSettings = action.assignment.settings;
          const assignmentKeys: (keyof NonNullable<AssignmentSettings>)[] = [
            'nosubmit', 'publish', 'publish_grades', 'auto_submit', 'grading_on_submit',
            'noworkarea', 'exam_mode', 'exam_duration', 'num_attempts', 'show_end_exam_button',
            'lti_on', 'anonymous_grading', 'grading_visibility', 'live_code_comments',
          ];
          // History records the peer-review values as sent (see peerReviewPayload).
          const peerPayload = peerReviewPayload(asnSettings, { remoteToggle: action.remotePeerReviewToggle });

          pushSettingChange(settingChanges, {
            scope: 'assignment',
            assignment_id: updateId,
            assignment_name: action.assignment.name,
            field: 'name',
            from: remoteAssignment.name,
            to: action.assignment.name,
          });
          const historyEntries: [string, unknown][] = [
            ...assignmentKeys.map((key): [string, unknown] => [key, asnSettings?.[key]]),
            ...Object.entries(peerPayload),
          ];
          for (const [key, toValue] of historyEntries) {
            // A null peer-review date is a real write (it clears the date).
            const isDateClear = toValue === null && (PEER_REVIEW_DATE_KEYS as readonly string[]).includes(key);
            if (!hasSettingValue(toValue) && !isDateClear) { continue; }
            const fromValue = (remoteAssignment as unknown as Record<string, unknown>)[key];
            pushSettingChange(settingChanges, {
              scope: 'assignment',
              assignment_id: updateId,
              assignment_name: action.assignment.name,
              field: key,
              from: fromValue,
              to: toValue,
            });
          }

          const knownAssignmentPayload: AssignmentSettingsPayload = withoutUndefined({
            name: action.assignment.name,
            nosubmit: nullToUndefined(asnSettings?.nosubmit),
            publish: nullToUndefined(asnSettings?.publish),
            publish_grades: nullToUndefined(asnSettings?.publish_grades),
            auto_submit: nullToUndefined(asnSettings?.auto_submit),
            grading_on_submit: nullToUndefined(asnSettings?.grading_on_submit),
            noworkarea: nullToUndefined(asnSettings?.noworkarea),
            exam_mode: nullToUndefined(asnSettings?.exam_mode),
            exam_duration: nullToUndefined(asnSettings?.exam_duration),
            num_attempts: nullToUndefined(asnSettings?.num_attempts),
            show_end_exam_button: nullToUndefined(asnSettings?.show_end_exam_button),
            lti_on: nullToUndefined(asnSettings?.lti_on),
            anonymous_grading: nullToUndefined(asnSettings?.anonymous_grading),
            grading_visibility: nullToUndefined(asnSettings?.grading_visibility),
            live_code_comments: nullToUndefined(asnSettings?.live_code_comments),
            ...peerPayload,
          });

          const filteredAsnUnknowns = filterUnknownSettingsForPayload(
            asnSettings?._unknown_settings,
            RESERVED_ASSIGNMENT_KEYS,
            'assignment',
            action.assignment.name,
            events,
          );
          const hasFilteredUnknowns = Object.keys(filteredAsnUnknowns).length > 0;
          const fullAssignmentPayload =
            assignmentIntent.settingsPayload as AssignmentSettingsPayload;

          try {
            await updateAssignment(
              ctx.client,
              workingConfig.vocareum.course_id,
              updateId,
              fullAssignmentPayload,
            );
          } catch (error) {
            if (!isHttp400(error)) { throw error; }
            if (!hasFilteredUnknowns) { throw error; }
            events.emit({
              level: 'warn',
              message: `Assignment settings update rejected (400) for "${action.assignment.name}" ` +
                `[API: ${describeApiError(error)}]; retrying with known settings only`,
            });
            await updateAssignment(
              ctx.client,
              workingConfig.vocareum.course_id,
              updateId,
              knownAssignmentPayload,
            );
          }
          assignmentLevelApplied = true;
          events.emit({ level: 'success', message: `Updated assignment metadata: ${action.assignment.name}` });
        } catch (error) {
          events.emit({ level: 'error', message: `Failed to update assignment metadata for ${action.assignment.name}`, data: { error } });
          result.failed.push({ type: 'assignment', id: updateId, error });
          result.success = false;
          if (abortOnError) { shouldAbort = true; break assignmentLoop; }
        }
      }
    }

    const partIntentsByPath = new Map(
      assignmentIntent.parts.map((partIntent) => [partIntent.path, partIntent]),
    );

    // Parts & content
    for (const partAction of action.parts) {
      if (shouldAbort) { break assignmentLoop; }

      const partIntent = partIntentsByPath.get(partAction.part.path);
      if (partIntent === undefined && partAction.type === 'skip') {
        result.skipped.push({ type: 'part', id: partAction.part.part_id ?? 'unknown', reason: 'No changes' });
        continue;
      }
      if (partIntent === undefined) {
        throw new Error(
          `Push intent is missing part "${action.assignment.path}/${partAction.part.path}"`
        );
      }

      const partId = partIntent.partId ?? partAction.part.part_id;
      if (partId === null || partId === '') {
        events.emit({ level: 'error', message: `Part ${partAction.part.name} has no ID, skipping` });
        result.failed.push({ type: 'part', id: partAction.part.name ?? 'unknown', error: 'No Part ID' });
        continue;
      }

      let partWasUpdated = false;

      if (partIntent.settingsPayload !== undefined && assignmentIntent.action !== 'create') {
        const partName = partAction.part.name ?? partAction.part.path;
        const partSettings = partAction.part.settings;
        const assignmentId = action.assignment.assignment_id;
        if (assignmentId === null || assignmentId === '') {
          events.emit({ level: 'error', message: `Cannot update part ${partName}: assignment has no ID` });
          result.failed.push({ type: 'part', id: partId, error: 'Assignment has no ID' });
          continue;
        }
        try {
          events.emit({ level: 'info', message: `Updating part settings: ${partName}` });
          let metadataUpdated = true;
          const remotePart = await getPart(
            ctx.client,
            workingConfig.vocareum.course_id,
            assignmentId,
            partId,
          );
          if (reporter) { mapPartSettings(remotePart, reporter, partId); }

          pushSettingChange(settingChanges, {
            scope: 'part',
            assignment_id: assignmentId,
            assignment_name: action.assignment.name,
            part_id: partId,
            part_name: partName,
            field: 'name',
            from: remotePart.name,
            to: partName,
          });
          const toPartSettings = partSettings;
          if (toPartSettings) {
            const partKeys: (keyof NonNullable<PartSettings>)[] = [
              'cloud_labs', 'instant_aws_access', 'session_length', 'monthly_dollar',
              'monthly_time', 'total_time', 'total_dollar', 'late_penalty_percent',
              'late_penalty_percent_rule', 'deadlinedate', 'endlab', 'labtype',
              'container_image', 'number_of_submissions', 'lab_interface',
              'databricks_maxusers', 'tags', 'cleanup_time',
            ];
            const normalizedToFilters = sanitizeSubmissionFilters(normalizeSubmissionFilters(toPartSettings.submission_filters));
            const normalizedFromFilters = sanitizeSubmissionFilters(normalizeSubmissionFilters(remotePart.submission_filters));
            if (hasSettingValue(normalizedToFilters)) {
              pushSettingChange(settingChanges, {
                scope: 'part',
                assignment_id: assignmentId,
                assignment_name: action.assignment.name,
                part_id: partId,
                part_name: partName,
                field: 'submission_filters',
                from: normalizedFromFilters,
                to: normalizedToFilters,
              });
            }
            for (const key of partKeys) {
              const toValue = toPartSettings[key];
              if (!hasSettingValue(toValue)) { continue; }
              const fromValue = remotePart[key as keyof VocareumPartResponse];
              pushSettingChange(settingChanges, {
                scope: 'part',
                assignment_id: assignmentId,
                assignment_name: action.assignment.name,
                part_id: partId,
                part_name: partName,
                field: key,
                from: fromValue,
                to: toValue,
              });
            }
          }

          // labtype/container_image are stripped from update payloads because the
          // write API rejects them. The reconciler still sees the drift, so without
          // this the user gets a green "Updated part" for a write that changed
          // nothing, forever. Say so instead.
          for (const drift of findPlatformFieldDrift(toPartSettings, remotePart)) {
            events.emit({
              level: 'warn',
              message:
                `Part ${partName}: ${drift.key} differs from Vocareum ` +
                `("${drift.remote}" -> "${drift.desired}") but is never sent on ` +
                `updates — the write API rejects it. Change it in the Vocareum UI, or run ` +
                `\`vocgit pull\` to adopt the remote value.`,
            });
          }

          const fullPayload = omitPlatformKeysForUpdate(partIntent.settingsPayload);
          const writeResult = await writePartSettingsWithFallback(
            (payload) => updatePart(ctx.client, workingConfig.vocareum.course_id, assignmentId, partId, payload),
            partName,
            partSettings,
            fullPayload,
            events,
            partId,
          );
          if (writeResult.outcome === 'none') {
            // `none` is the ladder's fall-through: every rung, down to
            // name-only, was attempted and rejected. Nothing was written.
            //
            // This was filed as `skipped`, which reads as "nothing to do" --
            // so a push that dropped the user's settings entirely still
            // reported success (exit 0 under --json, "Push completed
            // successfully!" without it). A green push that silently applied
            // none of the requested settings is the failure this whole area
            // exists to prevent; the adjacent catch block already treats a
            // throw this way, and this is the same outcome by a quieter route.
            metadataUpdated = false;
            const message =
              `Part settings for ${partName} were rejected by Vocareum at every ` +
              `fallback level; nothing was applied`;
            events.emit({
              level: 'error',
              code: 'part_settings_rejected',
              data: {
                part_id: partId,
                part_name: partName,
                phase: 'exhausted',
                dropped_fields: writeResult.dropped,
              },
              message,
            });
            result.failed.push({ type: 'part', id: partId, error: message });
            result.success = false;
            if (abortOnError) { shouldAbort = true; break assignmentLoop; }
          }
          if (metadataUpdated) {
            events.emit({ level: 'success', message: `Updated part ${partName}` });
            partWasUpdated = true;
          }
        } catch (error) {
          events.emit({ level: 'error', message: `Failed to update part settings for ${partId}`, data: { error } });
          result.failed.push({ type: 'part', id: partId, error });
          result.success = false;
          if (abortOnError) { shouldAbort = true; break assignmentLoop; }
        }
      }

      const rubricPlan = partIntent.rubricPlan;

      // The whole pass first, then --abort-on-error: stopping mid-pass would
      // leave a later block unreported (its marker is already written above).
      const blockedDirectories = partIntent.blockedDirectories ?? [];
      for (const block of blockedDirectories) {
        const dirKey = path.join(action.assignment.path, partAction.part.path, block.dir);
        const message = blockedDirectoryMessage(action.assignment, partAction, block);
        events.emit({
          level: 'error',
          code: 'directory_blocked',
          message,
          data: directoryBlockedData(partId, block),
        });
        result.failed.push({ type: 'file', id: dirKey, error: message });
        result.success = false;
      }
      if (blockedDirectories.length > 0 && abortOnError) { shouldAbort = true; break assignmentLoop; }

      if (partIntent.rubricReadFailed !== undefined) {
        // The plan-time read failed (403, body-encoded failure, pagination shortfall,
        // etc.) — rubricPlan stayed undefined so content/settings detection for this part
        // wasn't lost, but that must not read as success here. A green push that silently
        // migrated no points is exactly the failure this feature exists to prevent.
        const message = `Could not read rubrics for "${partAction.part.name ?? partAction.part.path}": ${partIntent.rubricReadFailed}`;
        events.emit({ level: 'error', code: 'rubric_read_failed',
          data: { part_id: partId, reason: String(partIntent.rubricReadFailed) }, message });
        result.failed.push({ type: 'part', id: partId, error: message });
        result.success = false;
        rubricChanges.push({
          assignment_id: action.assignment.assignment_id ?? 'unknown',
          part_id: partId,
          held: 'read-failed',
        });
        if (abortOnError) { shouldAbort = true; break assignmentLoop; }
      }

      if (
        rubricPlan !== undefined &&
        assignmentIntent.action !== 'create' &&
        !rubricsAvailable &&
        (rubricPlan.creates.length > 0 || rubricPlan.updates.length > 0)
      ) {
        // The scope was lost earlier in this run. Record every subsequently skipped part
        // that actually had work to do — the spec requires skipped writes to be recorded,
        // and a silent skip would hide how much of the migration did not happen. An
        // orphan-only part (no creates, no updates) had nothing to write and so nothing to
        // skip; recording it here would report a failure that never occurred. It passes
        // through silently, exactly as it would have without the 403.
        const message = `Rubrics not pushed for "${partAction.part.name ?? partAction.part.path}": token lacks rubric write permission.`;
        events.emit({ level: 'error', code: 'rubric_write_forbidden', data: { part_id: partId }, message });
        result.failed.push({ type: 'part', id: partId, error: message });
        result.success = false;
        rubricChanges.push({
          assignment_id: action.assignment.assignment_id ?? 'unknown',
          part_id: partId,
          held: 'no-scope',
        });
        if (abortOnError) { shouldAbort = true; break assignmentLoop; }
      } else if (rubricPlan !== undefined && assignmentIntent.action !== 'create' && rubricsAvailable) {
        const partLabel = partAction.part.name ?? partAction.part.path;
        // `courseId` does not exist in executePush — the surrounding code reads
        // workingConfig.vocareum.course_id directly. And assignment_id is `string | null`
        // (config.ts), so it must be narrowed before the string-typed API calls.
        const courseId = workingConfig.vocareum.course_id;
        const assignmentId = action.assignment.assignment_id;
        if (assignmentId === null || assignmentId === '') {
          events.emit({ level: 'warn', code: 'rubric_write_skipped', data: { part_id: partAction.part.part_id ?? null },
            message: `Skipping rubrics for "${partLabel}": assignment has no id yet.` });
        } else {
          if (rubricPlan.duplicateNames.length > 0) {
            // Name matching is undefined against duplicates; guessing risks updating the
            // wrong row's points.
            const message =
              `Part "${partLabel}" has duplicate rubric criterion names ` +
              `(${rubricPlan.duplicateNames.join(', ')}); rubrics not pushed for this part.`;
            events.emit({ level: 'error', message });
            result.failed.push({ type: 'part', id: partId, error: message });
            result.success = false;
            rubricChanges.push({
              assignment_id: assignmentId,
              part_id: partId,
              held: 'duplicate-names',
            });
            if (abortOnError) { shouldAbort = true; break assignmentLoop; }
          } else {
            // Both conditions matter: a part with orphans but nothing to create has
            // nothing for non-interactive mode to withhold — its updates should proceed
            // normally, not be marked failed/held over an orphan alone.
            const holdCreates =
              req.nonInteractive === true &&
              rubricPlan.orphans.length > 0 &&
              rubricPlan.creates.length > 0;
            // Collected rather than pushed to result.failed immediately: a part that hits
            // both the orphan hold and a later write failure previously recorded two
            // result.failed entries for the same part id, splitting one story across the
            // array. One entry naming every reason instead.
            const failureMessages: string[] = [];
            if (holdCreates) {
              const message =
                `Part "${partLabel}" has ${rubricPlan.orphans.length} remote rubric ` +
                `criterion(s) with no local counterpart; creating in non-interactive mode ` +
                `could duplicate a renamed criterion and inflate the part's points. ` +
                `Creates held — re-run interactively to confirm.`;
              events.emit({ level: 'error', message });
              failureMessages.push(message);
            }

            let createdOk = false;
            let updatedOk = false;
            let writeFailed = false;
            try {
              if (!holdCreates && rubricPlan.creates.length > 0) {
                await createRubrics(ctx.client, courseId, assignmentId, partId, rubricPlan.creates);
                events.emit({ level: 'success', message: `Created ${rubricPlan.creates.length} rubric criteria on "${partLabel}"` });
                createdOk = true;
                // Set immediately, not once at the end of the try: if updateRubrics
                // throws next, this create still really happened and really changed
                // points, so result.updated must record it even though control jumps
                // straight to catch below.
                partWasUpdated = true;
              }
              if (rubricPlan.updates.length > 0) {
                await updateRubrics(ctx.client, courseId, assignmentId, partId, rubricPlan.updates);
                events.emit({ level: 'success', message: `Updated ${rubricPlan.updates.length} rubric criteria on "${partLabel}"` });
                updatedOk = true;
                partWasUpdated = true;
              }
            } catch (error) {
              if (error instanceof ForbiddenError) {
                // Unlike the read side, this does NOT degrade to a warning: the write was the
                // point. A green push that silently left grading points unmigrated is the
                // failure this feature exists to prevent.
                rubricsAvailable = false;
                events.emit({
                  level: 'error',
                  // The part that actually hit the 403. Only the parts skipped
                  // afterwards carried the code, so a single-part assignment
                  // never emitted it at all.
                  code: 'rubric_write_forbidden',
                  data: { part_id: partId },
                  message:
                    'Rubric writes are not permitted with this API token; rubric sync is ' +
                    'disabled for the rest of this run. Regenerate the token with the rubrics ' +
                    'POST and PUT permissions enabled.',
                });
              } else {
                events.emit({ level: 'error', message: `Rubric write failed for "${partLabel}": ${describeApiError(error)}` });
              }
              failureMessages.push(describeApiError(error));
              writeFailed = true;
            }

            if (failureMessages.length > 0) {
              result.failed.push({ type: 'part', id: partId, error: failureMessages.join('; ') });
              result.success = false;
            }

            // Record what actually happened to this part's rubrics — the criteria written
            // (by name), the resulting point delta, and the hold reason when creates were
            // withheld, the write itself failed, or a write succeeded and a later one then
            // failed. Only the applied portion of the plan (not the full plan) feeds the
            // point projection, so a held create doesn't get counted as though it landed.
            const partialWrite = writeFailed && (createdOk || updatedOk);
            const heldReason = partialWrite
              // Something was written and something then failed: the entry must not read as
              // a clean success with a point delta while result.failed records a failure —
              // the true total is unknown.
              ? 'partial-write'
              : holdCreates
                ? (writeFailed ? 'orphans-held+write-failed' : 'orphans-held')
                : (writeFailed ? 'write-failed' : undefined);
            if (createdOk || updatedOk || heldReason !== undefined) {
              const appliedPlan: RubricSyncPlan = {
                creates: createdOk ? rubricPlan.creates : [],
                updates: updatedOk ? rubricPlan.updates : [],
                orphans: rubricPlan.orphans,
                duplicateNames: [],
              };
              const { before, after, unparseable } = projectedPoints(partAction.remoteRubrics ?? [], appliedPlan);
              const remoteNameById = new Map((partAction.remoteRubrics ?? []).map((r) => [r.id, r.name]));
              // Omit the point projection whenever the total written is not fully known:
              // a write failure, a partial write, or an unparseable maxscore would otherwise
              // misleadingly read as a confirmed total. 'orphans-held' alone (no write
              // failure) still gets a delta — only the withheld creates are excluded from
              // appliedPlan above, so the projection reflects exactly what was written.
              const pointsKnown =
                unparseable.length === 0 &&
                heldReason !== 'write-failed' &&
                heldReason !== 'partial-write' &&
                heldReason !== 'orphans-held+write-failed';
              rubricChanges.push({
                assignment_id: assignmentId,
                part_id: partId,
                created: createdOk ? rubricPlan.creates.map((c) => c.name) : undefined,
                updated: updatedOk
                  ? rubricPlan.updates.map((u) => u.name ?? remoteNameById.get(u.id) ?? u.id)
                  : undefined,
                ...(pointsKnown ? { points_before: before, points_after: after } : {}),
                ...(heldReason !== undefined ? { held: heldReason } : {}),
              });
            }
            if (abortOnError && failureMessages.length > 0) { shouldAbort = true; break assignmentLoop; }
          }
        }
      }

      // Upload exactly the directories represented by the confirmed intent.
      const contentDirectories = Object.keys(partIntent.contentHashes) as DirectoryType[];
      if (contentDirectories.length > 0) {
        const uploadAssignmentId = assignmentIntent.action === 'create'
          ? action.assignment.assignment_id
          : assignmentIntent.assignmentId;
        if (!uploadAssignmentId) {
          events.emit({ level: 'error', message: `Cannot upload content for "${action.assignment.name}": missing assignment ID` });
          result.failed.push({ type: 'part', id: partId, error: 'Assignment has no ID for content upload' });
          result.success = false;
          if (abortOnError) { shouldAbort = true; break assignmentLoop; }
          continue;
        }
        // One zip state per part for the after-creation guard's reads, which
        // run one at a time (as planning shares one per existing part).
        let createdZipState: ZipPartState | undefined;
        // The layout the after-creation guard reads with, resolved once per
        // created part from the new part's own root, whatever
        // vocareum.architecture says: only a proven layout lets a directory
        // the template lacks count as empty, and the labtype guess is never
        // a read path. Uploads keep the planned layout.
        let createdReadLayout: Promise<PartLayout> | undefined;
        for (const dir of contentDirectories) {
          // Defence in depth: the planner never plans a directory it blocked,
          // whatever the reason. The block pass above already reported it with
          // its blockedDirectoryMessage and failed the run; here it is only
          // kept from reaching a reset:1 upload. Value and source stay as they are.
          if (partIntent.blockedDirectories?.some((block) => block.dir === dir) === true) {
            continue;
          }
          // Defence in depth: the planner never plans a directory a partial
          // pull marked, but a reset:1 upload of one would delete every remote
          // file the pull missed, so the executor refuses it too.
          const markedKey = path.join(action.assignment.path, partAction.part.path, dir);
          if (lastHistory?.content_state?.[markedKey] === INCOMPLETE_PULL_MARKER) {
            const block: BlockedDirectory = { dir, reason: 'incomplete-pull' };
            const message = blockedDirectoryMessage(action.assignment, partAction, block);
            events.emit({
              level: 'error',
              code: 'directory_blocked',
              message,
              data: { part_id: partId, directory: dir, reason: block.reason },
            });
            result.failed.push({ type: 'file', id: markedKey, error: message });
            result.contentState[markedKey] = INCOMPLETE_PULL_MARKER;
            result.success = false;
            if (abortOnError) { shouldAbort = true; break assignmentLoop; }
            continue;
          }
          if (partIntent.guardAfterCreate?.includes(dir) === true) {
            // A part created in this run: the template copy may have brought
            // dot paths (`.jupyter/`) that this upload's reset:1 would delete.
            // Checked now, after the copy, exactly as planning checks an
            // existing part (spec U7), with the intent's layout.
            const outcome = await guardDirectoryForHidden({
              baseDir: workspaceRoot,
              key: markedKey,
              pushExcludePatterns: publishExcludePatterns(workingConfig),
              configPath: path.resolve(workspaceRoot, configPath),
              assignmentPath: action.assignment.path,
              read: async (): Promise<RemoteRead | 'unproven'> => {
                createdReadLayout ??= executionLayouts().resolve({
                  labtype: partAction.part.settings?.labtype,
                  assignmentId: uploadAssignmentId,
                  partId,
                  label: path.join(action.assignment.path, partAction.part.path),
                });
                const layout = await createdReadLayout;
                if (layout.source !== 'part') { return 'unproven'; }
                createdZipState ??= newZipPartState();
                return readRemoteDirectory({
                  client: ctx.client,
                  courseId: workingConfig.vocareum.course_id,
                  assignmentId: uploadAssignmentId,
                  partId,
                  dir,
                  layout,
                  zipState: createdZipState,
                  timeoutMs: resolveZipTimeoutMs(),
                  events,
                });
              },
            });
            if (!outcome.ok) {
              const block = hiddenOutcomeBlock(dir, outcome);
              const message = blockedDirectoryMessage(
                action.assignment, partAction, block, { createdThisRun: true },
              );
              events.emit({
                level: 'error',
                code: 'directory_blocked',
                message,
                data: directoryBlockedData(partId, block),
              });
              result.failed.push({ type: 'file', id: markedKey, error: message });
              result.success = false;
              // Spec U7 "no stored value": deleted, not marked push-incomplete
              // as a refused asnlib is, since no value describes the new part's
              // copy. Nothing was uploaded, and a value retained from an older
              // history must not stop the next push from planning (and
              // guarding) it again.
              delete result.contentState[markedKey];
              delete result.contentSource[markedKey];
              if (abortOnError) { shouldAbort = true; break assignmentLoop; }
              continue;
            }
          }
          try {
            const dirKey = path.join(action.assignment.path, partAction.part.path, dir);
            const localDirPath = path.resolve(workspaceRoot, dirKey);
            // Use the effective (working) config exclude patterns so org-level
            // patterns added via hierarchy apply to both hashing and upload.
            const effectiveExcludePatterns = publishExcludePatterns(workingConfig);
            // Walk again after "Proceed with push?": this map is both what is
            // compared with the plan and what is uploaded (spec G5, R4). The
            // links were reported at planning; nothing is re-warned here.
            const follow: FollowOptions = {
              workspaceRoot,
              configPath: path.resolve(workspaceRoot, configPath),
              assignmentPath: action.assignment.path,
            };
            const walked = await readUploadTree(localDirPath, effectiveExcludePatterns, follow);
            const localFiles = walked.files;
            // A refused link (retargeted during the prompt) is the planning
            // refusal; a planned-empty directory that gained files is FW5;
            // any other difference from the confirmed hash is content-changed.
            let changedBlock: BlockedDirectory | undefined;
            if (walked.refusal !== undefined) {
              changedBlock = symlinkBlock(dir, walked.refusal);
            } else if (partIntent.emptyAtPlan?.includes(dir) === true && Object.keys(localFiles).length > 0) {
              // Planned empty, the guard never read Vocareum's copy. A file
              // added since would make this a reset:1 upload nobody checked
              // for remote dot paths (FW5).
              changedBlock = { dir, reason: 'changed-since-plan' };
            } else if (hashFileMap(localFiles) !== partIntent.contentHashes[dir]) {
              changedBlock = { dir, reason: 'changed-since-plan', detail: 'content-changed' };
            }
            if (changedBlock === undefined) {
              // After the walk, as planning's guard does, so a directory
              // linked out of the workspace is reported as the walk's
              // `outside` refusal above rather than thrown here.
              await assertConfinedToWorkspace(workspaceRoot, localDirPath);
            } else {
              const message = blockedDirectoryMessage(action.assignment, partAction, changedBlock);
              events.emit({
                level: 'error',
                code: 'directory_blocked',
                message,
                data: directoryBlockedData(partId, changedBlock),
              });
              // Nothing was sent: the stored hash and source stay as they
              // were, so the next push plans the directory again.
              result.failed.push({ type: 'file', id: dirKey, error: message });
              result.success = false;
              if (abortOnError) { shouldAbort = true; break assignmentLoop; }
              continue;
            }
            const deletePrefix = `${dir}/`;
            const plannedDeletePaths = partIntent.deletePaths?.filter(
              (deletePath) => deletePath.startsWith(deletePrefix),
            ).map((deletePath) => deletePath.slice(deletePrefix.length));
            const reconcileDeletes =
              partIntent.reconcileDeleteDirectories?.includes(dir) === true;
            const syncDeletes = plannedDeletePaths !== undefined || reconcileDeletes;

            const uploadRes = await syncDirectory(
              ctx.client,
              workingConfig.vocareum.course_id,
              uploadAssignmentId,
              partId,
              localDirPath,
              dir,
              {
                syncDeletes,
                ...(plannedDeletePaths !== undefined ? { plannedDeletePaths } : {}),
                excludePatterns: effectiveExcludePatterns,
                userExcludePatterns: userExcludePatterns(workingConfig),
                // The intent's layout, resolved once at planning; never the
                // labtype guess again (spec "Push").
                architecture: partIntent.apiArchitecture,
                layoutSource: partIntent.layoutSource,
                workspaceRoot,
                // The bytes just compared with the plan: never read again.
                files: localFiles,
                follow,
              },
              events,
            );

            if (uploadRes.failed.length > 0) {
              events.emit({ level: 'warn', message: `Some files failed to upload in ${dir}` });
              // Never leave the previous hash: it may already equal the local
              // directory (a --force-all push), and then the next push would
              // never retry what failed here. See PUSH_INCOMPLETE_MARKER.
              // Source `push`: only a trusted or verified directory reaches an
              // upload, so the next push finishes this one without a read.
              result.contentState[dirKey] = PUSH_INCOMPLETE_MARKER;
              result.contentSource[dirKey] = 'push';
              for (const failedFile of uploadRes.failed) {
                result.failed.push({
                  type: 'file',
                  id: `${partId}/${dir}/${failedFile.path}`,
                  error: failedFile.error,
                });
              }
              result.success = false;
              if (abortOnError) { shouldAbort = true; break assignmentLoop; }
            } else {
              result.contentState[dirKey] = uploadRes.directoryHash;
              if (uploadRes.uploaded === false) {
                // Nothing was sent (no included files): the value is the
                // disk's hash, not a push-owned one.
                delete result.contentSource[dirKey];
              } else {
                // The hash of the map sent, every chunk accepted.
                result.contentSource[dirKey] = 'push';
              }
              partWasUpdated = true;

              for (const [relativePath, content] of Object.entries(localFiles)) {
                const fileKey = path.join(action.assignment.path, partAction.part.path, dir, relativePath);
                const currentSize = Buffer.isBuffer(content) ? content.length : Buffer.byteLength(content);
                const previousSize = fileSizeState[fileKey] ?? 0;
                fileChanges.push({
                  path: fileKey,
                  part_id: partId,
                  directory: dir,
                  previous_size: previousSize,
                  current_size: currentSize,
                  delta: currentSize - previousSize,
                });
                fileSizeState[fileKey] = currentSize;
              }
              if (uploadRes.deleted) {
                for (const deletedPath of uploadRes.deleted) {
                  const fileKey = path.join(action.assignment.path, partAction.part.path, dir, deletedPath);
                  const previousSize = fileSizeState[fileKey] ?? 0;
                  fileChanges.push({
                    path: fileKey,
                    part_id: partId,
                    directory: dir,
                    previous_size: previousSize,
                    current_size: 0,
                    delta: -previousSize,
                  });
                  delete fileSizeState[fileKey];
                }
              }
            }
          } catch (error) {
            events.emit({ level: 'error', message: `Failed to upload ${dir} for part ${partId}`, data: { error } });
            // A throw (e.g. a partial multi-chunk upload) leaves the directory in
            // an unknown state: mark it so the next push re-plans it. The first
            // chunk may already have sent reset:1, so the disk now holds part
            // of this push: source `push`, retried without a read.
            const failedKey = path.join(action.assignment.path, partAction.part.path, dir);
            result.contentState[failedKey] = PUSH_INCOMPLETE_MARKER;
            result.contentSource[failedKey] = 'push';
            result.failed.push({ type: 'file', id: `${partId}/${dir}`, error });
            result.success = false;
            if (abortOnError) { shouldAbort = true; break assignmentLoop; }
          }
        }
      }

      if (partWasUpdated && currentUpdateEntry && !currentUpdateEntry.parts.includes(partId)) {
        currentUpdateEntry.parts.push(partId);
      }
    }

    // The entry is pushed when the assignment starts processing, before anything
    // is attempted. If nothing landed at either level -- no parts updated, no
    // metadata write, no id discovery -- it is a claim that a write happened
    // when none did: `push --json` reported counts.updated: 1 with parts: []
    // for a run whose only planned change was a settings update the API
    // rejected at every level.
    if (
      currentUpdateEntry !== null &&
      currentUpdateEntry.parts.length === 0 &&
      !assignmentLevelApplied
    ) {
      const phantomIndex = result.updated.indexOf(currentUpdateEntry);
      if (phantomIndex !== -1) { result.updated.splice(phantomIndex, 1); }
      currentUpdateEntry = null;
    }
  }

  // Build history entry and write config
  const settingsState = result.success
    ? {
        ...(lastHistory?.settings_state ?? {}),
        ...collectSettingsState({
          ...workingConfig,
          assignments: reconPlan.assignments.map((assignmentAction) => assignmentAction.assignment),
        }),
      }
    : lastHistory?.settings_state;

  const historyEntry: PublishHistory = {
    timestamp: new Date().toISOString(),
    commit_sha: commitSha,
    published_by: userName,
    status: result.success ? 'success' : 'failed',
    content_state: result.contentState,
    ...(Object.keys(result.contentSource).length > 0 ? { content_source: result.contentSource } : {}),
    settings_state: settingsState,
    file_size_state: fileSizeState,
    changes:
      settingChanges.length > 0 || fileChanges.length > 0 || rubricChanges.length > 0
        ? {
            settings: settingChanges.length > 0 ? settingChanges : undefined,
            files: fileChanges.length > 0 ? fileChanges : undefined,
            rubrics: rubricChanges.length > 0 ? rubricChanges : undefined,
          }
        : undefined,
    created: result.created.map((c) => ({ assignment: c.id, parts: c.parts ?? [] })),
    updated:
      result.updated.length > 0
        ? result.updated.map((u) => ({ assignment: u.id, parts: u.parts ?? [] }))
        : undefined,
    failed:
      result.failed.length > 0
        ? result.failed.map((f) => ({
            type: f.type,
            id: f.id,
            error: f.error instanceof Error ? f.error.message : String(f.error),
          }))
        : undefined,
  };

  await session.applyConfigUpdate({
    assignments: configChanged ? configUpdates : undefined,
    publish_history: [historyEntry],
  });

  // Auto-commit
  if (
    (req.autoCommit ?? false) &&
    (configChanged || Object.keys(result.contentState).length > 0)
  ) {
    try {
      await commitChanges(
        'chore: update vocareum config [skip ci]',
        [path.resolve(workspaceRoot, configPath)],
        workspaceRoot,
      );
    } catch (error) {
      events.emit({
        level: 'warn',
        code: 'auto_commit_failed',
        data: { reason: error instanceof Error ? error.message : String(error) },
        message: `Failed to auto-commit config changes: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  result.summary = `Pushed: ${result.created.length} created, ${result.updated.length} updated.`;
  return result;
}
