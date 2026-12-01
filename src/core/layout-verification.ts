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
  | { verified: true }
  | { verified: false; check: 'mismatch' | 'zip'; reason: string };

/** The two managed links verification ignores (they survive `reset: 1`). */
const IGNORED_MANAGED_LINKS: ReadonlySet<string> = new Set(['lib/publicdata', 'asnlib/publicdata']);

export interface VerifyDirectoryArgs {
  client: VocareumClient;
  courseId: string;
  assignmentId: string;
  partId: string;
  dir: DirectoryType;
  /** Never `unproven` (the caller does not verify then). */
  layout: PartLayout;
  /** A content hash (`isContentHash`), never a sentinel. */
  storedHash: string;
  /** One per part per push, shared by that part's verifications, which run one at a time. */
  zipState: ZipPartState;
  /** `publishExcludePatterns(config)`: `.gitkeep` is already in it. */
  pushExcludePatterns: string[];
  /** `VOCAREUM_ZIP_TIMEOUT_MS`, read by the caller. */
  timeoutMs: number;
  events: EventSink;
}

/**
 * Read `dir` of a part through the zip and check it against `storedHash`
 * (spec "Verification", rules 1–3). Never throws: a failed read is
 * `{ check: 'zip' }`.
 *
 * @returns verified, or which check failed and why
 */
export async function verifyDirectory(args: VerifyDirectoryArgs): Promise<VerifyOutcome> {
  const { dir } = args;
  args.events.emit({ level: 'info', message: `Checking Vocareum's copy of ${dir} before replacing it...` });

  const notUsed = new Map<DirectoryType, string>();
  const failures: DownloadFailure[] = [];
  const managedLinks: string[] = [];
  const absentDirectories: DirectoryType[] = [];
  const walkFetchedDirectories = new Set<DirectoryType>();
  let files: FileMap;
  try {
    // Zip forced on whatever VOCAREUM_PULL_ZIP says (a walk cannot verify),
    // and no excludePatterns: any non-empty list turns the zip off; rule 2
    // applies the push patterns to the result instead.
    files = await downloadContent(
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
      },
    );
  } catch (error) {
    // A listing error or overload out of the read: refuse this directory and
    // let planning go on; a signed URL in the message must not reach the user.
    return refused('zip', sanitizeLogString(error instanceof Error ? error.message : String(error)));
  }

  // Rule 1: a complete read through the zip, no bytes from `?filename=`.
  const zipReason = notUsed.get(dir);
  if (zipReason !== undefined) { return refused('zip', zipReason); }
  if (absentDirectories.includes(dir) && !absentCountsAsEmpty(args.layout, dir)) {
    return refused('mismatch', 'absent');
  }
  if (failures.length > 0) { return refused('zip', sanitizeLogString(failures[0].reason)); }
  if (walkFetchedDirectories.has(dir)) { return refused('zip', 'a file had to be downloaded one at a time'); }

  // Rule 2: `reset: 1` deletes anything no stored hash could have described.
  const unexpectedLink = managedLinks.find((key) => !IGNORED_MANAGED_LINKS.has(key));
  if (unexpectedLink !== undefined) { return refused('mismatch', `${unexpectedLink} is a link Vocareum manages`); }

  const prefix = `${dir}/`;
  const isExcluded = compileExcludedPathMatcher(args.pushExcludePatterns);
  const relative: FileMap = {};
  for (const [key, bytes] of Object.entries(files)) {
    // Only `dir` was read; a key outside it would be a defect, never content to hash.
    if (!key.startsWith(prefix)) { return refused('zip', `unexpected entry ${key}`); }
    const rel = key.slice(prefix.length);
    if (isExcluded(rel)) { return refused('mismatch', `${rel} matches the push exclude patterns`); }
    relative[rel] = bytes;
  }

  // Rule 3: the hash calculateDirectoryHash would compute for these files.
  if (hashFileMap(relative) !== args.storedHash) {
    return refused('mismatch', "Vocareum's copy differs from the stored hash");
  }
  return { verified: true };
}

function refused(check: 'mismatch' | 'zip', reason: string): VerifyOutcome {
  return { verified: false, check, reason };
}
