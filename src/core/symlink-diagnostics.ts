/**
 * Wording and data for the symlink diagnostics, shared by push (services) and
 * the local scan behind `status --json`, so both report one text per case.
 */
import * as path from 'path';
import type { SymlinkRefusalCase } from '../utils/upload-tree';

/** What each refused-link case means, and the one way out the spec gives for it (R3). */
const SYMLINK_REFUSALS: Record<SymlinkRefusalCase, { what: string; fix: string }> = {
  outside: {
    what: 'points outside the repository',
    fix: 'point the link inside the repository at a non-dot path, or replace it with a copy',
  },
  'dot-target': {
    what: 'points at a dot-named path, which push never uploads through a link',
    fix: 'point the link inside the repository at a non-dot path, or replace it with a copy',
  },
  'config-file': {
    what: 'points at the workspace config file',
    fix: 'point the link inside the repository at a non-dot path, or replace it with a copy',
  },
  'dot-key': {
    what: 'is a dot-named path brought in by a link, which push never uploads (it may hold secrets)',
    fix: 'exclude the path with an exclude pattern on the link path, or remove it from the linked folder',
  },
  broken: { what: 'is a broken link', fix: 'fix or remove the link' },
  loop: { what: 'is a link that loops back into its own tree', fix: 'fix or remove the link' },
  'not-a-file': { what: 'points at something that is neither a file nor a directory', fix: 'fix or remove the link' },
  'not-a-directory': { what: 'is a synced directory that links to a file', fix: 'fix or remove the link' },
  'too-large': {
    what: 'brings in too much through links',
    fix: 'the links reach more than 20,000 files or 2 GiB; exclude part of the linked tree',
  },
};

/**
 * The message for a `symlink` refusal. `detail` is `"<case>: <link path>"`
 * (local-scan's `symlinkBlock`); the case has no colon, so the first `: `
 * splits it even when the path holds one.
 */
export function symlinkBlockedMessage(dirKey: string, detail: string | undefined): string {
  const raw = detail ?? '';
  const at = raw.indexOf(': ');
  const refusalCase = (at >= 0 ? raw.slice(0, at) : raw) as SymlinkRefusalCase;
  const linkPath = at >= 0 ? raw.slice(at + 2) : '';
  const known = Object.hasOwn(SYMLINK_REFUSALS, refusalCase) ? SYMLINK_REFUSALS[refusalCase] : undefined;
  const what = known?.what ?? `was refused (${refusalCase || 'unknown'})`;
  const fix = known?.fix ?? 'fix or remove the link';
  // A synced directory that is itself a link is named by its key.
  const subject = linkPath === '.' ? 'the directory itself, a link,' : `\`${linkPath}\``;
  return `Not pushing ${dirKey}: ${subject} ${what}, so nothing in this directory is uploaded. ` +
    `To proceed: ${fix}.`;
}


/** The key a followed link is named by: a link that is the synced directory itself is the directory's key. */
export function followedLinkKey(dirKey: string, linkPath: string): string {
  return linkPath === '.' ? dirKey : path.join(dirKey, linkPath);
}

/** The `symlink_followed` message for one followed link. */
export function followedLinkMessage(linkKey: string, target: string): string {
  return `Following the symlink ${linkKey}: Vocareum will receive a copy of \`${target}\`, not a link.`;
}
