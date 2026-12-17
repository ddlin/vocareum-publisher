/**
 * Follow-aware upload walker (#34).
 *
 * One walk defines the file set a synced directory contributes: push's upload
 * map, every stored hash, `status --json` and the hidden-files guard all use
 * it, so they cannot disagree (spec G3). Symlinks are followed only when their
 * fully resolved target is a non-dot, non-config file or directory inside the
 * workspace (spec R1–R3); anything else refuses the whole directory.
 */

import { promises as fs } from 'fs';
import type { Dirent, Stats } from 'fs';
import * as path from 'path';
import { combineFileHashes, compileExcludeMatchers, hashFileStream } from './files';
import { hasDotSegment } from './dot-paths';
import { deepestExistingRealpath } from './path-security';

/** Why a directory was refused because of a link (spec R3). */
export type SymlinkRefusalCase = 'broken' | 'loop' | 'outside' | 'dot-target' | 'config-file'
  | 'config-in-directory' | 'not-a-file' | 'dot-key' | 'not-a-directory' | 'too-large';

/** How links are judged for one walk. */
export interface FollowOptions {
  /** Absolute workspace root: the directory holding the config. */
  workspaceRoot: string;
  /** Absolute config path; default `path.join(workspaceRoot, 'vocareum.yaml')`. */
  configPath?: string;
  /** Workspace-relative assignment path; its own segments don't count as dot segments. */
  assignmentPath?: string;
  /** Budget for what links contribute to one synced directory. */
  limits?: { maxFiles: number; maxBytes: number };
}

/** A followed link: `path` relative to the synced directory (`.` for itself), `target` to the workspace. */
export interface FollowedLink { path: string; target: string }
/** The first refused link of a walk; `path` is relative to the synced directory. */
export interface SymlinkRefusal { case: SymlinkRefusalCase; path: string }
/** One upload key (`/`-separated) and the real path its bytes come from. */
export interface UploadTreeEntry { key: string; absPath: string }
/** A folder the walk could not read (only with `tolerateUnreadable`): `key` is `.` for the root. */
export interface UnreadableFolder { key: string; viaLink: boolean }
/** A walk's result. With a refusal, the entries are partial and must not be used. */
export interface UploadTreeListing {
  entries: UploadTreeEntry[];
  followed: FollowedLink[];
  refusal?: SymlinkRefusal;
  /** Folders skipped as unreadable; present only when the walk was asked to tolerate them. */
  unreadable?: UnreadableFolder[];
}

/** Spec R3: more than 20,000 files (or directories) or 2 GiB through links refuses the directory. */
export const DEFAULT_FOLLOW_LIMITS: { maxFiles: number; maxBytes: number } = { maxFiles: 20_000, maxBytes: 2 ** 31 };

/** Thrown by hashing callers that cannot carry a refusal in their return value. */
export class SymlinkRefusedError extends Error {
  constructor(public readonly refusal: SymlinkRefusal) {
    super(`symlink refused (${refusal.case}): ${refusal.path}`);
    this.name = 'SymlinkRefusedError';
  }
}

/**
 * Normalize a relative path to `/` separators. The dot-segment test runs on
 * this form so a Windows `sub\.env` cannot slip past it (spec S20).
 *
 * @param relativePath - Path with `/` or `\` separators
 * @returns The same path with `/` separators
 */
export function toPosixRelative(relativePath: string): string {
  return relativePath.replace(/\\/g, '/');
}

