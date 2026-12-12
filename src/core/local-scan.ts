/**
 * Local Content Scan
 *
 * Offline (no API) CONTENT change detection: compares local directory hashes
 * against the last recorded publish state in vocareum.yaml. This is the single
 * source of truth for "what would `vocgit push` upload" — the reconciler and
 * `vocgit status --json` (consumed by the VS Code extension) both use it.
 *
 * Scope: content only. Push additionally compares assignment/part SETTINGS
 * against the remote (reconciler, requires API) — a content-synced assignment
 * can still receive settings updates on push. Do not extend this module with a
 * partial local settings diff; settings equality lives with the reconciler
 * until consolidated into a single settings-diff module.
 */

import * as path from 'path';
import { promises as fs } from 'fs';
import { hashUploadTree, type FollowedLink, type FollowOptions, type SymlinkRefusal } from '../utils/upload-tree';
import type { PullZipSettings } from '../utils/zip-switches';
import { isLexicallyInside, isPathConfinedToBase } from '../utils/path-security';
import {
  ELITE_DIRECTORIES,
  CONTAINER_DIRECTORIES,
  DEFAULT_PART_DIRECTORIES,
  type Config,
  type Assignment,
  type Part,
  type DirectoryType,
  type PublishHistory,
} from '../types/config';
import type { BlockedDirectory } from '../types/state';
import {
  symlinkBlockedMessage, followedLinkStatusMessage, followedLinkKey, followedLinkDedupKey,
  symlinkFollowedData, symlinkBlockedData,
} from './symlink-diagnostics';

/**
 * Local content-sync status.
 * - `pending_create`: no assignment_id and create_from_template is true — push will act
 * - `unlinked`: no assignment_id and no template — push may link by name,
 *   skip, or abort depending on on_missing_id; not locally decidable
 * - `error`: the directory could not be read (e.g. permissions) — isolated
 *   to the affected subtree, the rest of the scan continues
 */
export type LocalSyncStatus = 'synced' | 'needs_publish' | 'unknown' | 'pending_create' | 'unlinked' | 'error';

type PartLevelStatus = Exclude<LocalSyncStatus, 'pending_create' | 'unlinked'>;

export interface DirectoryScan {
  directory: DirectoryType;
  status: PartLevelStatus;
}

export interface PartScan {
  path: string;
  part_id: string | null;
  status: PartLevelStatus;
  directories: DirectoryScan[];
}

export interface AssignmentScan {
  path: string;
  name: string;
  assignment_id: string | null;
  status: LocalSyncStatus;
  parts: PartScan[];
}

/**
 * A diagnostic the scan found: the same codes, wording and data as push emits
 * for the same link, so `status --json` and `push` tell one story.
 */
export interface ScanDiagnostic {
  code: 'symlink_followed' | 'directory_blocked';
  level: 'warn' | 'error';
  message: string;
  data: Record<string, unknown>;
}

export interface LocalScanResult {
  assignments: AssignmentScan[];
  /** Followed links (`symlink_followed`) and refused directories (`directory_blocked`), one per directory and link path. */
  diagnostics: ScanDiagnostic[];
  summary: {
    synced: number;
    needs_publish: number;
    unknown: number;
    pending_create: number;
    unlinked: number;
    error: number;
  };
}

/**
 * The history entry push compares against: publish_history[0]. updateConfig
 * keeps the array sorted newest-first; trusting [0] (rather than re-deriving
 * a max timestamp) keeps status, scanner, and publisher on one baseline.
 */
export function latestHistoryEntry(config: Pick<Config, 'publish_history'>): PublishHistory | undefined {
  return config.publish_history?.[0];
}

/**
 * The exclude patterns the publisher applies when hashing/uploading.
 * Reconciler, publisher, and scanner must agree or hashes won't round-trip.
 */
export function publishExcludePatterns(config: Pick<Config, 'publish_options'>): string[] {
  return ['.gitkeep', '**/.gitkeep', ...(config.publish_options?.exclude_patterns ?? [])];
}

