/**
 * Uploader Module
 *
 * Handle file system operations and content uploads.
 */

import * as path from 'path';
import type { DirectoryType } from '../types/config';
import type { UploadOptions } from '../types/state';
import type { UploadResult } from '../types/api';
import { VocareumClient } from '../api/client';
import { uploadContent, deleteFile, listFiles, probeRemoteDirectory } from '../api/content';
import { readDirectory as readLocalDirectory, hashFileMap } from '../utils/files';
import { readUploadTree, SymlinkRefusedError } from '../utils/upload-tree';
import { screenExcludedDeletes } from './excluded-deletes';
import { assertConfinedToWorkspace } from './local-scan';
import { LoggerEventSink } from '../utils/logger-event-sink';
import type { EventSink } from './services/event-sink';

/**
 * The map an upload sends: the caller's, when push already walked the
 * directory and compared it with the plan, else a follow-aware walk
 * (`readUploadTree`), never the no-follow `readDirectory`. A refused link
 * throws rather than uploading a directory without it.
 *
 * @param localPath - Local directory path (absolute, or relative to the workspace root)
 * @param options - Upload options (`files`, `follow`, `excludePatterns`, `workspaceRoot`)
 * @param events - Event sink for debug output
 * @returns The upload map, keys `/`-separated
 * @throws SymlinkRefusedError when the walk refuses a link
 */
async function resolveUploadMap(
  localPath: string,
  options: UploadOptions,
  events: EventSink,
): Promise<Record<string, Buffer>> {
  // localPath originates in vocareum.yaml: never read/upload outside the
  // workspace (covers --force-all, which bypasses the change detector's check).
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  await assertConfinedToWorkspace(workspaceRoot, localPath);
  if (options.files !== undefined) { return options.files; }

  events.emit({ level: 'debug', message: `Reading local directory: ${localPath}` });
  const walked = await readUploadTree(
    path.resolve(workspaceRoot, localPath),
    options.excludePatterns ?? [],
    options.follow ?? { workspaceRoot: path.resolve(workspaceRoot) },
  );
  if (walked.refusal !== undefined) { throw new SymlinkRefusedError(walked.refusal); }
  return walked.files;
}

/**
 * Upload directory contents to Vocareum
 *
 * @param client - Vocareum API client
 * @param courseId - Course ID (string)
 * @param assignmentId - Assignment ID (string)
 * @param partId - Part ID (string)
 * @param localPath - Local directory path
 * @param directoryType - Type of directory (startercode, scripts, docs, data)
 * @param options - Upload options
 * @returns Upload result
 */
export async function uploadDirectory(
  client: VocareumClient,
  courseId: string,
  assignmentId: string,
  partId: string,
  localPath: string,
  directoryType: DirectoryType,
  options: UploadOptions,
  events: EventSink = new LoggerEventSink(),
): Promise<UploadResult> {
  const files = await resolveUploadMap(localPath, options, events);
  const fileKeys = Object.keys(files);

  if (fileKeys.length === 0) {
    // An empty or missing directory is never sent: a reset:1 upload of
    // nothing would clear Vocareum's copy. Nothing is sent, so this is not an
    // upload: push records no `push` source for it.
    events.emit({ level: 'debug', message: `Directory ${localPath} is empty, skipping upload` });
    return {
      succeeded: [],
      failed: [],
      directoryHash: hashFileMap(files),
      uploaded: false,
    };
  }

  events.emit({ level: 'info', message: `Uploading ${fileKeys.length} files to ${directoryType}...` });

  const result = await uploadContent(
    client,
    courseId,
    assignmentId,
    partId,
    directoryType,
    files,
    { layoutSource: options.layoutSource },
  );

  // The hash of the map sent, computed as calculateDirectoryHash computes it.
  // Re-reading the disk would record an edit made during the upload as sent.
  result.directoryHash = hashFileMap(files);
  result.uploaded = true;

  if (result.failed.length > 0) {
    events.emit({ level: 'error', message: `Failed to upload ${result.failed.length} files` });
  } else {
    events.emit({ level: 'success', message: `Uploaded ${result.succeeded.length} files` });
  }

  return result;
}

/**
 * Sync directory with Vocareum (including deletions if enabled)
 *
 * @param client - Vocareum API client
 * @param courseId - Course ID
 * @param assignmentId - Assignment ID
 * @param partId - Part ID
 * @param localPath - Local directory path
 * @param directoryType - Type of directory
 * @param options - Upload options
 * @returns Upload result with deletions
 */