/** Separator-safe containment; also correct when `base` is a filesystem root. */
function isInside(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

interface Env {
  wsAbs: string;
  wsReal: string;
  configReal: string | undefined;
  assignmentSegments: string[];
  limits: { maxFiles: number; maxBytes: number };
}

async function makeEnv(opts: FollowOptions): Promise<Env> {
  const wsAbs = path.resolve(opts.workspaceRoot);
  const wsReal = await fs.realpath(wsAbs);
  const configAbs = path.resolve(opts.configPath ?? path.join(wsAbs, 'vocareum.yaml'));
  // A config that does not exist cannot be reached by a link either.
  const configReal = await fs.realpath(configAbs).catch(() => undefined);
  const assignmentSegments = opts.assignmentPath === undefined
    ? []
    : toPosixRelative(path.normalize(opts.assignmentPath)).split('/').filter((s) => s !== '' && s !== '.');
  return { wsAbs, wsReal, configReal, assignmentSegments, limits: opts.limits ?? DEFAULT_FOLLOW_LIMITS };
}

/** True when a workspace-relative target has a dot segment outside the assignment path. */
function isDotTarget(env: Env, targetPosix: string): boolean {
  const segments = targetPosix === '' ? [] : targetPosix.split('/');
  const a = env.assignmentSegments;
  const own = a.length > 0 && a.length <= segments.length && a.every((s, i) => segments[i] === s);
  return hasDotSegment((own ? segments.slice(a.length) : segments).join('/'));
}

type Judged =
  | { ok: true; targetAbs: string; target: string; stat: Stats }
  | { ok: false; case: SymlinkRefusalCase };

/** Resolve a link (or a path under a link) and apply R1's target rules. */
async function judgeTarget(linkAbs: string, env: Env): Promise<Judged> {
  let targetAbs: string;
  try {
    targetAbs = await fs.realpath(linkAbs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') { return { ok: false, case: 'loop' }; }
    if (code === 'ENOENT' || code === 'ENOTDIR') { return { ok: false, case: 'broken' }; }
    throw error;
  }
  if (!isInside(env.wsReal, targetAbs)) { return { ok: false, case: 'outside' }; }
  const target = toPosixRelative(path.relative(env.wsReal, targetAbs));
  if (isDotTarget(env, target)) { return { ok: false, case: 'dot-target' }; }
  if (env.configReal !== undefined && targetAbs === env.configReal) { return { ok: false, case: 'config-file' }; }
  const stat = await fs.stat(targetAbs);
  if (!stat.isFile() && !stat.isDirectory()) { return { ok: false, case: 'not-a-file' }; }
  return { ok: true, targetAbs, target, stat };
}

/**
 * Judge one link by R1: resolved inside the workspace, not dot-named, not the
 * config file, and a regular file or directory.
 *
 * @param linkAbs - Absolute path of the link
 * @param opts - Workspace and config the link is judged against
 * @returns The real target and its workspace-relative path, or the refusal case
 */
export async function resolveFollowableLink(
  linkAbs: string,
  opts: FollowOptions,
): Promise<{ ok: true; targetAbs: string; target: string } | { ok: false; case: SymlinkRefusalCase }> {
  const judged = await judgeTarget(linkAbs, await makeEnv(opts));
  if (!judged.ok) { return judged; }
  return { ok: true, targetAbs: judged.targetAbs, target: judged.target };
}

/**
 * List the upload keys of a synced directory, following links by R1–R3.
 *
 * A missing directory is an empty listing. The walk stops at the first
 * refusal; the entries gathered so far come back with it and must not be used.
 *
 * @param dirAbs - Absolute path of the synced directory
 * @param excludePatterns - Exclude patterns, matched against upload keys
 * @param opts - How links are judged
 * @returns Entries, followed links and any refusal
 */
export async function listUploadTree(
  dirAbs: string,
  excludePatterns: string[],
  opts: FollowOptions,
  /** Pull's read-only compare only: record an unreadable folder and go on,
   *  saying whether a link brought it in. Push never passes this. */
  walkOptions: { tolerateUnreadable?: boolean } = {},
): Promise<UploadTreeListing> {
  const env = await makeEnv(opts);
  const shouldExclude = compileExcludeMatchers(excludePatterns);
  const entries: UploadTreeEntry[] = [];
  const followed: FollowedLink[] = [];
  // The budget counts only what links contribute (spec R3), so a large plain
  // directory is never refused (Review Focus 2). Directories count too, so an
  // alias web of empty folders cannot hang the walk.
  let linkedFiles = 0;
  let linkedBytes = 0;
  let linkedDirs = 0;
  const overBudget = (): boolean =>
    linkedFiles > env.limits.maxFiles || linkedDirs > env.limits.maxFiles || linkedBytes > env.limits.maxBytes;

  // Real paths of the directories entered from the synced directory down to
  // here. A directory link onto one of them, or onto an ancestor of one,
  // would walk itself again (ruling 2).
  const chain = new Set<string>();
  const onChain = (targetReal: string): boolean => [...chain].some((entered) => isInside(targetReal, entered));

  /** `outermostLink` names the link a contribution came through; undefined outside links. */
  const unreadable: UnreadableFolder[] = [];
  async function walk(dirReal: string, prefix: string, outermostLink: string | undefined): Promise<void> {
    let dirents: Dirent[];
    try {
      dirents = await fs.readdir(dirReal, { withFileTypes: true });
    } catch (error) {
      if (walkOptions.tolerateUnreadable !== true) { throw error; }
      unreadable.push({ key: prefix === '' ? '.' : prefix, viaLink: outermostLink !== undefined });
      return;
    }
    for (const dirent of dirents) {
      const key = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      if (shouldExclude(key)) { continue; }
      const entryAbs = path.join(dirReal, dirent.name);

      if (dirent.isSymbolicLink() || (dirent.isDirectory() && await realPathDiffers(entryAbs))) {
        const judged = await judgeTarget(entryAbs, env);
        if (!judged.ok) { throw new SymlinkRefusedError({ case: judged.case, path: key }); }
        if (hasDotSegment(key)) { throw new SymlinkRefusedError({ case: 'dot-key', path: key }); }
        const via = outermostLink ?? key;
        if (judged.stat.isFile()) {
          linkedFiles++;
          linkedBytes += judged.stat.size;
          if (overBudget()) { throw new SymlinkRefusedError({ case: 'too-large', path: via }); }
          followed.push({ path: key, target: judged.target });
          entries.push({ key, absPath: judged.targetAbs });
        } else {
          if (onChain(judged.targetAbs)) { throw new SymlinkRefusedError({ case: 'loop', path: key }); }
          linkedDirs++;
          if (overBudget()) { throw new SymlinkRefusedError({ case: 'too-large', path: via }); }
          followed.push({ path: key, target: judged.target });
          chain.add(judged.targetAbs);
          await walk(judged.targetAbs, key, via);
          chain.delete(judged.targetAbs);
        }
      } else if (dirent.isDirectory()) {
        if (outermostLink !== undefined) {
          // Spec D5/D7: a dot-named entry a link brings in refuses the
          // directory, an empty dot folder included (an exclude pattern
          // matching it was applied above).
          if (hasDotSegment(key)) { throw new SymlinkRefusedError({ case: 'dot-key', path: key }); }
          linkedDirs++;
          if (overBudget()) { throw new SymlinkRefusedError({ case: 'too-large', path: outermostLink }); }
        }
        chain.add(entryAbs);
        await walk(entryAbs, key, outermostLink);
        chain.delete(entryAbs);
      } else if (dirent.isFile()) {
        // Ruling 3, extended by the final review (I2): the config file is
        // refused wherever the walk meets it, through a directory link or
        // under a synced directory that is itself a link. No push ever meant
        // to upload it, so R6 loses nothing.
        // A plain config file met with no link involved is named as such
        // (`config-in-directory`), so its message does not talk of a link.
        if (entryAbs === env.configReal) {
          throw new SymlinkRefusedError({ case: outermostLink === undefined ? 'config-in-directory' : 'config-file', path: key });
        }
        if (outermostLink !== undefined) {
          // Spec R2: a dot-named key a link brings in refuses the directory.
          if (hasDotSegment(key)) { throw new SymlinkRefusedError({ case: 'dot-key', path: key }); }
          linkedFiles++;
          linkedBytes += (await fs.stat(entryAbs)).size;
          if (overBudget()) { throw new SymlinkRefusedError({ case: 'too-large', path: outermostLink }); }
        }
        entries.push({ key, absPath: entryAbs });
      }
    }
  }

  try {
    const rootReal = await resolveRoot(dirAbs, env, followed);
    if (rootReal === undefined) { return withUnreadable({ entries, followed }); }
    chain.add(rootReal);
    // A synced directory that is itself a link, or sits under a linked part
    // or assignment path, brings its whole contents in through that link:
    // dot-named entries refuse it and the link budget applies (spec D7,
    // which replaces the Task 1 exemption). Without dot entries its hash is
    // unchanged on upgrade (R6).
    const rootIsLinked = followed.some((link) => link.path === '.');
    await walk(rootReal, '', rootIsLinked ? '.' : undefined);
  } catch (error) {
    if (error instanceof SymlinkRefusedError) { return withUnreadable({ entries, followed, refusal: error.refusal }); }
    throw error;
  }
  return withUnreadable({ entries, followed });

  function withUnreadable(listing: UploadTreeListing): UploadTreeListing {
    return walkOptions.tolerateUnreadable === true ? { ...listing, unreadable } : listing;
  }
}

/**
 * Whether a directory entry under a real path resolves somewhere else. A
 * Windows junction may not report as a symlink (spec R1), so a nested
 * directory is judged as a link when its real path differs from its place,
 * as `resolveRoot` judges the root. A path that cannot be resolved differs:
 * `judgeTarget` then names the case.
 */
async function realPathDiffers(entryAbs: string): Promise<boolean> {
  try {
    return (await fs.realpath(entryAbs)) !== entryAbs;
  } catch {
    return true;
  }
}

/**
 * Resolve the synced directory itself. It is judged like a link when it is
 * one, or when it sits under a linked assignment or part path (its real path
 * differs from its lexical place in the workspace): spec R1 and S15. Its
 * contents then count as brought in by a link (spec D7).
 *
 * @returns The real path to walk, or undefined when the directory is missing
 */
async function resolveRoot(dirAbs: string, env: Env, followed: FollowedLink[]): Promise<string | undefined> {
  try {
    return await resolveRootUnchecked(dirAbs, env, followed);
  } catch (error) {
    // A looping part or assignment path makes every lstat or realpath under
    // it fail with ELOOP: a refusal of this directory, not a crash of the
    // whole plan (spec S5).
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new SymlinkRefusedError({ case: 'loop', path: '.' });
    }
    throw error;
  }
}

async function resolveRootUnchecked(dirAbs: string, env: Env, followed: FollowedLink[]): Promise<string | undefined> {
  const rootAbs = path.resolve(dirAbs);
  let lstat: Stats;
  try {
    lstat = await fs.lstat(rootAbs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // Missing is empty, unless it would sit under a linked assignment or
      // part path that resolves out of the workspace: then it is refused like
      // its present siblings, so the whole part is judged alike (spec R1).
      if (!isInside(env.wsReal, await deepestExistingRealpath(rootAbs))) {
        throw new SymlinkRefusedError({ case: 'outside', path: '.' });
      }
      return undefined;
    }
    throw error;
  }
  // Where the directory would really be if no link were involved. The root
  // may be given under the workspace's lexical or real path.
  const lexicalRel = isInside(env.wsAbs, rootAbs) ? path.relative(env.wsAbs, rootAbs) : path.relative(env.wsReal, rootAbs);
  const expected = path.join(env.wsReal, lexicalRel);
  if (!lstat.isSymbolicLink()) {
    const real = await fs.realpath(rootAbs);
    if (real === expected) {
      if (!isInside(env.wsReal, real)) { throw new SymlinkRefusedError({ case: 'outside', path: '.' }); }
      return real;
    }
  }
  const judged = await judgeTarget(rootAbs, env);
  if (!judged.ok) { throw new SymlinkRefusedError({ case: judged.case, path: '.' }); }
  if (!judged.stat.isDirectory()) { throw new SymlinkRefusedError({ case: 'not-a-directory', path: '.' }); }
  followed.push({ path: '.', target: judged.target });
  return judged.targetAbs;
}

/**
 * Read the upload map of a synced directory. With a refusal, no file is read
 * and `files` is empty, so no refused bytes reach an upload map.
 *
 * @param dirAbs - Absolute path of the synced directory
 * @param excludePatterns - Exclude patterns, matched against upload keys
 * @param opts - How links are judged
 * @returns `/`-keyed bytes, followed links and any refusal
 */
export async function readUploadTree(
  dirAbs: string,
  excludePatterns: string[],
  opts: FollowOptions,
): Promise<{ files: Record<string, Buffer>; followed: FollowedLink[]; refusal?: SymlinkRefusal }> {
  const listing = await listUploadTree(dirAbs, excludePatterns, opts);
  if (listing.refusal !== undefined) { return { files: {}, followed: listing.followed, refusal: listing.refusal }; }
  // Null prototype: a file named `__proto__` is an own key like any other,
  // so the map hashes and uploads what the walk listed (G3).
  const files: Record<string, Buffer> = Object.create(null) as Record<string, Buffer>;
  for (const entry of listing.entries) {
    files[entry.key] = await fs.readFile(entry.absPath);
  }
  return { files, followed: listing.followed };
}

/**
 * Hash a synced directory as `hashFileMap(readUploadTree(...).files)` would,
 * streaming each file. With a refusal, nothing is hashed and `hash` is `''`.
 *
 * @param dirAbs - Absolute path of the synced directory
 * @param excludePatterns - Exclude patterns, matched against upload keys
 * @param opts - How links are judged
 * @returns The directory hash, followed links and any refusal
 */
export async function hashUploadTree(
  dirAbs: string,
  excludePatterns: string[],
  opts: FollowOptions,
): Promise<{ hash: string; followed: FollowedLink[]; refusal?: SymlinkRefusal }> {
  const listing = await listUploadTree(dirAbs, excludePatterns, opts);
  if (listing.refusal !== undefined) { return { hash: '', followed: listing.followed, refusal: listing.refusal }; }
  const pairs: Array<[string, string]> = [];
  for (const entry of listing.entries) {
    // Native separators, as hashFileMap and the pre-#34 disk hash use.
    pairs.push([entry.key.split('/').join(path.sep), await hashFileStream(entry.absPath)]);
  }
  return { hash: combineFileHashes(pairs), followed: listing.followed };
}
