/**
 * Hash provenance: how a stored `content_state` value was produced, and
 * whether it may be trusted to describe what Vocareum holds.
 *
 * Push uploads with `reset: 1`, so uploading a changed directory against a
 * hash that does not describe the remote deletes files the hash never saw.
 */

import { INCOMPLETE_PULL_MARKER, PUSH_INCOMPLETE_MARKER } from './local-scan';

/** Who produced a `content_state` value: a complete push, or a read through an architecture. */
export type ContentSource = 'push' | 'elite' | 'container';

/** How a part's workspace layout was established. */
export type LayoutSource = 'config' | 'part' | 'unproven';

export interface ProvenanceLayout {
  source: LayoutSource;
  architecture: 'elite' | 'container';
}

const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** True for a SHA-256 hex digest, as opposed to a marker or other sentinel. */
export function isContentHash(value: string | undefined): boolean {
  return value !== undefined && HASH_PATTERN.test(value);
}

/**
 * Look up a directory's source. Uses `Object.hasOwn` so a hand-edited key such
 * as `__proto__` or `constructor` cannot inherit a value.
 */
export function sourceOf(
  sources: Record<string, ContentSource> | undefined,
  key: string
): ContentSource | undefined {
  if (sources === undefined || !Object.hasOwn(sources, key)) { return undefined; }
  return sources[key];
}

/**
 * Whether a stored value may be trusted without verifying it against the remote.
 * A push-produced hash is trusted under any layout; a read-produced hash only
 * when the layout is known and the read used that layout's architecture.
 * `push-incomplete` is trusted only beside a `push` source.
 */
export function isTrusted(
  value: string | undefined,
  source: ContentSource | undefined,
  layout: ProvenanceLayout
): boolean {
  if (value === undefined || value === INCOMPLETE_PULL_MARKER) { return false; }
  if (value === PUSH_INCOMPLETE_MARKER) { return source === 'push'; }
  if (!isContentHash(value)) { return false; }
  if (source === 'push') { return true; }
  if (source === undefined) { return false; }
  return (layout.source === 'config' || layout.source === 'part') && source === layout.architecture;
}

/**
 * The source to record for a value a pull or import writes: the layout's
 * architecture only for a known layout, a clean disk read, and a stored value
 * equal to that read's hash. `undefined` means delete the source.
 */
export function pullSourceFor(args: {
  layout: ProvenanceLayout;
  cleanDiskRead: boolean;
  readHash: string | undefined;
  storedValue: string;
}): ContentSource | undefined {
  const { layout, cleanDiskRead, readHash, storedValue } = args;
  if (layout.source === 'unproven' || !cleanDiskRead) { return undefined; }
  if (readHash === undefined || storedValue !== readHash) { return undefined; }
  return layout.architecture;
}
