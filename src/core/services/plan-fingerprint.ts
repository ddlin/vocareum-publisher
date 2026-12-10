import { createHash } from 'node:crypto';
import type { PushIntent } from './types';

/**
 * Recursively sorts all object keys to produce a canonical representation.
 * Arrays are left as-is (will be sorted at the structural level before serialization).
 */
function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'object') {
    if (Array.isArray(value)) {
      // Don't sort arrays here; they'll be sorted at the structural level
      return value.map(item => canonicalizeValue(item));
    } else {
      // Sort object keys recursively
      const sorted: Record<string, unknown> = {};
      const keys = Object.keys(value).sort();
      for (const key of keys) {
        sorted[key] = canonicalizeValue((value as Record<string, unknown>)[key]);
      }
      return sorted;
    }
  }

  return value;
}

/**
 * Produces a canonical, order-independent SHA-256 fingerprint of the entire PushIntent.
 * The fingerprint includes:
 * - assignment paths, assignmentIds, templateAssignmentIds, actions, settingsPayloads
 * - part paths, partIds, contentHashes, settingsPayloads, deletePaths,
 *   reconcileDeleteDirectories, rubricPlan, rubricReadFailed, blockedDirectories
 *   (reason, check and detail), guardAfterCreate, hiddenReplaced, emptyAtPlan, apiArchitecture, layoutSource
 *
 * Canonicalization:
 * 1. Sort assignments by path
 * 2. Sort parts within each assignment by path
 * 3. Recursively sort all object keys (so settingsPayload key order doesn't matter)
 * 4. Stringify and hash with SHA-256
 *
 * A change to any content hash, settings value, delete path, template id, or action
 * will change the fingerprint; reordering will not.
 */
export function semanticFingerprint(intent: PushIntent): string {
  // Sort assignments by path
  const sortedAssignments = [...intent.assignments].sort((a, b) => a.path.localeCompare(b.path));

  // For each assignment, sort parts by path and canonicalize
  const canonicalIntentStructure = {
    assignments: sortedAssignments.map(assignment => ({
      path: assignment.path,
      name: assignment.name,
      assignmentId: assignment.assignmentId,
      templateAssignmentId: assignment.templateAssignmentId,
      templateCourseId: assignment.templateCourseId,
      action: assignment.action,
      settingsPayload: assignment.settingsPayload,
      parts: [...assignment.parts]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map(part => ({
          partId: part.partId,
          path: part.path,
          contentHashes: part.contentHashes,
          settingsPayload: part.settingsPayload,
          deletePaths: part.deletePaths ? [...part.deletePaths].sort() : undefined,
          reconcileDeleteDirectories: part.reconcileDeleteDirectories
            ? [...part.reconcileDeleteDirectories].sort()
            : undefined,
          // Carries the actual criteria to be written, not counts: a count would not
          // shift when a maxscore changes, which is the facade AGENTS.md #15 forbids.
          rubricPlan: part.rubricPlan,
          // A newly-failing (or newly-recovering) rubric read must shift the plan's
          // identity too — otherwise a stale fingerprint could mask the failure.
          rubricReadFailed: part.rubricReadFailed,
          // A directory becoming blocked (or unblocked by a complete pull)
          // changes what executePush does, so it must shift the fingerprint.
          // Sorted by dir: the default comparator cannot order objects, so the
          // same blocks in another order would otherwise change the fingerprint.
          // Each block whole: a changed check or detail is a different refusal.
          blockedDirectories: part.blockedDirectories
            ? [...part.blockedDirectories]
              .sort((a, b) => a.dir.localeCompare(b.dir) || a.reason.localeCompare(b.reason))
              .map((block) => ({ dir: block.dir, reason: block.reason, check: block.check, detail: block.detail, paths: block.paths, count: block.count, copyable: block.copyable }))
            : undefined,
          // A created part's directories are guarded after the copy (U7):
          // the marker decides whether execution may refuse them.
          guardAfterCreate: part.guardAfterCreate ? [...part.guardAfterCreate].sort() : undefined,
          // An allowed replacement turns a refusal into an upload that deletes
          // these remote dot paths (C1). Sorted by dir, so order is not identity.
          hiddenReplaced: part.hiddenReplaced
            ? [...part.hiddenReplaced]
              .sort((a, b) => a.dir.localeCompare(b.dir))
              .map((r) => ({ dir: r.dir, paths: [...r.paths].sort(), count: r.count }))
            : undefined,
          // Decides whether execution may upload a directory that gained files.
          emptyAtPlan: part.emptyAtPlan ? [...part.emptyAtPlan].sort() : undefined,
          // Every upload and listing of the part goes through these paths.
          apiArchitecture: part.apiArchitecture,
          layoutSource: part.layoutSource,
        })),
    })),
  };

  // Include courseSettings so a course-settings change shifts the fingerprint.
  const withCourse = intent.courseSettings !== undefined
    ? { ...canonicalIntentStructure, courseSettings: intent.courseSettings }
    : canonicalIntentStructure;

  // Recursively canonicalize all object keys
  const canonicalized = canonicalizeValue(withCourse);

  // Stringify and hash
  const canonicalJson = JSON.stringify(canonicalized);
  return createHash('sha256').update(canonicalJson).digest('hex');
}
