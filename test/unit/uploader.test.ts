/**
 * Uploader Module Tests
 *
 * Tests for uploadDirectory() and syncDirectory() which orchestrate
 * local file reading, ZIP packaging, API upload, and optional deletions.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';
import { uploadDirectory, syncDirectory } from '../../src/core/uploader';
import { VocareumClient } from '../../src/api/client';

// Mock the content API module
vi.mock('../../src/api/content', () => ({
  uploadContent: vi.fn(),
  // deleteFile now returns whether the file is actually gone; a double that
  // returns undefined reads as 'not deleted' and nothing lands in deleted[].
  deleteFile: vi.fn().mockResolvedValue(true),
  listFiles: vi.fn(),
  probeRemoteDirectory: vi.fn(),
}));

// The uploader walks with the follow-aware readUploadTree; `walk` stands in
// for the map it returns (no links, no refusal unless a test says so).
const walk = vi.hoisted(() => vi.fn());
vi.mock('../../src/utils/upload-tree', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/upload-tree')>()),
  readUploadTree: vi.fn(async (dir: string, excludes: string[], opts: unknown) => {
    const files = await walk(dir, excludes, opts);
    return files instanceof Error ? { files: {}, followed: [], refusal: { case: 'outside', path: files.message } } : { files, followed: [] };
  }),
}));

// Mock the files utility module
vi.mock('../../src/utils/files', async () => ({
  readDirectory: vi.fn(),
  calculateDirectoryHash: vi.fn(),
  // Real matchers: the delete set depends on their behaviour.
  compileExcludedPathMatcher: (
    await vi.importActual<typeof import('../../src/utils/files')>('../../src/utils/files')
  ).compileExcludedPathMatcher,
  compileExcludedSubtreeMatcher: (
    await vi.importActual<typeof import('../../src/utils/files')>('../../src/utils/files')
  ).compileExcludedSubtreeMatcher,
  // Real: the stored hash is the hash of the map sent.
  hashFileMap: (
    await vi.importActual<typeof import('../../src/utils/files')>('../../src/utils/files')
  ).hashFileMap,
}));

// Mock logger to suppress output during tests
vi.mock('../../src/utils/logger', () => ({
  logger: {
    withJsonMode: async (_enabled: boolean, body: () => Promise<unknown>) => body(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

import { uploadContent, deleteFile, listFiles, probeRemoteDirectory } from '../../src/api/content';
import { readDirectory, calculateDirectoryHash, hashFileMap } from '../../src/utils/files';

const mockUploadContent = vi.mocked(uploadContent);
const mockDeleteFile = vi.mocked(deleteFile);
const mockListFiles = vi.mocked(listFiles);
const mockProbe = vi.mocked(probeRemoteDirectory);
const mockReadDirectory = vi.mocked(readDirectory);
const mockWalk = walk;
const abs = (rel: string): string => path.resolve(process.cwd(), rel);
const mockCalculateDirectoryHash = vi.mocked(calculateDirectoryHash);

describe('uploadDirectory', () => {
  let mockClient: VocareumClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient = {} as VocareumClient;
    mockCalculateDirectoryHash.mockResolvedValue('abc123hash');
  });

  it('should read local files, upload, and return result with hash', async () => {
    mockWalk.mockResolvedValueOnce({
      'main.py': Buffer.from('print("hello")'),
      'utils.py': Buffer.from('def util(): pass'),
    });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['main.py', 'utils.py'],
      failed: [],
      directoryHash: '',
    });

    const result = await uploadDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/startercode',
      'startercode',
      {}
    );

    expect(mockWalk).toHaveBeenCalledWith(abs('lab1/part1/startercode'), [], { workspaceRoot: process.cwd() });
    expect(mockUploadContent).toHaveBeenCalledWith(
      mockClient, 'c1', 'a1', 'p1', 'startercode',
      { 'main.py': Buffer.from('print("hello")'), 'utils.py': Buffer.from('def util(): pass') },
      { layoutSource: undefined },
    );
    expect(result.succeeded).toEqual(['main.py', 'utils.py']);
    expect(result.failed).toEqual([]);
    expect(result.directoryHash).toBe(hashFileMap({
      'main.py': Buffer.from('print("hello")'), 'utils.py': Buffer.from('def util(): pass'),
    }));
    expect(result.uploaded).toBe(true);
  });

  it('should pass exclude patterns to the walk', async () => {
    mockWalk.mockResolvedValueOnce({ 'file.txt': Buffer.from('ok') });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['file.txt'],
      failed: [],
      directoryHash: '',
    });

    await uploadDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/scripts',
      'scripts',
      { excludePatterns: ['*.pyc', '__pycache__/**'] }
    );

    expect(mockWalk).toHaveBeenCalledWith(abs('lab1/part1/scripts'), ['*.pyc', '__pycache__/**'], { workspaceRoot: process.cwd() });
    // The hash is of the map sent, never a second read of the disk.
    expect(mockCalculateDirectoryHash).not.toHaveBeenCalled();
  });

  it('should skip upload when directory is empty', async () => {
    mockWalk.mockResolvedValueOnce({});

    const result = await uploadDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/empty',
      'data',
      {}
    );

    expect(mockUploadContent).not.toHaveBeenCalled();
    expect(result.succeeded).toEqual([]);
    expect(result.failed).toEqual([]);
    // Nothing was sent: the hash of the empty map walked, and not an upload.
    expect(result.directoryHash).toBe(hashFileMap({}));
    expect(result.uploaded).toBe(false);
  });

  it('S50: hashes the map sent, not the disk after the upload', async () => {
    mockWalk.mockResolvedValueOnce({ 'a.txt': Buffer.from('a') });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['a.txt'],
      failed: [],
      directoryHash: '',
    });
    // A disk re-read would see a file edited during the upload.
    mockCalculateDirectoryHash.mockResolvedValueOnce('hash-after-upload');

    const result = await uploadDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/docs',
      'docs',
      {}
    );

    expect(result.directoryHash).toBe(hashFileMap({ 'a.txt': Buffer.from('a') }));
    expect(result.uploaded).toBe(true);
  });

  it('should propagate failed files from uploadContent', async () => {
    mockWalk.mockResolvedValueOnce({
      'ok.py': Buffer.from('ok'),
      'bad.py': Buffer.from('bad'),
    });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['ok.py'],
      failed: [{ path: 'bad.py', error: 'upload rejected' }],
      directoryHash: '',
    });

    const result = await uploadDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/startercode',
      'startercode',
      {}
    );

    expect(result.succeeded).toEqual(['ok.py']);
    expect(result.failed).toEqual([{ path: 'bad.py', error: 'upload rejected' }]);
  });
});

describe('syncDirectory', () => {
  let mockClient: VocareumClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient = {} as VocareumClient;
    mockCalculateDirectoryHash.mockResolvedValue('sync-hash');
  });

  it('should upload then skip deletions when syncDeletes is false', async () => {
    mockWalk.mockResolvedValueOnce({ 'file.py': Buffer.from('code') });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['file.py'],
      failed: [],
      directoryHash: '',
    });

    const result = await syncDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/startercode',
      'startercode',
      { syncDeletes: false }
    );

    expect(mockUploadContent).toHaveBeenCalled();
    expect(mockListFiles).not.toHaveBeenCalled();
    expect(mockDeleteFile).not.toHaveBeenCalled();
    expect(result.succeeded).toEqual(['file.py']);
    expect(result.deleted).toBeUndefined();
  });

  it('should delete remote-only files when syncDeletes is true', async () => {
    // One walk: the deletion set is computed against the map uploaded.
    mockWalk.mockResolvedValueOnce({ 'keep.py': Buffer.from('keep') });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['keep.py'],
      failed: [],
      directoryHash: '',
    });

    // Remote has an extra file
    mockListFiles.mockResolvedValueOnce([
      { path: 'keep.py', size: 4 },
      { path: 'stale.py', size: 10 },
    ]);

    mockDeleteFile.mockResolvedValueOnce(true);

    const result = await syncDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/startercode',
      'startercode',
      { syncDeletes: true }
    );

    expect(mockDeleteFile).toHaveBeenCalledWith(
      mockClient, 'c1', 'a1', 'p1', 'startercode', 'stale.py', undefined
    );
    expect(result.deleted).toEqual(['stale.py']);
  });

  describe.each([
    ['venv', ['venv']],
    ['venv/**', ['venv/**']],
    ['venv/*', ['venv/*']],
    ['venv/bin/**', ['venv/bin/**']],
  ])('X9: excluded directory entry (%s)', (_label, patterns) => {
    it('sends no delete request for the entry', async () => {
      mockWalk.mockResolvedValueOnce({});
      mockListFiles.mockResolvedValueOnce([{ path: 'venv', size: 0 }, { path: 'old.txt', size: 1 }]);
      mockDeleteFile.mockResolvedValue(true);
      mockProbe.mockResolvedValue('directory');

      const result = await syncDirectory(
        mockClient, 'c1', 'a1', 'p1', 'lab1/part1/startercode', 'startercode',
        { syncDeletes: true, userExcludePatterns: patterns },
      );

      expect(mockDeleteFile).toHaveBeenCalledTimes(1);
      expect(mockDeleteFile).toHaveBeenCalledWith(
        mockClient, 'c1', 'a1', 'p1', 'startercode', 'old.txt', undefined,
      );
      expect(result.deleted).toEqual(['old.txt']);
    });
  });

  describe('X9: leading ** does not shield stale files', () => {
    function setup(probe: (p: string) => Promise<'directory' | 'absent'>): void {
      mockWalk.mockResolvedValueOnce({});
      mockListFiles.mockResolvedValueOnce([{ path: 'old.txt', size: 1 }, { path: 'venv', size: 0 }]);
      mockDeleteFile.mockResolvedValue(true);
      mockProbe.mockImplementation(async (_c, _co, _a, _p, _d, entry) => probe(entry));
    }

    it('deletes a file, keeps a directory and says so', async () => {
      setup(async (entry) => (entry === 'venv' ? 'directory' : 'absent'));
      const events = { emit: vi.fn() };
      const result = await syncDirectory(
        mockClient, 'c1', 'a1', 'p1', 'lab1/part1/startercode', 'startercode',
        { syncDeletes: true, userExcludePatterns: ['**/*.pyc'] }, events,
      );
      expect(result.deleted).toEqual(['old.txt']);
      expect(mockDeleteFile).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith({
        level: 'info',
        message: 'Not deleting remote startercode/venv/: it may hold content matched by exclude_patterns',
      });
    });

    it('a probe that errors keeps the entry and records a failure', async () => {
      setup(async (entry) => {
        if (entry === 'venv') { throw new Error('HTTP 500'); }
        return 'absent';
      });
      const result = await syncDirectory(
        mockClient, 'c1', 'a1', 'p1', 'lab1/part1/startercode', 'startercode',
        { syncDeletes: true, userExcludePatterns: ['**/*.pyc'] },
      );
      expect(result.deleted).toEqual(['old.txt']);
      expect(mockDeleteFile).not.toHaveBeenCalledWith(
        mockClient, 'c1', 'a1', 'p1', 'startercode', 'venv', undefined);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0].path).toBe('venv');
    });
  });

  it('S24: the deferred listing and the probe get the intent architecture and layout source', async () => {
    mockWalk.mockResolvedValueOnce({ 'a.py': Buffer.from('a') });
    mockUploadContent.mockResolvedValueOnce({ succeeded: ['a.py'], failed: [], directoryHash: '' });
    mockListFiles.mockResolvedValueOnce([{ path: 'venv', size: 0 }]);
    mockProbe.mockResolvedValue('directory');
    await syncDirectory(
      mockClient, 'c1', 'a1', 'p1', 'lab1/part1/scripts', 'scripts',
      { syncDeletes: true, userExcludePatterns: ['**/*.pyc'], architecture: 'elite', layoutSource: 'config' },
    );
    expect(mockListFiles).toHaveBeenCalledWith(mockClient, 'c1', 'a1', 'p1', 'scripts', 'elite', 'config');
    expect(mockProbe).toHaveBeenCalledWith(mockClient, 'c1', 'a1', 'p1', 'scripts', 'venv', 'elite', 'config');
  });

  it('passes the layout source to uploadContent, for the invalid-target text', async () => {
    mockWalk.mockResolvedValueOnce({ 'a.py': Buffer.from('a') });
    mockUploadContent.mockResolvedValueOnce({ succeeded: ['a.py'], failed: [], directoryHash: '' });
    await syncDirectory(
      mockClient, 'c1', 'a1', 'p1', 'lab1/part1/scripts', 'scripts',
      { architecture: 'elite', layoutSource: 'part' },
    );
    expect(mockUploadContent).toHaveBeenCalledWith(
      mockClient, 'c1', 'a1', 'p1', 'scripts', { 'a.py': Buffer.from('a') }, { layoutSource: 'part' },
    );
  });

  it('without patterns the delete set is unchanged', async () => {
    mockWalk.mockResolvedValueOnce({});
    mockListFiles.mockResolvedValueOnce([{ path: 'venv', size: 0 }, { path: 'old.txt', size: 1 }]);
    mockDeleteFile.mockResolvedValue(true);

    const result = await syncDirectory(
      mockClient, 'c1', 'a1', 'p1', 'lab1/part1/startercode', 'startercode',
      { syncDeletes: true, userExcludePatterns: [] },
    );

    expect(result.deleted).toEqual(['venv', 'old.txt']);
  });

  it('uses the approved deletion set without relisting remote files', async () => {
    mockWalk.mockResolvedValueOnce({ 'keep.py': Buffer.from('keep') });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['keep.py'],
      failed: [],
      directoryHash: '',
    });
    mockDeleteFile.mockResolvedValue(true);

    const result = await syncDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/startercode',
      'startercode',
      { syncDeletes: true, plannedDeletePaths: ['approved.py'] },
    );

    expect(mockListFiles).not.toHaveBeenCalled();
    expect(mockWalk).toHaveBeenCalledTimes(1);
    expect(mockDeleteFile).toHaveBeenCalledWith(
      mockClient, 'c1', 'a1', 'p1', 'startercode', 'approved.py', undefined,
    );
    expect(result.deleted).toEqual(['approved.py']);
  });

  it('should not delete files that exist locally', async () => {
    mockWalk.mockResolvedValueOnce({ 'a.py': Buffer.from('a'), 'b.py': Buffer.from('b') });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['a.py', 'b.py'],
      failed: [],
      directoryHash: '',
    });
    mockListFiles.mockResolvedValueOnce([
      { path: 'a.py', size: 1 },
      { path: 'b.py', size: 1 },
    ]);

    const result = await syncDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/scripts',
      'scripts',
      { syncDeletes: true }
    );

    expect(mockDeleteFile).not.toHaveBeenCalled();
    expect(result.deleted).toBeUndefined();
  });

  it('should handle delete failures gracefully', async () => {
    mockWalk.mockResolvedValueOnce({ 'keep.py': Buffer.from('keep') });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['keep.py'],
      failed: [],
      directoryHash: '',
    });
    mockListFiles.mockResolvedValueOnce([
      { path: 'keep.py', size: 4 },
      { path: 'orphan1.py', size: 5 },
      { path: 'orphan2.py', size: 5 },
    ]);

    // First delete succeeds, second fails
    mockDeleteFile
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('Delete failed'));

    const result = await syncDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/startercode',
      'startercode',
      { syncDeletes: true }
    );

    // Only the successfully deleted file is recorded
    expect(result.deleted).toEqual(['orphan1.py']);
  });

  it('should handle listFiles failure gracefully during sync', async () => {
    mockWalk.mockResolvedValueOnce({ 'file.py': Buffer.from('code') });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['file.py'],
      failed: [],
      directoryHash: '',
    });
    mockListFiles.mockRejectedValueOnce(new Error('Network error'));

    // Should not throw - sync deletions fail gracefully
    const result = await syncDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/docs',
      'docs',
      { syncDeletes: true }
    );

    expect(result.succeeded).toEqual(['file.py']);
    // deleted should not be set because we couldn't list remote files
    expect(result.deleted).toBeUndefined();
  });

  it('should propagate upload results through sync', async () => {
    mockWalk.mockResolvedValueOnce({
      'a.py': Buffer.from('a'),
      'b.py': Buffer.from('b'),
    });
    mockUploadContent.mockResolvedValueOnce({
      succeeded: ['a.py', 'b.py'],
      failed: [],
      directoryHash: '',
    });

    const result = await syncDirectory(
      mockClient,
      'c1', 'a1', 'p1',
      'lab1/part1/data',
      'data',
      {}
    );

    expect(result.succeeded).toEqual(['a.py', 'b.py']);
    expect(result.directoryHash).toBe(hashFileMap({ 'a.py': Buffer.from('a'), 'b.py': Buffer.from('b') }));
  });
});

