/**
 * Per-scope sets describing which keys in a Vocareum API response
 * count as "known settings" vs "non-settings" (identity, routed elsewhere,
 * intentionally dropped). Used by mappers to detect unknown drift.
 *
 * Course sets are defined but unused at runtime this phase (see spec
 * "Deferred" section); they exist so partition() and tests have hooks.
 */

export const KNOWN_COURSE_SETTING_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
]);

export const NON_SETTING_FIELDS_COURSE: ReadonlySet<string> = new Set([
  'id',
  'org_id',
]);

/**
 * Peer-review assignment settings. Probed writable on 2026-11-10 (test course
 * 215500; see the settings probe findings): every key round-trips through an
 * assignment PUT, with these server rules —
 * - peer_hide_code / peer_gallery / peer_grading_toggle may be true only when
 *   peer_review_toggle is true (in the same payload is enough); turning the
 *   toggle off resets them to false server-side.
 * - peer_review_start_date / peer_review_end_date: `YYYY-MM-DD` or null.
 * - enums: see the AssignmentSettingsSchema.
 * Before this they rode through `_unknown_settings` untyped (field report #5).
 */
export const PEER_REVIEW_SETTING_KEYS = [
  'peer_review_toggle',
  'peer_schedule_mode',
  'peer_review_start_date',
  'peer_review_end_date',
  'peer_hide_code',
  'peer_gallery',
  'peer_grading_toggle',
  'reviews_number',
  'reviewguide',
  'reviewpenalty',
  'reviewpenalty_percentrule',
  'reviewcalc',
] as const;

export type PeerReviewSettingKey = (typeof PEER_REVIEW_SETTING_KEYS)[number];

/** Peer-review options Vocareum accepts as true only while peer review is enabled. */
export const PEER_REVIEW_DEPENDENT_KEYS = ['peer_hide_code', 'peer_gallery', 'peer_grading_toggle'] as const;

/** Peer-review dates, where an explicit null means "clear it" (probed 2026-11-10). */
export const PEER_REVIEW_DATE_KEYS = ['peer_review_start_date', 'peer_review_end_date'] as const;

export const KNOWN_ASSIGNMENT_SETTING_KEYS: ReadonlySet<string> = new Set([
  'nosubmit',
  'publish',
  'publish_grades',
  'auto_submit',
  'grading_on_submit',
  'noworkarea',
  'exam_mode',
  'exam_duration',
  'num_attempts',
  'show_end_exam_button',
  'lti_on',
  'anonymous_grading',
  'grading_visibility',
  'live_code_comments',
  ...PEER_REVIEW_SETTING_KEYS,
]);

export const OBSERVED_ASSIGNMENT_SETTING_KEYS: ReadonlySet<string> = new Set([
  'description',
  // Derived from the parts' max_points, which derive from rubric maxscore. Not storable —
  // an assignment PUT setting it is rejected outright. Observed, never written.
  'total_points',
  'copy_startercode',
  'uncompressupload',
  'send_webhook',
]);

export const NON_SETTING_FIELDS_ASSIGNMENT: ReadonlySet<string> = new Set([
  'id',
  'courseid',
  'name',
  'due_date',
  'points',
  'deleted',
  'published',
  'gradespublished',    // read-side counterpart for writable publish_grades
  // Server-managed identity / structural / read-only metadata. These are
  // returned by the API but are not instructor-configurable lab settings, so
  // they are dropped (not preserved under _unknown_settings, not pushed back).
  // Classified from a real pull report (v1.0.20).
  'create_method',      // how the resource was created
  'groupdisplayorder',  // server-managed ordering
  'groupid',            // grouping identifier
  'masterid',           // reference to the template/master it was copied from
  'num_parts',          // derived count of parts
  'part_ids',           // the assignment's part-ID list (structure, not config)
  'lti_url',            // server-derived LTI launch URL (encodes course/assignment IDs)
]);

export const KNOWN_PART_SETTING_KEYS: ReadonlySet<string> = new Set([
  'submission_filters',
  'cloud_labs',
  'instant_aws_access',
  'session_length',
  'monthly_dollar',
  'monthly_time',
  'total_time',
  'total_dollar',
  'late_penalty_percent',
  'late_penalty_percent_rule',
  'deadlinedate',
  'endlab',
  'labtype',
  'container_image',
  'number_of_submissions',
  'lab_interface',
  'databricks_maxusers',
  'tags',
  // String or number in, string out. Stored or ignored by labtype
  // (CLEANUP_TIME_IGNORED_LABTYPES in core/reconciler.ts), probed 2026-11-10/17.
  'cleanup_time',
]);

export const OBSERVED_PART_SETTING_KEYS: ReadonlySet<string> = new Set([
  'description',
  // Derived: Σ rubric maxscore where exclude !== true. Accepted on a part PUT and silently
  // discarded (VOC-4003) because there is no such stored field. Observed, never written.
  // Membership here also makes it reserved, so _unknown_settings.max_points cannot smuggle
  // it back into an outgoing payload.
  'max_points',
  // Field report #3. Probed 2026-11-10: a part PUT ignores both when sent
  // without labtype, and with labtype the server validates them against the
  // labtype's CURRENT image list (and push never sends labtype). Image IDs are
  // tenant-scoped — an NA id means nothing on EU — so they are kept for
  // reference only. Membership here also reserves them: a pulled
  // `_unknown_settings.container_image_id` can never ride a push to another
  // tenant.
  'container_image_id',
  'container_image_label',
]);

export const NON_SETTING_FIELDS_PART: ReadonlySet<string> = new Set([
  'id',
  'courseid',
  'assignmentid',
  'name',
  'seqnum',
  'deleted',
  'part_url',
  // Server-managed identity metadata (see NON_SETTING_FIELDS_ASSIGNMENT note).
  // Classified from a real pull report (v1.0.20).
  'create_method',  // how the part was created
  'masterid',       // reference to the template/master it was copied from
  // Rubrics are part-scoped config, but they are stored at `part.rubrics` and
  // written through the dedicated rubrics endpoint (src/api/rubrics.ts), never
  // through this part-settings PUT. Listing it here keeps it out of both
  // directions of the _unknown_settings pass-through: it lands in
  // RESERVED_PART_KEYS (payload-helpers.ts) so a hand-written
  // `_unknown_settings.rubrics` can't sneak into the outgoing payload, and it
  // stops mapPartSettings from ever capturing a future server-sent `rubrics`
  // key into `_unknown_settings` in the first place (partitionApiResponse
  // treats NON_SETTING_FIELDS_* as excluded before the unknown-field split).
  'rubrics',
]);

export interface PartitionResult {
  knownFields: Record<string, unknown>;
  unknownFields: Record<string, unknown>;
}

export function partitionApiResponse(
  response: Record<string, unknown>,
  knownKeys: ReadonlySet<string>,
  nonSettingFields: ReadonlySet<string>
): PartitionResult {
  const knownFields: Record<string, unknown> = {};
  const unknownFields: Record<string, unknown> = {};
  for (const key of Object.keys(response)) {
    if (nonSettingFields.has(key)) {
      continue;
    }
    if (knownKeys.has(key)) {
      knownFields[key] = response[key];
    } else {
      unknownFields[key] = response[key];
    }
  }
  return { knownFields, unknownFields };
}
