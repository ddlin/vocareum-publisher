import * as path from 'path';
import { promises as fs } from 'fs';
import { hasDotSegment } from './dot-paths';

/**
 * True when `targetAbs` is equal to or below `baseAbs` lexically. Inputs are
 * resolved first so `..` segments and absolute target paths are normalized.
 */
export function isLexicallyInside(basePath: string, targetPath: string): boolean {
  const baseAbs = path.resolve(basePath);
  const targetAbs = path.resolve(targetPath);
  return targetAbs === baseAbs || targetAbs.startsWith(baseAbs + path.sep);
}

/**
 * Realpath of the target, or of its deepest existing ancestor when the leaf
 * does not exist yet. This resolves intermediate symlinks before a new file is
 * created below them.
 */
export async function deepestExistingRealpath(targetAbs: string): Promise<string> {
  let current = targetAbs;
  for (;;) {
    try {
      return await fs.realpath(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return current;
      }
      current = parent;
    }
  }
}

/**
 * True when a target path is lexically inside the base and its deepest existing
 * filesystem ancestor realpaths inside the base. Use for user/API supplied
 * paths before reads, writes, uploads, or deletes.
 */
export async function isPathConfinedToBase(basePath: string, targetPath: string): Promise<boolean> {
  const baseAbs = path.resolve(basePath);
  const targetAbs = path.resolve(targetPath);

  if (!isLexicallyInside(baseAbs, targetAbs)) {
    return false;
  }

  let baseReal: string;
  try {
    baseReal = await fs.realpath(baseAbs);
  } catch {
    return false;
  }

  const targetReal = await deepestExistingRealpath(targetAbs);
  return targetReal === baseReal || targetReal.startsWith(baseReal + path.sep);
}

/** How many dangling links {@link resolvesToHiddenTarget} follows before giving up. */
const MAX_LINK_HOPS = 40;

/** The raw target of `p` when it is a symlink, else undefined. */
async function danglingLinkTarget(p: string): Promise<string | undefined> {
  try {
    if (!(await fs.lstat(p)).isSymbolicLink()) { return undefined; }
    return await fs.readlink(p);
  } catch {
    return undefined;
  }
}

/**
 * True when writing or unlinking `relativePath` under the part directory would
 * land in a dot path once links are followed (P2): the deepest existing
 * ancestor of its parent, resolved, has a dot segment relative to the resolved
 * part directory. `startercode -> .private` and `startercode/alias ->
 * ../.private` both make `startercode/alias/key` hidden. Only the part-relative
 * portion is judged, so a part under `.course/a1` is not hidden by its own
 * location. A dangling link on the way is followed by its link text, so a
 * link to a dot path that does not exist yet is hidden too. A target
 * resolving outside the part is left to the confinement checks
 * (`isPathConfinedToBase`); a missing base has nothing to follow.
 *
 * @param partBaseAbs - Absolute part directory
 * @param relativePath - `/`-separated path relative to the part directory
 */
export async function resolvesToHiddenTarget(partBaseAbs: string, relativePath: string): Promise<boolean> {
  let baseReal: string;
  try {
    baseReal = await fs.realpath(path.resolve(partBaseAbs));
  } catch {
    return false;
  }
  // The parent, resolved where it exists, plus the lexical tail that does not
  // exist yet (and so will be created as named).
  let existing = path.dirname(path.resolve(partBaseAbs, relativePath));
  const tail: string[] = [];
  let parentReal: string;
  // A dangling link (`alias -> ../.private/not-yet`) fails realpath like a
  // missing component, but a write would follow it: mkdir creates its target.
  // It is followed by hand (readlink, relative to its directory) instead of
  // being kept as its lexical name, which would fail open (FW6).
  let hops = 0;
  for (;;) {
    try {
      parentReal = await fs.realpath(existing);
      break;
    } catch {
      const target = await danglingLinkTarget(existing);
      if (target !== undefined) {
        // ELOOP's limit, so a cycle is judged like any other unresolved path.
        if (++hops > MAX_LINK_HOPS) { return false; }
        existing = path.resolve(path.dirname(existing), target);
        continue;
      }
      const up = path.dirname(existing);
      if (up === existing) { return false; }
      tail.unshift(path.basename(existing));
      existing = up;
    }
  }
  const rel = path.relative(baseReal, path.join(parentReal, ...tail));
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return false;
  }
  return hasDotSegment(rel.split(path.sep).join('/'));
}