describe('the upload map (issue #34, spec G5)', () => {
  let mockClient: VocareumClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient = {} as VocareumClient;
    mockUploadContent.mockImplementation(async (_c, _co, _a, _p, _d, files) => ({
      succeeded: Object.keys(files), failed: [], directoryHash: '',
    }));
  });

  it('uploads UploadOptions.files as given, without walking or reading the disk again', async () => {
    const files = { 'a.py': Buffer.from('planned'), 'sub/data.csv': Buffer.from('x,y') };
    const result = await uploadDirectory(
      mockClient, 'c1', 'a1', 'p1', 'lab1/part1/startercode', 'startercode', { files },
    );
    expect(mockWalk).not.toHaveBeenCalled();
    expect(mockReadDirectory).not.toHaveBeenCalled();
    expect(mockUploadContent).toHaveBeenCalledTimes(1);
    expect(mockUploadContent.mock.calls[0][5]).toBe(files);
    expect(result.directoryHash).toBe(hashFileMap(files));
    expect(result.uploaded).toBe(true);
  });

  it('an empty given map is never uploaded (no reset:1 of nothing)', async () => {
    const result = await uploadDirectory(
      mockClient, 'c1', 'a1', 'p1', 'lab1/part1/startercode', 'startercode', { files: {} },
    );
    expect(mockUploadContent).not.toHaveBeenCalled();
    expect(result).toEqual({ succeeded: [], failed: [], directoryHash: hashFileMap({}), uploaded: false });
  });

  it('without files, walks with the caller\'s FollowOptions (config path, assignment path)', async () => {
    mockWalk.mockResolvedValueOnce({ 'a.py': Buffer.from('a') });
    const follow = { workspaceRoot: process.cwd(), configPath: abs('custom.yaml'), assignmentPath: 'lab1' };
    await uploadDirectory(
      mockClient, 'c1', 'a1', 'p1', 'lab1/part1/startercode', 'startercode', { follow, excludePatterns: ['*.pyc'] },
    );
    expect(mockWalk).toHaveBeenCalledWith(abs('lab1/part1/startercode'), ['*.pyc'], follow);
    expect(mockReadDirectory).not.toHaveBeenCalled();
  });

  it('a refused link fails the upload instead of sending the directory without it', async () => {
    mockWalk.mockResolvedValueOnce(new Error('key'));
    await expect(uploadDirectory(
      mockClient, 'c1', 'a1', 'p1', 'lab1/part1/startercode', 'startercode', {},
    )).rejects.toThrow(/symlink refused \(outside\): key/);
    expect(mockUploadContent).not.toHaveBeenCalled();
  });

  it('syncDirectory computes the creation-time deletion set against the map uploaded', async () => {
    const files = { 'keep.py': Buffer.from('keep'), 'linked.csv': Buffer.from('x') };
    mockListFiles.mockResolvedValueOnce([
      { path: 'keep.py', size: 4 }, { path: 'linked.csv', size: 1 }, { path: 'stale.py', size: 1 },
    ]);
    mockDeleteFile.mockResolvedValue(true);
    const result = await syncDirectory(
      mockClient, 'c1', 'a1', 'p1', 'lab1/part1/startercode', 'startercode', { files, syncDeletes: true },
    );
    expect(mockWalk).not.toHaveBeenCalled();
    expect(mockReadDirectory).not.toHaveBeenCalled();
    expect(mockUploadContent.mock.calls[0][5]).toBe(files);
    expect(result.deleted).toEqual(['stale.py']);
  });
});

describe('workspace confinement', () => {
  let mockClient: VocareumClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient = {} as VocareumClient;
  });

  it('uploadDirectory refuses local paths that escape the working directory', async () => {
    await expect(
      uploadDirectory(mockClient, 'c1', 'a1', 'p1', '../../outside/startercode', 'startercode', {})
    ).rejects.toThrow(/escapes/);
    expect(mockUploadContent).not.toHaveBeenCalled();
    expect(mockWalk).not.toHaveBeenCalled();
  });

  it('uploadDirectory refuses absolute local paths outside the working directory', async () => {
    await expect(
      uploadDirectory(mockClient, 'c1', 'a1', 'p1', '/etc/startercode', 'startercode', {})
    ).rejects.toThrow(/escapes/);
    expect(mockUploadContent).not.toHaveBeenCalled();
  });
});