/**
 * The user's own exclude patterns, without the built-in `.gitkeep` entries.
 * Items that normalise to no segments (`''`, `'/'`) are dropped: they match
 * nothing, and must not switch off the zip download.
 */
export function userExcludePatterns(config: Pick<Config, 'publish_options'>): string[] {
  return (config.publish_options?.exclude_patterns ?? []).filter(
    (pattern) => pattern.replace(/\\/g, '/').split('/').some((part) => part.length > 0),
  );
}

/** True when the config has at least one effective user exclude pattern. */
export function hasUserExcludePatterns(config: Pick<Config, 'publish_options'>): boolean {
  return userExcludePatterns(config).length > 0;
}

/**
 * Zip settings for a pull: the zip bundles excluded files and cannot filter
 * them, so it is turned off whenever the user excludes something.
 */
export function pullZipFor(
  zip: PullZipSettings | undefined,
  config: Pick<Config, 'publish_options'>,
): PullZipSettings | undefined {
  return hasUserExcludePatterns(config) ? undefined : zip;
}

/**
 * Directories the push pipeline syncs for a part: an explicit part-level
 * override wins, then the course architecture set, then the default union.
 */
export function directoriesForPart(config: Config, part: Part): DirectoryType[] {
  const archDirs = config.vocareum.architecture === 'elite' ? ELITE_DIRECTORIES
    : config.vocareum.architecture === 'container' ? CONTAINER_DIRECTORIES
    : DEFAULT_PART_DIRECTORIES;
  return part.directories ?? archDirs;
}

/** An exclude pattern whose first segment names a synced directory. */
export interface ExcludePatternWarning {
  /** The user's original pattern string. */
  pattern: string;
  directory: DirectoryType;
  /** The pattern after the directory segment; `''` when nothing or only `**` remains. */
  remainder: string;
}

/**
 * Patterns match inside each synced directory, so `data/venv/**` (a path
 * written from the part root) silently matches nothing useful. Detect the
 * mistake by checking the first normalised segment against every directory
 * any part syncs.
 */
export function excludePatternDirectoryWarnings(config: Config): ExcludePatternWarning[] {
  const synced = new Set<string>();
  for (const assignment of config.assignments) {
    for (const part of assignment.parts) {
      for (const dir of directoriesForPart(config, part)) {
        synced.add(dir);
      }
    }
  }
  const warnings: ExcludePatternWarning[] = [];
  for (const pattern of userExcludePatterns(config)) {
    const segments = pattern.replace(/\\/g, '/').split('/').filter((s) => s.length > 0);
    const [first, ...rest] = segments;
    if (first === undefined || !synced.has(first)) {
      continue;
    }
    const remainder = rest.every((s) => s === '**') ? '' : rest.join('/');
    warnings.push({ pattern, directory: first as DirectoryType, remainder });
  }
  return warnings;
}

/** One `exclude_pattern_names_directory` warning, ready to emit. */
export interface ExcludePatternDiagnostic {
  message: string;
  code: 'exclude_pattern_names_directory';
  data: { pattern: string; directory: string; suggestion: string | null };
}

/** The warnings for a config as emit-ready messages with their diagnostic data. */
export function excludePatternDiagnostics(config: Config): ExcludePatternDiagnostic[] {
  return excludePatternDirectoryWarnings(config).map((w) => ({
    message: excludePatternWarningMessage(w),
    code: 'exclude_pattern_names_directory',
    data: { pattern: w.pattern, directory: w.directory, suggestion: w.remainder || null },
  }));
}

/** The warning text for one {@link ExcludePatternWarning}. */
export function excludePatternWarningMessage(w: ExcludePatternWarning): string {
  const { pattern, directory, remainder } = w;
  if (remainder === '') {
    return `exclude_patterns entry "${pattern}" names the synced directory "${directory}". Patterns match inside each synced directory and cannot exclude a synced directory itself.`;
  }
  return `exclude_patterns entry "${pattern}" starts with the synced directory "${directory}/". Patterns match inside each synced directory, so this only matches a nested "${directory}/${remainder}". To exclude ${directory}/${remainder}, write "${remainder}".`;
}

