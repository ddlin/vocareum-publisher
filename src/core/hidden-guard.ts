import * as path from 'path';
import { readDirectory, compileExcludedPathMatcher } from '../utils/files';
import { hasDotSegment, collapseDotPath } from '../utils/dot-paths';
import { sanitizeLogString } from '../api/client';
import { assertConfinedToWorkspace } from './local-scan';
import type { RemoteRead } from './layout-verification';

/** How many collapsed paths a refusal lists; `count` carries the full total. */
const MAX_REPORTED_PATHS = 20;

/** The guard's verdict for one directory. */
export type HiddenGuardOutcome =
  | { ok: true; emptyUpload?: true }
  | { ok: false; reason: 'hidden-files'; paths: string[]; count: number; copyable: boolean }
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
 * Whether copying the violating remote files into the repository could ever
 * satisfy the guard (spec U6): only if none of them is under `.git/` or
 * matches a push exclude (`.gitkeep` included), since those are never in the
 * upload map. Decided on the full paths: the collapsed names a refusal lists
 * (`.jupyter/`) lose what a file pattern such as `.jupyter/*.json` matches.
 *
 * @param remotePaths - Remote paths relative to the directory
 * @param upload - The upload map from {@link uploadMapPaths}
 * @param pushExcludePatterns - Patterns push excludes
 */
export function copyingCouldSatisfy(
  remotePaths: Iterable<string>,
  upload: ReadonlySet<string>,
  pushExcludePatterns: string[],
): boolean {
  const isExcluded = compileExcludedPathMatcher(pushExcludePatterns);
  for (const p of remotePaths) {
    if (!hasDotSegment(p) || upload.has(p)) { continue; }
    if (p.split('/').includes('.git') || isExcluded(p)) { return false; }
  }
  return true;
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
  const remotePaths = Object.keys(remote.files);
  const violations = findHiddenViolations(remotePaths, upload);
  if (violations.length === 0) { return { ok: true }; }
  return {
    ok: false,
    reason: 'hidden-files',
    paths: violations.slice(0, MAX_REPORTED_PATHS),
    count: violations.length,
    copyable: copyingCouldSatisfy(remotePaths, upload, args.pushExcludePatterns),
  };
}

/**
 * The guard for one directory a push is about to upload (spec U2–U5), shared
 * by planning (existing parts) and execution (parts created in this run, U7),
 * so both decide alike. An empty upload map is not read: the uploader sends
 * nothing for it, so no `reset: 1` can delete anything. That pass says so
 * (`emptyUpload`), because it holds only while the directory stays empty.
 * Never throws: a
 * missing or unreadable local tree, a workspace escape or a throw out of
 * `read` is `hidden-check-incomplete` with a sanitized detail.
 *
 * @param args.baseDir - Workspace root
 * @param args.key - Directory key relative to the workspace (assignment/part/dir)
 * @param args.pushExcludePatterns - `publishExcludePatterns(config)`
 * @param args.read - Vocareum's copy, or `'unproven'`; called only for a non-empty upload map
 * @returns the verdict for this directory
 */
export async function guardDirectoryForHidden(args: {
  baseDir: string;
  key: string;
  pushExcludePatterns: string[];
  read: () => Promise<RemoteRead | 'unproven'>;
}): Promise<HiddenGuardOutcome> {
  try {
    await assertConfinedToWorkspace(args.baseDir, args.key);
    const dirAbs = path.resolve(args.baseDir, args.key);
    const upload = await uploadMapPaths(dirAbs, args.pushExcludePatterns);
    if (upload.size === 0) { return { ok: true, emptyUpload: true }; }
    const remote = await args.read();
    return await checkHiddenFiles({ remote, dirAbs, pushExcludePatterns: args.pushExcludePatterns, upload });
  } catch (error) {
    return {
      ok: false, reason: 'hidden-check-incomplete',
      detail: sanitizeLogString(error instanceof Error ? error.message : String(error)),
    };
  }
}
