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
 * True when a target path is lexically inside the base and, with links
 * followed, lands inside the base. Use for user/API supplied paths before
 * reads, writes, uploads, or deletes. A dangling link on the way is followed by
 * its link text (as {@link resolvesToHiddenTarget} does), so a link to a
 * missing file outside the part is not confined: judging only the deepest
 * existing ancestor would have walked up past the link and passed it (#30).
 * A resolution that fails (an unreachable drive, a permission error on the
 * way) is not confined: the answer fails closed.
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

  let targetReal: string;
  try {
    targetReal = await followDanglingLinks(targetAbs);
  } catch {
    return false;
  }
  return targetReal === baseReal || targetReal.startsWith(baseReal + path.sep);
}

/** How many dangling links {@link resolvesToHiddenTarget} and {@link isPathConfinedToBase} follow before giving up. */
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
 * The realpath of the deepest existing ancestor of `startAbs` plus the
 * lexical tail below it, with no link following beyond what realpath does.
 * `startAbs` may hold raw `..` segments; realpath resolves those it reaches.
 */
async function walkUpRealpath(startAbs: string): Promise<string> {
  let existing = startAbs;
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(await fs.realpath(existing), ...tail);
    } catch {
      const up = path.dirname(existing);
      if (up === existing) { return startAbs; }
      tail.unshift(path.basename(existing));
      existing = up;
    }
  }
}

/**
 * The resolved form of `startAbs` as a write would create it: the realpath of
 * its deepest existing ancestor plus the lexical tail below it. Dangling links
 * on the way are followed by hand. A relative target is joined RAW onto the
 * link's real parent directory, as the OS does: `evil/../y` must follow `evil`
 * before climbing, so the `..` is left for realpath, never cleaned up as text.
 * After too many hops (a cycle) the point reached is judged by
 * {@link walkUpRealpath}. Throws on an unexpected filesystem error.
 */
async function followDanglingLinks(startAbs: string): Promise<string> {
  let existing = startAbs;
  const tail: string[] = [];
  let hops = 0;
  for (;;) {
    try {
      return path.join(await fs.realpath(existing), ...tail);
    } catch {
      const target = await danglingLinkTarget(existing);
      if (target !== undefined) {
        // ELOOP's limit: judge where the cycle was reached, not the start.
        if (++hops > MAX_LINK_HOPS) {
          return walkUpRealpath([existing, ...tail].join(path.sep));
        }
        existing = path.isAbsolute(target)
          ? target
          : (await fs.realpath(path.dirname(existing))) + path.sep + target;
        continue;
      }
      const up = path.dirname(existing);
      if (up === existing) { throw new Error('no existing ancestor'); }
      tail.unshift(path.basename(existing));
      existing = up;
    }
  }
}

/**
 * True when writing or unlinking `relativePath` under the part directory would
 * land in a dot path once links are followed (P2): the deepest existing
 * ancestor of its parent, resolved, has a dot segment relative to the resolved
 * part directory. `startercode -> .private` and `startercode/alias ->
 * ../.private` both make `startercode/alias/key` hidden. Only the part-relative
 * portion is judged, so a part under `.course/a1` is not hidden by its own
 * location. A dangling link on the way is followed by its link text, resolved
 * against the link's real directory, so a link to a dot path that does not
 * exist yet is hidden too. A cycle is judged where it was reached; on an
 * unexpected error the deepest existing ancestor plus the lexical tail is
 * judged instead: a failed resolution never by itself makes a path ordinary.
 * A target resolving outside the part is left to the confinement checks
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
  // A write creates the parent directories: judge where the parent lands.
  const parentAbs = path.dirname(path.resolve(partBaseAbs, relativePath));
  let resolved: string;
  try {
    resolved = await followDanglingLinks(parentAbs);
  } catch {
    // Pre-FW6 walk-up: the realpath of the deepest existing ancestor plus the
    // lexical tail, so an unexpected error never makes a path ordinary.
    resolved = await walkUpRealpath(parentAbs);
  }
  const rel = path.relative(baseReal, resolved);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return false;
  }
  return hasDotSegment(rel.split(path.sep).join('/'));
}