/**
 * Stored in `content_state` (in place of a hash) for a directory that a pull
 * could not download completely. Push uploads a changed directory with
 * `reset: 1`, which clears it on Vocareum first, so uploading such a directory
 * would DELETE every remote file the pull missed. Push refuses these
 * directories (even under --force-all) until a later complete pull records a
 * real hash. It can never collide with a hash (those are hex digests).
 */
export const INCOMPLETE_PULL_MARKER = 'incomplete-pull';

/**
 * Stored in `content_state` (in place of a hash) for a directory whose last
 * push failed: an upload, a deletion, or the --sync-deletes pass. Keeping the
 * previous hash instead was not enough: after `push --force-all --sync-deletes`
 * whose delete pass failed, that hash already equalled the local directory, so
 * the next push saw no change and never retried. This marker never equals a
 * hash, so the next push re-plans the directory (a full replay is safe: the
 * upload resets the directory first). Unlike INCOMPLETE_PULL_MARKER it does
 * not block push; `status` shows the directory as needs_publish.
 */
export const PUSH_INCOMPLETE_MARKER = 'push-incomplete';

/**
 * Result of change detection: the list of changed directories plus the
 * per-directory hash computed during the scan. planPush reads these hashes
 * directly instead of recomputing them (see reconciler.ts — Stage 1a Fix 3).
 */
export interface ChangedDirectoriesResult {
  changedDirs: DirectoryType[];
  /** Hash computed for every directory in the input set (changed or not),
   *  except blocked ones. */
  hashes: Record<string, string>;
  /** Directories push must not upload: first those whose last pull was
   *  incomplete (INCOMPLETE_PULL_MARKER, reason `incomplete-pull`), then the
   *  caller's refusals, then those whose walk refused a link (reason
   *  `symlink`). Never in `changedDirs`, never in `hashes`. */
  blockedDirs: BlockedDirectory[];
  /** The links each hashed directory follows (spec R5), changed or not; only
   *  directories with at least one. */
  followed: Partial<Record<DirectoryType, FollowedLink[]>>;
}

/** A directory's hash with the links its walk followed. */
export interface WalkedHash {
  hash: string;
  followed: FollowedLink[];
}

/** The `symlink` block for a walk's refusal: `detail` is `"<case>: <path>"`. */
export function symlinkBlock(dir: DirectoryType, refusal: SymlinkRefusal): BlockedDirectory {
  return { dir, reason: 'symlink', detail: `${refusal.case}: ${refusal.path}` };
}

/**
 * Detect which directories changed since the last publish.
 *
 * The state key is `path.join(assignmentPath, partPath, dir)` — the exact key
 * the publisher records in content_state. The newest history entry is used
 * even when failed: its content_state is what a retrying push compares to.
 *
 * Every uploadable directory is walked, under forceAll too, so a refused link
 * is reported even when the directory's hash did not move (spec R4): a refused
 * link adds nothing to the hash, which would otherwise hide it.
 *
 * Returns both the changed directory list and the per-directory hashes computed
 * during the scan so callers can carry the hashes forward without recomputing.
 *
 * @param baseDir - Directory assignment paths are relative to (defaults to cwd)
 * @param knownHashes - Walks the layout gate already took, reused as they are
 * @param configPath - Absolute config path, so a link to it is refused
 *   (`config-file`); defaults to `<baseDir>/vocareum.yaml`
 */
