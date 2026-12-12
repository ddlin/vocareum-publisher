/**
 * File System Utilities
 *
 * File operations with proper error handling and security.
 */

import { promises as fs } from 'fs';
import { createReadStream, constants as fsConstants } from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type { FileMap } from '../types/api';
import { deepestExistingRealpath, isLexicallyInside, isPathConfinedToBase } from './path-security';
// Circular with upload-tree.ts; both sides only call each other at run time.
import { hashUploadTree, SymlinkRefusedError, type FollowOptions } from './upload-tree';

/**
 * Error for file operation failures
 */
export class FileError extends Error {
  constructor(
    message: string,
    public code: string,
    public filePath?: string
  ) {
    super(message);
    this.name = 'FileError';
  }
}

/**
 * Check if a path exists
 */
export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if a path is a directory
 */
export async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(targetPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Read all files from a directory recursively
 *
 * @param dirPath - Directory to read
 * @param excludePatterns - Glob patterns to exclude
 * @returns Map of relative paths to file contents
 */
export async function readDirectory(
  dirPath: string,
  excludePatterns: string[] = []
): Promise<FileMap> {
  const result: FileMap = {};
  const shouldExclude = compileExcludeMatchers(excludePatterns);

  async function readRecursive(currentPath: string, basePath: string): Promise<void> {
    const entries = await fs.readdir(currentPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);
      const relativePath = path.relative(basePath, fullPath);

      // Check if should exclude
      if (shouldExclude(relativePath)) {
        continue;
      }

      if (entry.isDirectory()) {
        await readRecursive(fullPath, basePath);
      } else if (entry.isFile()) {
        const content = await fs.readFile(fullPath);
        result[relativePath] = content;
      }
    }
  }

  if (await pathExists(dirPath)) {
    await readRecursive(dirPath, dirPath);
  }

  return result;
}

/**
 * Check if a path matches any exclude pattern
 */
function normalizeGlobPath(value: string): string {
  return value.replace(/\\/g, '/');
}

function splitGlob(value: string): string[] {
  return normalizeGlobPath(value).split('/').filter((part) => part.length > 0);
}