export async function syncDirectory(
  client: VocareumClient,
  courseId: string,
  assignmentId: string,
  partId: string,
  localPath: string,
  directoryType: DirectoryType,
  options: UploadOptions,
  events: EventSink = new LoggerEventSink(),
): Promise<UploadResult> {
  // 1. Upload current content. The map is resolved once, so the deletion set
  // below is computed against exactly what was uploaded.
  const files = await resolveUploadMap(localPath, options, events);
  const uploadResult = await uploadDirectory(
    client,
    courseId,
    assignmentId,
    partId,
    localPath,
    directoryType,
    { ...options, files },
    events,
  );

  // 2. Handle deletions if enabled
  if (options.syncDeletes === true) {
    try {
      events.emit({ level: 'info', message: 'Syncing deletions...' });

      const probeFailures: Array<{ path: string; reason: string }> = [];
      const filesToDelete = options.plannedDeletePaths !== undefined
        ? options.plannedDeletePaths.map((path) => ({ path }))
        : await (async (): Promise<Array<{ path: string }>> => {
            // Creation-time reconciliation: no remote part existed when the
            // intent was built, so resolve the deletion set now.
            const remoteFiles = await listFiles(
              client,
              courseId,
              assignmentId,
              partId,
              directoryType,
              options.architecture,
              options.layoutSource,
            );
            const localFileSet = new Set(Object.keys(files));
            // An excluded path is invisible to the push, so its absence locally
            // is not a deletion. An entry that may hold excluded content is
            // probed: directories are kept, files are deleted.
            const screened = await screenExcludedDeletes(
              remoteFiles.filter((remoteFile) => !localFileSet.has(remoteFile.path)).map((f) => f.path),
              options.userExcludePatterns ?? [],
              (entry) => probeRemoteDirectory(
                client, courseId, assignmentId, partId, directoryType, entry, options.architecture,
                options.layoutSource),
            );
            for (const kept of screened.keptDirectories) {
              events.emit({
                level: 'info',
                message: `Not deleting remote ${directoryType}/${kept}/: it may hold content matched by exclude_patterns`,
              });
            }
            probeFailures.push(...screened.probeFailed);
            return screened.deletable.map((path) => ({ path }));
          })();

      // A probe that failed leaves the entry in place; report it as a failed
      // deletion so the directory hash does not advance and the next push retries.
      for (const failure of probeFailures) {
        events.emit({ level: 'warn', code: 'delete_sync_failed', data: { part_id: partId, path: failure.path },
          message: `Not deleting ${failure.path}: could not tell whether it holds excluded content (${failure.reason})` });
        uploadResult.failed.push({
          path: failure.path,
          error: `Deletion of ${failure.path} was skipped: could not tell whether it holds excluded content (${failure.reason}); the next push retries it`,
        });
      }

      if (filesToDelete.length > 0) {
        events.emit({ level: 'info', message: `Deleting ${filesToDelete.length} files...` });

        uploadResult.deleted = [];
        let failedDeletions = 0;

        for (const file of filesToDelete) {
          try {
            const removed = await deleteFile(
              client, courseId, assignmentId, partId, directoryType, file.path, options.architecture);
            if (removed) {
              uploadResult.deleted.push(file.path);
              events.emit({ level: 'debug', message: `Deleted: ${file.path}` });
            } else {
              // deleteFile already emitted delete_sync_failed with the reason.
              // Keeping it out of `deleted` stops the false report -- but that
              // alone was not enough: push advances content_state only when
              // `failed` is empty, so a failed delete still let the directory
              // hash advance. The next push then saw local == stored, did not
              // re-plan the directory, and the file that was never removed
              // became permanently invisible. Recording it here is what keeps
              // the directory in scope for a retry.
              //
              // Tension with AGENTS.md #6 (deletion is experimental, handle it
              // gracefully): the run still does not crash, and every other
              // part continues. It reports partial rather than success, which
              // is the honest answer when --sync-deletes -- an opt-in request
              // for exact mirroring -- did not mirror.
              failedDeletions += 1;
              uploadResult.failed.push({
                path: file.path,
                // Not "still present": a refusal from an overloaded server says
                // nothing about the file. What is known is that it was not
                // confirmed deleted.
                error: `Deletion of ${file.path} was not confirmed; it may still be present remotely`,
              });
            }
          } catch (error) {
            // deleteFile reports refusals by returning false; a throw is
            // unexpected, but it is still a deletion that did not happen.
            failedDeletions += 1;
            const reason = error instanceof Error ? error.message : 'Unknown';
            events.emit({ level: 'warn', code: 'delete_sync_failed', data: { part_id: partId, path: file.path },
              message: `Failed to delete ${file.path}: ${reason}` });
            uploadResult.failed.push({ path: file.path, error: `Deletion of ${file.path} failed: ${reason}` });
          }
        }

        if (failedDeletions > 0) {
          events.emit({
            level: 'warn',
            message:
              `Deleted ${uploadResult.deleted.length} of ${filesToDelete.length} files; ` +
              `${failedDeletions} were not confirmed deleted and may still be present remotely`,
          });
        } else {
          events.emit({ level: 'success', message: `Deleted ${uploadResult.deleted.length} files` });
        }
      }
    } catch (error) {
      // No path here: this is the whole-sync failure, not a single file. `data` is
      // a closed set per code, but an optional field may legitimately be absent.
      const reason = error instanceof Error ? error.message : 'Unknown';
      events.emit({ level: 'warn', code: 'delete_sync_failed', data: { part_id: partId },
        message: `Sync deletions failed: ${reason}` });
      // Every CLI --sync-deletes push lists the remote directory here to find
      // what to delete. If that fails, `failed` must say so: push advances the
      // directory hash only when `failed` is empty, and an advanced hash means
      // the next push never re-plans the deletions that were not made.
      // Empty path: the failure is the directory's (history id `<part>/<dir>/`).
      uploadResult.failed.push({
        path: '',
        error: `${directoryType}: deletions were not synced (${reason}); the next push retries them`,
      });
    }
  }

  return uploadResult;
}

export { readLocalDirectory as readDirectory };
