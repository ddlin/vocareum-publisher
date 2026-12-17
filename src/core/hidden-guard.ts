import * as path from 'path';
import { compileExcludedPathMatcher } from '../utils/files';
import { listUploadTree, type FollowOptions, type SymlinkRefusal } from '../utils/upload-tree';
import { hasDotSegment, collapseDotPath } from '../utils/dot-paths';
import { sanitizeLogString } from '../api/client';
import { assertConfinedToWorkspace, assertLexicallyInWorkspace, symlinkBlock } from './local-scan';
import type { DirectoryType } from '../types/config';
import type { BlockedDirectory } from '../types/state';
import type { RemoteRead } from './layout-verification';

/** How many collapsed paths a refusal lists; `count` carries the full total. */
const MAX_REPORTED_PATHS = 20;

/** The guard's verdict for one directory. */
export type HiddenGuardOutcome =
  | { ok: true; emptyUpload?: true }
  | { ok: false; reason: 'hidden-files'; paths: string[]; count: number; copyable: boolean }
  | { ok: false; reason: 'hidden-check-incomplete'; detail: string }
  | { ok: false; reason: 'symlink'; refusal: SymlinkRefusal };

/**
 * The block a refusing guard verdict becomes, the same from planning and from
 * the after-creation guard.
 *
 * @param dir - The refused directory
 * @param outcome - A refusing verdict from {@link guardDirectoryForHidden}
 * @returns the directory's block
 */
export function hiddenOutcomeBlock(
  dir: DirectoryType,
  outcome: Exclude<HiddenGuardOutcome, { ok: true }>,
): BlockedDirectory {
  if (outcome.reason === 'hidden-files') {
    return { dir, reason: 'hidden-files', paths: outcome.paths, count: outcome.count, copyable: outcome.copyable };
  }
  if (outcome.reason === 'symlink') { return symlinkBlock(dir, outcome.refusal); }
  return { dir, reason: 'hidden-check-incomplete', detail: outcome.detail };
}

/** The upload map's paths, or the walk's refusal: a refused directory has no map. */
export type UploadMapPaths =
  | { paths: Set<string>; refusal?: undefined }
  | { paths?: undefined; refusal: SymlinkRefusal };

/**
 * The exact set of relative paths an upload of this directory would send:
 * the keys of the follow-aware walk (`listUploadTree`; no file is read), so a followed link's
 * path counts as re-sent and push-excluded files are absent (spec R7). A walk
 * that refuses a link returns no set: that directory is refused `symlink`
 * (planning already blocked it), never judged on a partial map.
 *
 * @param dirAbs - Absolute local directory
 * @param pushExcludePatterns - Patterns push excludes (`.gitkeep` included)
 * @param follow - How links are judged (workspace root, config path, assignment path)
 */
export async function uploadMapPaths(
  dirAbs: string,
  pushExcludePatterns: string[],
  follow: FollowOptions,
): Promise<UploadMapPaths> {
  const walked = await listUploadTree(dirAbs, pushExcludePatterns, follow);
  if (walked.refusal !== undefined) { return { refusal: walked.refusal }; }
  return { paths: new Set(walked.entries.map((e) => e.key.replace(/\\/g, '/'))) };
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
 * @param args.follow - How links are judged when the map is walked here; default: the
 *   directory is its own workspace, so every link leaving it is refused
 * @returns ok, the violating dot paths, a link refusal, or that the check could not be made
 */
export async function checkHiddenFiles(args: {
  remote: RemoteRead | 'unproven';
  dirAbs: string;
  pushExcludePatterns: string[];
  upload?: ReadonlySet<string>;
  follow?: FollowOptions;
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
  let upload = args.upload;
  if (upload === undefined) {
    const walked = await uploadMapPaths(
      args.dirAbs, args.pushExcludePatterns, args.follow ?? { workspaceRoot: args.dirAbs },
    );
    if (walked.refusal !== undefined) { return { ok: false, reason: 'symlink', refusal: walked.refusal }; }
    upload = walked.paths;
  }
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
 * A walk that refuses a link is `symlink` (R7): the directory is refused for
 * its link, not judged on a partial map, and Vocareum's copy is not read.
 * Never throws: a
 * missing or unreadable local tree, a workspace escape or a throw out of
 * `read` is `hidden-check-incomplete` with a sanitized detail.
 *
 * @param args.baseDir - Workspace root
 * @param args.key - Directory key relative to the workspace (assignment/part/dir)
 * @param args.pushExcludePatterns - `publishExcludePatterns(config)`
 * @param args.read - Vocareum's copy, or `'unproven'`; called only for a non-empty upload map
 * @param args.configPath - Absolute config path, for the walk's `config-file` rule
 * @param args.assignmentPath - Workspace-relative assignment path, for the walk's dot rule
 * @returns the verdict for this directory
 */
export async function guardDirectoryForHidden(args: {
  baseDir: string;
  key: string;
  pushExcludePatterns: string[];
  read: () => Promise<RemoteRead | 'unproven'>;
  configPath?: string;
  assignmentPath?: string;
}): Promise<HiddenGuardOutcome> {
  try {
    assertLexicallyInWorkspace(args.baseDir, args.key);
    const workspaceRoot = path.resolve(args.baseDir);
    const dirAbs = path.resolve(workspaceRoot, args.key);
    const walked = await uploadMapPaths(dirAbs, args.pushExcludePatterns, {
      workspaceRoot,
      ...(args.configPath !== undefined ? { configPath: args.configPath } : {}),
      ...(args.assignmentPath !== undefined ? { assignmentPath: args.assignmentPath } : {}),
    });
    // The walk judges a directory linked out of the workspace (`outside`)
    // before the confinement check would call it an incomplete check.
    if (walked.refusal !== undefined) { return { ok: false, reason: 'symlink', refusal: walked.refusal }; }
    await assertConfinedToWorkspace(args.baseDir, args.key);
    const upload = walked.paths;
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