function matchSegment(pattern: string, value: string): boolean {
  const memo = new Map<string, boolean>();
  const match = (pi: number, vi: number): boolean => {
    const key = `${pi}:${vi}`;
    const cached = memo.get(key);
    if (cached !== undefined) { return cached; }
    let result: boolean;
    if (pi === pattern.length) {
      result = vi === value.length;
    } else if (pattern[pi] === '*') {
      result = match(pi + 1, vi) || (vi < value.length && match(pi, vi + 1));
    } else if (pattern[pi] === '?') {
      result = vi < value.length && match(pi + 1, vi + 1);
    } else {
      result = vi < value.length && pattern[pi] === value[vi] && match(pi + 1, vi + 1);
    }
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

function matchGlobSegments(pattern: string[], value: string[]): boolean {
  const memo = new Map<string, boolean>();
  const match = (pi: number, vi: number): boolean => {
    const key = `${pi}:${vi}`;
    const cached = memo.get(key);
    if (cached !== undefined) { return cached; }
    let result: boolean;
    if (pi === pattern.length) {
      result = vi === value.length;
    } else if (pattern[pi] === '**') {
      result = match(pi + 1, vi) || (vi < value.length && match(pi, vi + 1));
    } else {
      result = vi < value.length && matchSegment(pattern[pi], value[vi]) && match(pi + 1, vi + 1);
    }
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

/**
 * Compile exclude patterns into an exact-path predicate (no ancestor
 * matching). Push's upload walk uses it, so a pattern such as `data` excludes
 * that entry and, by not descending, its subtree.
 *
 * @param patterns - Glob patterns relative to the synced directory
 * @returns Predicate over `/`- or `\\`-separated relative paths
 */
export function compileExcludeMatchers(patterns: string[]): (relativePath: string) => boolean {
  const compiled = patterns.map(splitGlob);
  return (relativePath: string): boolean => {
    const parts = splitGlob(relativePath);
    return compiled.some((pattern) => matchGlobSegments(pattern, parts));
  };
}

/**
 * Compile exclude patterns into a predicate that is true when the path itself
 * or any ancestor matches a pattern. Pull, drift and delete need this because
 * a pattern such as `venv` must also cover everything beneath `venv/`, which
 * the push-side matcher alone (exact match) does not.
 *
 * @param patterns - Glob patterns relative to the synced directory
 * @returns Predicate over `/`- or `\\`-separated relative paths
 */
export function compileExcludedPathMatcher(patterns: string[]): (relativePath: string) => boolean {
  const matches = compileExcludeMatchers(patterns);
  return (relativePath: string): boolean => {
    const parts = splitGlob(relativePath);
    for (let end = 1; end <= parts.length; end++) {
      if (matches(parts.slice(0, end).join('/'))) { return true; }
    }
    return false;
  };
}

/** Like matchGlobSegments, but also accepts when the value ends while pattern segments remain. */
function matchesGlobPrefix(pattern: string[], value: string[]): boolean {
  const memo = new Map<string, boolean>();
  const match = (pi: number, vi: number): boolean => {
    if (vi === value.length) { return true; }
    const key = `${pi}:${vi}`;
    const cached = memo.get(key);
    if (cached !== undefined) { return cached; }
    let result: boolean;
    if (pi === pattern.length) {
      result = false;
    } else if (pattern[pi] === '**') {
      result = match(pi + 1, vi) || match(pi, vi + 1);
    } else {
      result = matchSegment(pattern[pi], value[vi]) && match(pi + 1, vi + 1);
    }
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

/**
 * Like {@link compileExcludedPathMatcher}, but also true when some pattern
 * could match a descendant of the path. Delete filters use it so a directory
 * that holds excluded content (`venv/*` under `venv`) is never removed.
 *
 * @param patterns - Glob patterns relative to the synced directory
 * @returns Predicate over relative paths
 */
export function compileExcludedSubtreeMatcher(patterns: string[]): (relativePath: string) => boolean {
  const excluded = compileExcludedPathMatcher(patterns);
  // An empty pattern matches nothing, so it cannot reach a descendant either.
  const compiled = patterns.map(splitGlob).filter((pattern) => pattern.length > 0);
  return (relativePath: string): boolean => {
    if (excluded(relativePath)) { return true; }
    const parts = splitGlob(relativePath);
    return compiled.some((pattern) => matchesGlobPrefix(pattern, parts));
  };
}

/**
 * Calculate SHA256 hash of a directory's contents, through the follow-aware
 * upload walker (#34), so it describes exactly the file set push uploads.
 *
 * @param dirPath - Directory to hash
 * @param excludePatterns - Patterns to exclude
 * @param follow - How symlinks are judged (workspace, config, assignment)
 * @returns SHA256 hash string
 * @throws SymlinkRefusedError when a link refuses the directory
 */
export async function calculateDirectoryHash(
  dirPath: string,
  excludePatterns: string[],
  follow: FollowOptions,
): Promise<string> {
  const result = await hashUploadTree(dirPath, excludePatterns, follow);
  if (result.refusal !== undefined) { throw new SymlinkRefusedError(result.refusal); }
  return result.hash;
}

/** SHA-256 hex of a file's bytes; the one per-file digest both hash paths use. */
function hashBytes(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * Stream a file's SHA-256 hex digest.
 *
 * @param filePath - File to hash
 * @returns Hex digest
 */
export async function hashFileStream(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Combine per-file hashes into a directory hash. Shared by the disk and
 * in-memory paths so they cannot diverge.
 *
 * @param entries - `[relativePath, fileHash]` pairs in any order
 * @returns SHA256 hash string
 */
export function combineFileHashes(entries: Array<[string, string]>): string {
  if (entries.length === 0) {
    return crypto.createHash('sha256').update('empty').digest('hex');
  }
  const parts = [...entries]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([relativePath, fileHash]) => `${relativePath}:${fileHash}`);
  return crypto.createHash('sha256').update(parts.join(':')).digest('hex');
}

/**
 * Hash an in-memory directory exactly as {@link calculateDirectoryHash} hashes
 * it on disk, so a hash of the file map a push sent equals a later disk hash.
 *
 * @param files - Directory-relative path to bytes; keys may use `/`
 * @returns SHA256 hash string
 */
export function hashFileMap(files: Record<string, Buffer | string>): string {
  return combineFileHashes(
    Object.entries(files).map(([key, bytes]): [string, string] => [key.split('/').join(path.sep), hashBytes(bytes)])
  );
}

/**
 * Get immediate subdirectories of a path
 *
 * @param dirPath - Directory to list
 * @returns Array of directory names
 */
export async function getDirectories(dirPath: string): Promise<string[]> {
  const directories: string[] = [];

  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        directories.push(entry.name);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  return directories;
}

/**
 * Validate that a path doesn't escape the base directory
 * Prevents path traversal attacks
 *
 * @param basePath - Base directory path
 * @param targetPath - Target path to validate
 * @throws FileError if path escapes base directory
 */
export function validatePath(basePath: string, targetPath: string): void {
  const resolvedBase = path.resolve(basePath);
  const resolvedTarget = path.resolve(basePath, targetPath);

  if (!isLexicallyInside(resolvedBase, resolvedTarget)) {
    throw new FileError(
      `Invalid path: "${targetPath}" escapes base directory`,
      'PATH_TRAVERSAL',
      targetPath
    );
  }
}

/**
 * Ensure a directory exists, creating it if necessary
 *
 * @param dirPath - Directory path
 */
export async function ensureDirectory(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

/**
 * Write content to a file, creating parent directories if needed
 *
 * @param filePath - File path
 * @param content - Content to write
 */
export async function writeFile(filePath: string, content: string | Buffer): Promise<void> {
  await ensureDirectory(path.dirname(filePath));
  await fs.writeFile(filePath, content);
}

/**
 * Write a relative path below a trusted base without following symlinks out of
 * that base. Intended for API-supplied file names.
 */
export async function writeFileUnderBase(
  basePath: string,
  relativePath: string,
  content: string | Buffer
): Promise<void> {
  validatePath(basePath, relativePath);
  const targetPath = path.resolve(basePath, relativePath);
  const parentPath = path.dirname(targetPath);

  // The base is trusted; create it if absent (fresh import). Without this,
  // realpath(base) fails ENOENT inside isPathConfinedToBase and the write is
  // rejected as a symlink escape even though no symlink is involved.
  await ensureDirectory(path.resolve(basePath));

  if (!await isPathConfinedToBase(basePath, parentPath)) {
    throw new FileError(
      `Invalid path: "${relativePath}" escapes base directory through a symlink`,
      'PATH_TRAVERSAL',
      relativePath
    );
  }
  await ensureDirectory(parentPath);

  const targetReal = await deepestExistingRealpath(targetPath);
  const baseReal = await fs.realpath(path.resolve(basePath));
  if (targetReal !== baseReal && !targetReal.startsWith(baseReal + path.sep)) {
    throw new FileError(
      `Invalid path: "${relativePath}" escapes base directory through a symlink`,
      'PATH_TRAVERSAL',
      relativePath
    );
  }

  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      throw new FileError(
        `Invalid path: "${relativePath}" targets a symbolic link`,
        'PATH_TRAVERSAL',
        relativePath
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; }
  }

  // O_NOFOLLOW is unavailable on some platforms (notably Windows). The lstat
  // check above covers committed/pre-existing symlinks; O_NOFOLLOW additionally
  // narrows a same-machine concurrent symlink-swap race where the OS supports it.
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const handle = await fs.open(
    targetPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | noFollow,
    0o666
  );
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

/**
 * Read a file's contents
 *
 * @param filePath - Path to the file
 * @param encoding - Optional encoding (defaults to utf-8)
 * @returns File contents
 * @throws FileError if file doesn't exist
 */
export async function readFile(filePath: string, encoding?: BufferEncoding): Promise<string> {
  try {
    return await fs.readFile(filePath, { encoding: encoding ?? 'utf-8' });
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === 'ENOENT') {
      throw new FileError(`File not found: ${filePath}`, 'FILE_NOT_FOUND', filePath);
    }
    if (nodeError.code === 'EACCES') {
      throw new FileError(`Permission denied: ${filePath}`, 'PERMISSION_DENIED', filePath);
    }
    throw new FileError(
      `Failed to read file: ${nodeError.message}`,
      'READ_ERROR',
      filePath
    );
  }
}

/**
 * Read a file as a Buffer
 *
 * @param filePath - Path to the file
 * @returns File contents as Buffer
 * @throws FileError if file doesn't exist
 */
export async function readFileBuffer(filePath: string): Promise<Buffer> {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === 'ENOENT') {
      throw new FileError(`File not found: ${filePath}`, 'FILE_NOT_FOUND', filePath);
    }
    if (nodeError.code === 'EACCES') {
      throw new FileError(`Permission denied: ${filePath}`, 'PERMISSION_DENIED', filePath);
    }
    throw new FileError(
      `Failed to read file: ${nodeError.message}`,
      'READ_ERROR',
      filePath
    );
  }
}

/**
 * Copy a file from source to destination
 *
 * @param source - Source file path
 * @param destination - Destination file path
 */
export async function copyFile(source: string, destination: string): Promise<void> {
  await ensureDirectory(path.dirname(destination));
  await fs.copyFile(source, destination);
}

/**
 * Delete a file if it exists
 *
 * @param filePath - Path to the file
 * @returns true if file was deleted, false if it didn't exist
 */
export async function deleteFile(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === 'ENOENT') {
      return false;
    }
    throw new FileError(
      `Failed to delete file: ${nodeError.message}`,
      'DELETE_ERROR',
      filePath
    );
  }
}

/**
 * Get file stats
 *
 * @param filePath - Path to the file
 * @returns File stats or null if file doesn't exist
 */
export async function getFileStats(filePath: string): Promise<{
  size: number;
  isFile: boolean;
  isDirectory: boolean;
  modifiedAt: Date;
} | null> {
  try {
    const stats = await fs.stat(filePath);
    return {
      size: stats.size,
      isFile: stats.isFile(),
      isDirectory: stats.isDirectory(),
      modifiedAt: stats.mtime,
    };
  } catch {
    return null;
  }
}
