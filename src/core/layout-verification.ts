/**
 * Push verification of an untrusted directory against Vocareum's copy (spec
 * "Verification"). The directory is read from the disk through the zip
 * download only, in memory, and compared with the stored hash. Any doubt is a
 * refusal: the zip's own checks are never relaxed (AGENTS.md constraint 21).
 */
import { downloadContent, type DownloadFailure } from '../api/content';
import { sanitizeLogString, type VocareumClient } from '../api/client';
import type { ZipPartState } from '../api/zip-directory';
import type { FileMap } from '../types/api';
import type { DirectoryType } from '../types/config';
import { compileExcludedPathMatcher, hashFileMap } from '../utils/files';
import { absentCountsAsEmpty, type PartLayout } from './part-layout';
import type { EventSink } from './services/event-sink';

/** Whether Vocareum's copy matched; `zip`: the read could not prove it, `mismatch`: it differs. */
export type VerifyOutcome =
  | { verified: true; /** Every path the read saw, relative to the directory (the upload guard reuses it). */ remotePaths: string[] }
  | { verified: false; check: 'mismatch' | 'zip'; reason: string };

/** The result of {@link readRemoteDirectory}: the files, or why the read proves nothing. */
export type RemoteRead =
  | { ok: true; files: FileMap /* keys relative to dir */ }
  | { ok: false; check: 'zip' | 'mismatch'; reason: string };

/** The two managed links verification ignores (they survive `reset: 1`). */
const IGNORED_MANAGED_LINKS: ReadonlySet<string> = new Set(['lib/publicdata', 'asnlib/publicdata']);

export interface RemoteReadArgs {
  client: VocareumClient;
  courseId: string;
  assignmentId: string;
  partId: string;
  dir: DirectoryType;
  /** Never `unproven` (the caller does not read then). */
  layout: PartLayout;
  /** One per part per push, shared by that part's reads, which run one at a time. */
  zipState: ZipPartState;
  /** `VOCAREUM_ZIP_TIMEOUT_MS`, read by the caller. */
  timeoutMs: number;
  events: EventSink;
}

export interface VerifyDirectoryArgs extends RemoteReadArgs {
  /** A content hash (`isContentHash`), never a sentinel. */
  storedHash: string;
  /** `publishExcludePatterns(config)`: `.gitkeep` is already in it. */
  pushExcludePatterns: string[];
}

/**
 * Read `dir` of a part from Vocareum's disk through the zip, dot-named paths
 * included (spec V1). Holds the zip-only rule, the absent rule, the
 * managed-link rule and the prefix check. Never throws: any failure is
 * `{ ok: false }`, so a caller can refuse the directory and plan on.
 *
 * @returns the files keyed relative to `dir`, or which check failed and why
 */
export async function readRemoteDirectory(args: RemoteReadArgs): Promise<RemoteRead> {
  try {
    return await readRemote(args);
  } catch (error) {
    // Anything out of the read (a listing error, overload) refuses this
    // directory; a signed URL in the message must not reach the user.
    return { ok: false, check: 'zip', reason: sanitizeLogString(error instanceof Error ? error.message : String(error)) };
  }
}

async function readRemote(args: RemoteReadArgs): Promise<RemoteRead> {
  const { dir } = args;
  const notUsed = new Map<DirectoryType, string>();
  const failures: DownloadFailure[] = [];
  const managedLinks: string[] = [];
  const absentDirectories: DirectoryType[] = [];
  const walkFetchedDirectories = new Set<DirectoryType>();
  // Zip forced on whatever VOCAREUM_PULL_ZIP says (a walk cannot verify),
  // and no excludePatterns: any non-empty list turns the zip off.
  const files = await downloadContent(
    args.client, args.courseId, args.assignmentId, args.partId, [dir],
    args.layout.architecture, args.layout.source,
    {
      zip: { enabled: true, timeoutMs: args.timeoutMs },
      zipState: args.zipState,
      zipOnly: { notUsed },
      failures,
      managedLinks,
      absentDirectories,
      walkFetchedDirectories,
      // Verification must see what `reset: 1` will delete, dot names included.
      hidden: true,
    },
  );

  // A complete read through the zip, no bytes from `?filename=`.
  const zipReason = notUsed.get(dir);
  if (zipReason !== undefined) { return { ok: false, check: 'zip', reason: zipReason }; }
  if (absentDirectories.includes(dir) && !absentCountsAsEmpty(args.layout, dir)) {
    return { ok: false, check: 'mismatch', reason: 'absent' };
  }
  if (failures.length > 0) { return { ok: false, check: 'zip', reason: sanitizeLogString(failures[0].reason) }; }
  if (walkFetchedDirectories.has(dir)) {
    return { ok: false, check: 'zip', reason: 'a file had to be downloaded one at a time' };
  }

  // `reset: 1` deletes anything no stored hash could have described.
  const unexpectedLink = managedLinks.find((key) => !IGNORED_MANAGED_LINKS.has(key));
  if (unexpectedLink !== undefined) {
    return { ok: false, check: 'mismatch', reason: `${unexpectedLink} is a link Vocareum manages` };
  }

  const prefix = `${dir}/`;
  // Null prototype, as on the upload path: a `__proto__` key stays a file.
  const relative: FileMap = Object.create(null) as FileMap;
  for (const [key, bytes] of Object.entries(files)) {
    // Only `dir` was read; a key outside it would be a defect, never content to hash.
    if (!key.startsWith(prefix)) { return { ok: false, check: 'zip', reason: `unexpected entry ${key}` }; }
    relative[key.slice(prefix.length)] = bytes;
  }
  return { ok: true, files: relative };
}

/**
 * Read `dir` of a part through the zip and check it against `storedHash`
 * (spec "Verification", rules 1–3). Never throws: a failed read is
 * `{ check: 'zip' }`.
 *
 * @returns verified (with the remote paths seen), or which check failed and why
 */
export async function verifyDirectory(args: VerifyDirectoryArgs): Promise<VerifyOutcome> {
  const { dir } = args;
  args.events.emit({ level: 'info', message: `Checking Vocareum's copy of ${dir} before replacing it...` });

  const read = await readRemoteDirectory(args);
  if (!read.ok) { return refused(read.check, read.reason); }

  // Rule 2: `reset: 1` deletes anything no stored hash could have described.
  const isExcluded = compileExcludedPathMatcher(args.pushExcludePatterns);
  for (const rel of Object.keys(read.files)) {
    if (isExcluded(rel)) { return refused('mismatch', `${rel} matches the push exclude patterns`); }
  }

  // Rule 3: the hash calculateDirectoryHash would compute for these files.
  if (hashFileMap(read.files) !== args.storedHash) {
    return refused('mismatch', "Vocareum's copy differs from the stored hash");
  }
  return { verified: true, remotePaths: Object.keys(read.files) };
}

function refused(check: 'mismatch' | 'zip', reason: string): VerifyOutcome {
  return { verified: false, check, reason };
}
