import { readDirectory } from '../utils/files';
import { hasDotSegment, collapseDotPath } from '../utils/dot-paths';
import type { RemoteRead } from './layout-verification';

/** How many collapsed paths a refusal lists; `count` carries the full total. */
const MAX_REPORTED_PATHS = 20;

/** The guard's verdict for one directory. */
export type HiddenGuardOutcome =
  | { ok: true }
  | { ok: false; reason: 'hidden-files'; paths: string[]; count: number }
  | { ok: false; reason: 'hidden-check-incomplete'; detail: string };

/**
 * The exact set of relative paths an upload of this directory would send:
 * the keys of `readDirectory` (so symlinks and push-excluded files are absent),
 * with backslashes normalised to `/`.
 *
 * @param dirAbs - Absolute local directory
 * @param pushExcludePatterns - Patterns push excludes (`.gitkeep` included)
 */
export async function uploadMapPaths(
  dirAbs: string,
  pushExcludePatterns: string[]
): Promise<Set<string>> {
  const files = await readDirectory(dirAbs, pushExcludePatterns);
  return new Set(Object.keys(files).map((k) => k.replace(/\\/g, '/')));
}

/**
 * Remote dot paths that an upload would not re-send (and `reset: 1` would
 * therefore destroy), collapsed to their first dot segment, deduplicated and
 * sorted. Non-dot remote paths are not this guard's concern.
 *
 * @param remotePaths - Remote paths relative to the directory
 * @param upload - The upload map from {@link uploadMapPaths}
 */
export function findHiddenViolations(
  remotePaths: Iterable<string>,
  upload: ReadonlySet<string>
): string[] {
  const out = new Set<string>();
  for (const p of remotePaths) {
    if (hasDotSegment(p) && !upload.has(p)) {
      out.add(collapseDotPath(p));
    }
  }
  return [...out].sort();
}

/**
 * Compare the remote's dot paths with what the push would upload.
 *
 * @param args.remote - The proven remote read, or `'unproven'` when the course layout is unknown
 * @param args.dirAbs - Absolute local directory
 * @param args.pushExcludePatterns - Patterns push excludes
 * @param args.upload - The upload map when the caller already computed it (read once, not twice)
 * @returns ok, the violating dot paths, or that the check could not be made
 */
export async function checkHiddenFiles(args: {
  remote: RemoteRead | 'unproven';
  dirAbs: string;
  pushExcludePatterns: string[];
  upload?: ReadonlySet<string>;
}): Promise<HiddenGuardOutcome> {
  const { remote } = args;
  if (remote === 'unproven') {
    return {
      ok: false,
      reason: 'hidden-check-incomplete',
      detail: 'the course layout is unproven, so remote dot files cannot be checked',
    };
  }
  if (!remote.ok) {
    return { ok: false, reason: 'hidden-check-incomplete', detail: remote.reason };
  }
  const upload = args.upload ?? await uploadMapPaths(args.dirAbs, args.pushExcludePatterns);
  const violations = findHiddenViolations(Object.keys(remote.files), upload);
  if (violations.length === 0) { return { ok: true }; }
  return {
    ok: false,
    reason: 'hidden-files',
    paths: violations.slice(0, MAX_REPORTED_PATHS),
    count: violations.length,
  };
}