export async function detectChangedDirectories(
  assignmentPath: string,
  partPath: string,
  directories: DirectoryType[],
  lastPublishHistory?: PublishHistory,
  forceAll: boolean = false,
  excludePatterns: string[] = [],
  baseDir: string = '.',
  refused: ReadonlyMap<DirectoryType, BlockedDirectory> = new Map(),
  knownHashes: ReadonlyMap<DirectoryType, WalkedHash> = new Map(),
  configPath?: string,
): Promise<ChangedDirectoriesResult> {
  // Lexical confinement of the part path comes first — including under
  // forceAll, whose returned list the publisher will read and upload. Each
  // synced directory is then judged by its walk (spec R1): one that resolves
  // out of the workspace (itself a link, or under a linked part or assignment
  // path) refuses only itself.
  assertLexicallyInWorkspace(baseDir, path.join(assignmentPath, partPath));

  const hashes: Record<string, string> = {};
  const followed: Partial<Record<DirectoryType, FollowedLink[]>> = {};
  // Checked before forceAll: --force-all re-uploads everything, which is
  // exactly the reset:1 upload that would delete the files the pull missed.
  // Refusals (push's layout check) leave before forceAll too, for the same
  // reason. An incomplete pull keeps its own block over a refusal.
  const incomplete = directories.filter(
    dir => lastPublishHistory?.content_state?.[path.join(assignmentPath, partPath, dir)] === INCOMPLETE_PULL_MARKER
  );
  const blockedDirs: BlockedDirectory[] = [
    ...incomplete.map((dir): BlockedDirectory => ({ dir, reason: 'incomplete-pull' })),
    ...directories.filter((dir) => !incomplete.includes(dir) && refused.has(dir))
      .map((dir) => refused.get(dir) as BlockedDirectory),
  ];
  const candidates = directories.filter(dir => !blockedDirs.some((b) => b.dir === dir));
  const workspaceRoot = path.resolve(baseDir);
  const follow: FollowOptions = {
    workspaceRoot,
    assignmentPath,
    ...(configPath !== undefined ? { configPath } : {}),
  };

  // A walk the layout gate already took is reused, never retaken: the gate
  // decided whether to verify from those bytes, so a file saved in between
  // must not turn a skipped verification into an upload.
  const uploadable: DirectoryType[] = [];
  for (const dir of candidates) {
    let walked = knownHashes.get(dir);
    if (walked === undefined) {
      // Same exclude patterns as the publisher, so the hashes compare.
      const key = path.join(assignmentPath, partPath, dir);
      const result = await hashUploadTree(path.resolve(workspaceRoot, key), excludePatterns, follow);
      if (result.refusal !== undefined) {
        blockedDirs.push(symlinkBlock(dir, result.refusal));
        continue;
      }
      walked = { hash: result.hash, followed: result.followed };
    }
    hashes[dir] = walked.hash;
    if (walked.followed.length > 0) { followed[dir] = walked.followed; }
    uploadable.push(dir);
  }

  // Under forceAll every directory is considered changed. With no history
  // all are too (none can be blocked by history, as both kinds of block are
  // read from it).
  if (forceAll || !lastPublishHistory?.content_state) {
    return { changedDirs: uploadable, hashes, blockedDirs, followed };
  }

  const state = lastPublishHistory.content_state;
  const changedDirs = uploadable.filter(
    (dir) => hashes[dir] !== state[path.join(assignmentPath, partPath, dir)],
  );
  return { changedDirs, hashes, blockedDirs, followed };
}

/**
 * Scan all configured assignments for local content changes.
 *
 * Pure local computation — no network. Status semantics:
 * - `unknown`: no publish history exists, so there is nothing to compare to
 * - `pending_create`: assignment has no assignment_id (push would create it)
 * - `needs_publish` / `synced`: hash comparison against the latest history entry
 */
export async function scanLocalContent(
  config: Config,
  baseDir: string = '.',
  configPath?: string,
): Promise<LocalScanResult> {
  const lastHistory = latestHistoryEntry(config);
  const excludePatterns = publishExcludePatterns(config);

  const assignments: AssignmentScan[] = [];
  const diagnostics: ScanDiagnostic[] = [];
  // One `symlink_followed` per (assignment, part, directory, path), as push (spec R5).
  const seen = new Set<string>();

  for (const assignment of config.assignments) {
    assignments.push(
      await scanAssignment(config, assignment, lastHistory, excludePatterns, baseDir, configPath, diagnostics, seen)
    );
  }

  const summary = { synced: 0, needs_publish: 0, unknown: 0, pending_create: 0, unlinked: 0, error: 0 };
  for (const a of assignments) {
    summary[a.status] += 1;
  }

  return { assignments, summary, diagnostics };
}

