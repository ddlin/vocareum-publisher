/**
 * Helpers for dot-named paths (`.env`, `sub/.git/...`), which Vocareum lists
 * and zips only on request (`includeHidden=true`).
 */

/**
 * True when any `/`-separated segment of the relative path starts with ".".
 *
 * @param relativePath - Path relative to a part directory
 */
export function hasDotSegment(relativePath: string): boolean {
  return relativePath.split('/').some((seg) => seg.startsWith('.'));
}

/**
 * Collapse a dot path to its first dot segment: a dot directory becomes its
 * name plus a trailing slash (`.git/objects/ab` -> `.git/`), a dot file stays
 * as is (`sub/.n`). One entry then stands for a whole dot tree in reports.
 * A path with no dot segment is returned unchanged.
 *
 * @param relativePath - Path relative to a part directory
 */
export function collapseDotPath(relativePath: string): string {
  const segs = relativePath.split('/');
  const i = segs.findIndex((seg) => seg.startsWith('.'));
  if (i < 0) { return relativePath; }
  const head = segs.slice(0, i + 1).join('/');
  return i === segs.length - 1 ? head : `${head}/`;
}