/**
 * Workspace confinement for config-supplied paths.
 *
 * Assignment/part paths come from vocareum.yaml, which is attacker-controlled
 * in a cloned repository — and the VS Code extension runs this scan
 * automatically. Both checks are required:
 * - lexical: the resolved path must stay under baseDir (catches `../`, absolute)
 * - realpath: the deepest existing ancestor must also resolve under baseDir
 *   (catches symlinks pointing out of the workspace)
 */
export async function isConfinedToWorkspace(baseDir: string, relPath: string): Promise<boolean> {
  return isPathConfinedToBase(baseDir, path.resolve(baseDir, relPath));
}

/**
 * Throwing variant for the push pipeline (reconciler hashing, uploader reads):
 * config-supplied paths must never read or upload content from outside the
 * working tree.
 */
export async function assertConfinedToWorkspace(baseDir: string, relPath: string): Promise<void> {
  if (!await isConfinedToWorkspace(baseDir, relPath)) {
    throw new Error(
      `Refusing to access "${relPath}": path escapes the workspace (check vocareum.yaml assignment/part paths and symlinks)`
    );
  }
}

/**
 * Lexical-only variant for push planning's part path: `../` or an absolute
 * path in vocareum.yaml is a config error for the whole assignment. A part
 * path that is lexically inside but resolves outside through a symlink is not
 * checked here: each synced directory under it is judged by its walk and
 * refused per directory (`symlink`, `outside`; spec R1).
 */
export function assertLexicallyInWorkspace(baseDir: string, relPath: string): void {
  if (!isLexicallyInside(baseDir, path.resolve(baseDir, relPath))) {
    throw new Error(
      `Refusing to access "${relPath}": path escapes the workspace (check vocareum.yaml assignment/part paths)`
    );
  }
}

function errorPart(part: Part, directories: DirectoryType[]): PartScan {
  return {
    path: part.path,
    part_id: part.part_id,
    status: 'error',
    directories: directories.map((directory) => ({ directory, status: 'error' as const })),
  };
}

async function scanAssignment(
  config: Config,
  assignment: Assignment,
  lastHistory: PublishHistory | undefined,
  excludePatterns: string[],
  baseDir: string,
  configPath: string | undefined,
  diagnostics: ScanDiagnostic[],
  seen: Set<string>,
): Promise<AssignmentScan> {
  const parts: PartScan[] = [];
  const hasHistory = lastHistory?.content_state !== undefined;

  // Confinement is checked even when there is no history (and even with zero
  // parts): the extension walks assignment paths for display, so escaping
  // paths must surface as errors regardless of scan depth.
  // Lexical only, as in push planning: a path that resolves out through a link
  // is judged per directory by the walk (spec R1), not as a whole.
  // With no parts there is no directory to judge, so the realpath check stays
  // for the assignment path alone.
  const assignmentConfined = assignment.parts.length === 0
    ? await isConfinedToWorkspace(baseDir, assignment.path)
    : isLexicallyInside(baseDir, path.resolve(baseDir, assignment.path));
  if (!assignmentConfined) {
    return {
      path: assignment.path,
      name: assignment.name,
      assignment_id: assignment.assignment_id,
      status: 'error',
      parts: assignment.parts.map((part) => errorPart(part, directoriesForPart(config, part))),
    };
  }

  for (const part of assignment.parts) {
    const directories = directoriesForPart(config, part);

    if (!isLexicallyInside(baseDir, path.resolve(baseDir, path.join(assignment.path, part.path)))) {
      parts.push(errorPart(part, directories));
      continue;
    }

    const directoryScans: DirectoryScan[] = [];
    for (const directory of directories) {
      directoryScans.push(
        await scanDirectory(
          assignment, part, directory, hasHistory ? lastHistory : undefined, excludePatterns, baseDir,
          configPath, diagnostics, seen,
        )
      );
    }

    const partStatus: PartLevelStatus = directoryScans.some((d) => d.status === 'error') ? 'error'
      : !hasHistory ? 'unknown'
      : directoryScans.some((d) => d.status === 'needs_publish') ? 'needs_publish'
      : 'synced';

    parts.push({
      path: part.path,
      part_id: part.part_id,
      status: partStatus,
      directories: directoryScans,
    });
  }

  const missingId = assignment.assignment_id === null || assignment.assignment_id === '';
  let status: LocalSyncStatus;
  if (parts.some((p) => p.status === 'error')) {
    // Errors are never masked: an unreadable/escaping path matters regardless
    // of whether push would create, link, or update this assignment.
    status = 'error';
  } else if (missingId) {
    // Mirrors the reconciler: push creates only when create_from_template is
    // true; otherwise it tries name-lookup, then skips/aborts (on_missing_id).
    status = assignment.create_from_template === true ? 'pending_create' : 'unlinked';
  } else if (!hasHistory) {
    status = 'unknown';
  } else {
    status = parts.some((p) => p.status === 'needs_publish') ? 'needs_publish' : 'synced';
  }

  return {
    path: assignment.path,
    name: assignment.name,
    assignment_id: assignment.assignment_id,
    status,
    parts,
  };
}

/**
 * Classify one directory, isolating read failures: an unreadable directory is
 * reported as `error` for that subtree only (a missing one is legitimately
 * empty — that matches what push would see). Note `calculateDirectoryHash`
 * cannot distinguish unreadable from missing (its existence probe swallows
 * EACCES), hence the explicit stat here.
 */
async function scanDirectory(
  assignment: Assignment,
  part: Part,
  directory: DirectoryType,
  lastHistory: PublishHistory | undefined,
  excludePatterns: string[],
  baseDir: string,
  configPath: string | undefined,
  diagnostics: ScanDiagnostic[],
  seen: Set<string>,
): Promise<DirectoryScan> {
  const relPath = path.join(assignment.path, part.path, directory);
  const absPath = path.resolve(baseDir, relPath);

  try {
    await fs.stat(absPath);
  } catch (error: unknown) {
    // A dangling or looping link is the walk's to judge (a `symlink` refusal).
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ELOOP') {
      return { directory, status: 'error' };
    }
    // ENOENT: fall through — hashes as 'empty', same as the push pipeline.
  }

  try {
    // The walk judges the directory itself (spec R1): one that resolves out of
    // the workspace, itself or under a linked part path, is refused alone.
    const { changedDirs, blockedDirs, followed } = await detectChangedDirectories(
      assignment.path, part.path, [directory], lastHistory, false, excludePatterns, baseDir,
      undefined, undefined, configPath,
    );
    for (const link of followed[directory] ?? []) {
      const key = followedLinkDedupKey(assignment.path, part.path, directory, link.path);
      if (seen.has(key)) { continue; }
      seen.add(key);
      diagnostics.push({
        code: 'symlink_followed',
        level: 'warn',
        message: followedLinkStatusMessage(followedLinkKey(relPath, link.path), link.target),
        data: symlinkFollowedData(assignment.name, part.path, directory, link),
      });
    }
    // A directory an incomplete pull left behind, or a refused link, is
    // neither synced nor publishable — push refuses it. 'error' is never
    // masked by roll-up.
    for (const block of blockedDirs) {
      if (block.reason !== 'symlink') { continue; }
      diagnostics.push({
        code: 'directory_blocked',
        level: 'error',
        message: symlinkBlockedMessage(relPath, block.detail),
        data: symlinkBlockedData(part.part_id, block.dir, block.detail),
      });
    }
    if (blockedDirs.length > 0) {
      return { directory, status: 'error' };
    }
    if (lastHistory?.content_state === undefined) {
      return { directory, status: 'unknown' };
    }
    return { directory, status: changedDirs.length > 0 ? 'needs_publish' : 'synced' };
  } catch {
    return { directory, status: 'error' };
  }
}
