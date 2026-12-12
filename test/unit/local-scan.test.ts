import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scanLocalContent, detectChangedDirectories, assertConfinedToWorkspace, INCOMPLETE_PULL_MARKER, PUSH_INCOMPLETE_MARKER } from '../../src/core/local-scan';
import { calculateDirectoryHash } from '../../src/utils/files';
import type { Config } from '../../src/types/config';

/**
 * The scanner must mirror the push pipeline exactly:
 * - directories: part.directories ?? architecture set (elite/container) ?? default union
 * - excludes: ['.gitkeep', '**\/.gitkeep', ...publish_options.exclude_patterns]
 * - state key: path.join(assignment.path, part.path, dir)
 * - history entry: publish_history[0] (latest, including failed entries)
 */
describe('scanLocalContent', () => {
  let tempDir: string;

  function makeConfig(overrides: Partial<Config> = {}): Config {
    return {
      version: '1.0',
      vocareum: {
        org_id: '1',
        course_id: '201303',
        template_assignment_ids: [],
        templates: [],
        api_base_url: 'https://api.vocareum.com',
        excluded_assignments: [],
      },
      assignments: [
        {
          assignment_id: 'asn-1',
          name: 'Lab 1',
          path: 'lab1',
          create_from_template: false,
          settings: {},
          parts: [
            {
              part_id: 'part-1',
              path: 'part1',
              directories: ['startercode'],
              settings: {},
            },
          ],
        },
      ],
      publish_history: [],
      ...overrides,
    } as Config;
  }

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-local-scan-'));
    await fs.mkdir(path.join(tempDir, 'lab1', 'part1', 'startercode'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'lab1', 'part1', 'startercode', 'main.py'), 'print(1)\n');
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('reports unknown when there is no publish history', async () => {
    const result = await scanLocalContent(makeConfig(), tempDir);

    expect(result.assignments[0].status).toBe('unknown');
    expect(result.assignments[0].parts[0].status).toBe('unknown');
    expect(result.assignments[0].parts[0].directories[0]).toMatchObject({
      directory: 'startercode',
      status: 'unknown',
    });
  });

  it('reports synced when the directory hash matches the recorded content_state', async () => {
    const key = path.join('lab1', 'part1', 'startercode');
    const hash = await calculateDirectoryHash(
      path.join(tempDir, key),
      ['.gitkeep', '**/.gitkeep'],
      { workspaceRoot: tempDir },
    );
    const config = makeConfig({
      publish_history: [{
        timestamp: '2026-06-01T00:00:00Z',
        commit_sha: 'abc',
        published_by: 'test',
        status: 'success',
        content_state: { [key]: hash },
      }],
    });

    const result = await scanLocalContent(config, tempDir);

    expect(result.assignments[0].status).toBe('synced');
    expect(result.assignments[0].parts[0].directories[0].status).toBe('synced');
    expect(result.summary.needs_publish).toBe(0);
  });

  it('reports needs_publish when local content changed after the last publish', async () => {
    const key = path.join('lab1', 'part1', 'startercode');
    const hash = await calculateDirectoryHash(
      path.join(tempDir, key),
      ['.gitkeep', '**/.gitkeep'],
      { workspaceRoot: tempDir },
    );
    const config = makeConfig({
      publish_history: [{
        timestamp: '2026-06-01T00:00:00Z',
        commit_sha: 'abc',
        published_by: 'test',
        status: 'success',
        content_state: { [key]: hash },
      }],
    });

    await fs.writeFile(path.join(tempDir, key, 'extra.py'), 'print(2)\n');

    const result = await scanLocalContent(config, tempDir);

    expect(result.assignments[0].status).toBe('needs_publish');
    expect(result.assignments[0].parts[0].directories[0].status).toBe('needs_publish');
    expect(result.summary.needs_publish).toBe(1);
  });

  it('honors exclude patterns the same way as the publisher (.gitkeep ignored)', async () => {
    const key = path.join('lab1', 'part1', 'startercode');
    const hash = await calculateDirectoryHash(
      path.join(tempDir, key),
      ['.gitkeep', '**/.gitkeep'],
      { workspaceRoot: tempDir },
    );
    const config = makeConfig({
      publish_history: [{
        timestamp: '2026-06-01T00:00:00Z',
        commit_sha: 'abc',
        published_by: 'test',
        status: 'success',
        content_state: { [key]: hash },
      }],
    });

    // .gitkeep additions must not flip the status
    await fs.writeFile(path.join(tempDir, key, '.gitkeep'), '');

    const result = await scanLocalContent(config, tempDir);

    expect(result.assignments[0].parts[0].directories[0].status).toBe('synced');
  });

  it('uses the architecture directory set when the part has no override', async () => {
    const config = makeConfig();
    config.vocareum.architecture = 'elite';
    delete (config.assignments[0].parts[0] as { directories?: string[] }).directories;

    const result = await scanLocalContent(config, tempDir);
    const dirs = result.assignments[0].parts[0].directories.map(d => d.directory);

    // ELITE_DIRECTORIES: asnlib, docs, scripts, startercode, lib
    expect(dirs).toEqual(['asnlib', 'docs', 'scripts', 'startercode', 'lib']);
  });

  it('marks ID-less assignments with create_from_template as pending_create', async () => {
    const config = makeConfig();
    config.assignments[0].assignment_id = null;
    config.assignments[0].create_from_template = true;

    const result = await scanLocalContent(config, tempDir);

    expect(result.assignments[0].status).toBe('pending_create');
    expect(result.summary.pending_create).toBe(1);
  });

  it('marks ID-less assignments without create_from_template as unlinked (push may link by name, skip, or abort)', async () => {
    const config = makeConfig();
    config.assignments[0].assignment_id = null;
    config.assignments[0].create_from_template = false;

    const result = await scanLocalContent(config, tempDir);

    expect(result.assignments[0].status).toBe('unlinked');
    expect(result.summary.unlinked).toBe(1);
    expect(result.summary.pending_create).toBe(0);
  });

  it('isolates an unreadable directory as error without aborting the scan', async (ctx) => {
    if (process.getuid?.() === 0) { ctx.skip(); return; } // root ignores permissions
    const key = path.join('lab1', 'part1', 'startercode');
    const hash = await calculateDirectoryHash(
      path.join(tempDir, key),
      ['.gitkeep', '**/.gitkeep'],
      { workspaceRoot: tempDir },
    );
    const config = makeConfig({
      publish_history: [{
        timestamp: '2026-06-01T00:00:00Z',
        commit_sha: 'abc',
        published_by: 'test',
        status: 'success',
        content_state: { [key]: hash },
      }],
    });
    // Second healthy assignment must still be scanned
    config.assignments.push({
      assignment_id: 'asn-2',
      name: 'Lab 2',
      path: 'lab2',
      create_from_template: false,
      settings: {},
      parts: [{ part_id: 'part-2', path: 'part1', directories: ['startercode'], settings: {} }],
    } as Config['assignments'][number]);
    await fs.mkdir(path.join(tempDir, 'lab2', 'part1', 'startercode'), { recursive: true });

    const dirPath = path.join(tempDir, key);
    await fs.chmod(dirPath, 0o000);
    try {
      const result = await scanLocalContent(config, tempDir);

      expect(result.assignments[0].parts[0].directories[0].status).toBe('error');
      expect(result.assignments[0].parts[0].status).toBe('error');
      expect(result.assignments[0].status).toBe('error');
      expect(result.summary.error).toBe(1);
      // The healthy assignment is unaffected
      expect(result.assignments[1].status).not.toBe('error');
    } finally {
      await fs.chmod(dirPath, 0o755);
    }
  });

  it('treats a missing directory as empty content, not an error (matches push)', async () => {
    const config = makeConfig();
    config.assignments[0].parts[0].directories = ['docs']; // does not exist on disk
    config.publish_history = [{
      timestamp: '2026-06-01T00:00:00Z',
      commit_sha: 'abc',
      published_by: 'test',
      status: 'success',
      content_state: {},
    }];

    const result = await scanLocalContent(config, tempDir);

    // Missing dir hashes as 'empty'; no content_state key → needs_publish, NOT error
    expect(result.assignments[0].parts[0].directories[0].status).toBe('needs_publish');
  });

  it('errors when an assignment path escapes the workspace lexically', async () => {
    const config = makeConfig({
      publish_history: [{
        timestamp: '2026-06-01T00:00:00Z',
        commit_sha: 'abc',
        published_by: 'test',
        status: 'success',
        content_state: {},
      }],
    });
    config.assignments[0].path = '../outside';

    const result = await scanLocalContent(config, tempDir);

    expect(result.assignments[0].status).toBe('error');
    expect(result.assignments[0].parts[0].status).toBe('error');
    expect(result.summary.error).toBe(1);
  });

  it('errors on absolute assignment paths', async () => {
    const config = makeConfig({
      publish_history: [{
        timestamp: '2026-06-01T00:00:00Z',
        commit_sha: 'abc',
        published_by: 'test',
        status: 'success',
        content_state: {},
      }],
    });
    config.assignments[0].path = '/etc';

    const result = await scanLocalContent(config, tempDir);

    expect(result.assignments[0].status).toBe('error');
  });

  it('errors when a symlink escapes the workspace even though the lexical path is inside', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
      // ws/lab-link → outside directory; config references lab-link (lexically inside)
      await fs.symlink(outside, path.join(tempDir, 'lab-link'));
      const config = makeConfig({
        publish_history: [{
          timestamp: '2026-06-01T00:00:00Z',
          commit_sha: 'abc',
          published_by: 'test',
          status: 'success',
          content_state: {},
        }],
      });
      config.assignments[0].path = 'lab-link';

      const result = await scanLocalContent(config, tempDir);

      expect(result.assignments[0].status).toBe('error');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('errors when a content directory itself is a symlink out of the workspace', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-outside-'));
    try {
      // lab1/part1/startercode exists from beforeEach — replace with escaping symlink
      await fs.rm(path.join(tempDir, 'lab1', 'part1', 'startercode'), { recursive: true });
      await fs.symlink(outside, path.join(tempDir, 'lab1', 'part1', 'startercode'));
      const config = makeConfig({
        publish_history: [{
          timestamp: '2026-06-01T00:00:00Z',
          commit_sha: 'abc',
          published_by: 'test',
          status: 'success',
          content_state: {},
        }],
      });

      const result = await scanLocalContent(config, tempDir);

      expect(result.assignments[0].parts[0].directories[0].status).toBe('error');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('errors on escaping paths even without publish history (extension consumes these paths)', async () => {
    const config = makeConfig(); // no history
    config.assignments[0].path = '../outside';

    const result = await scanLocalContent(config, tempDir);

    expect(result.assignments[0].status).toBe('error');
  });

  it('error takes precedence over pending_create/unlinked so scan problems are never hidden', async (ctx) => {
    if (process.getuid?.() === 0) { ctx.skip(); return; }
    const config = makeConfig({
      publish_history: [{
        timestamp: '2026-06-01T00:00:00Z',
        commit_sha: 'abc',
        published_by: 'test',
        status: 'success',
        content_state: {},
      }],
    });
    config.assignments[0].assignment_id = null;
    config.assignments[0].create_from_template = true;

    const dirPath = path.join(tempDir, 'lab1', 'part1', 'startercode');
    await fs.chmod(dirPath, 0o000);
    try {
      const result = await scanLocalContent(config, tempDir);

      expect(result.assignments[0].status).toBe('error');
      expect(result.summary.error).toBe(1);
      expect(result.summary.pending_create).toBe(0);
    } finally {
      await fs.chmod(dirPath, 0o755);
    }
  });

  it('errors on a zero-part assignment whose path escapes via symlink (no parts loop to catch it)', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-outside-'));
    try {
      await fs.symlink(outside, path.join(tempDir, 'lab-link'));
      const config = makeConfig({
        publish_history: [{
          timestamp: '2026-06-01T00:00:00Z',
          commit_sha: 'abc',
          published_by: 'test',
          status: 'success',
          content_state: {},
        }],
      });
      config.assignments[0].path = 'lab-link';
      config.assignments[0].parts = [];

      const result = await scanLocalContent(config, tempDir);

      expect(result.assignments[0].status).toBe('error');
      expect(result.summary.error).toBe(1);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('detectChangedDirectories refuses paths that escape the base directory (push engine)', async () => {
    await expect(detectChangedDirectories(
      '../outside',
      'part1',
      ['startercode'],
      {
        timestamp: '2026-06-01T00:00:00Z',
        commit_sha: 'abc',
        published_by: 'test',
        status: 'success',
        content_state: {},
      },
      false,
      [],
      tempDir
    )).rejects.toThrow(/escapes/);
  });

  it('detectChangedDirectories refuses escaping paths even with forceAll', async () => {
    await expect(detectChangedDirectories(
      '../outside',
      'part1',
      ['startercode'],
      undefined,
      true,
      [],
      tempDir
    )).rejects.toThrow(/escapes/);
  });

  // An incomplete pull leaves INCOMPLETE_PULL_MARKER instead of a hash. Push
  // uploads with reset:1, so uploading that directory would delete the remote
  // files the pull missed — it must be blocked, including under --force-all.
  for (const forceAll of [false, true]) {
    it(`blocks a directory marked incomplete by a pull${forceAll ? ' (even with --force-all)' : ''}`, async () => {
      const key = path.join('lab1', 'part1', 'startercode');
      const { changedDirs, blockedDirs, hashes } = await detectChangedDirectories(
        'lab1', 'part1', ['startercode'],
        {
          timestamp: '2026-06-01T00:00:00Z', commit_sha: 'abc', published_by: 'test', status: 'failed',
          content_state: { [key]: INCOMPLETE_PULL_MARKER },
        },
        forceAll, [], tempDir
      );
      expect(changedDirs).toEqual([]);
      expect(blockedDirs).toEqual([{ dir: 'startercode', reason: 'incomplete-pull' }]);
      expect(hashes).not.toHaveProperty('startercode');
    });
  }

  // A directory the push planner refused (layout-unverified) is removed
  // before the forceAll branch, like an incomplete pull, and listed after the
  // incomplete-pull blocks with its own reason.
  for (const forceAll of [false, true]) {
    it(`refused directories are blocked with their reason, after incomplete-pull${forceAll ? ' (--force-all)' : ''}`, async () => {
      const k = (d: string): string => path.join('lab1', 'part1', d);
      const refusal = { dir: 'scripts' as const, reason: 'layout-unverified' as const, check: 'mismatch' as const, detail: 'x' };
      const { changedDirs, blockedDirs, hashes } = await detectChangedDirectories(
        'lab1', 'part1', ['scripts', 'startercode', 'lib'],
        {
          timestamp: '2026-06-01T00:00:00Z', commit_sha: 'abc', published_by: 'test', status: 'success',
          content_state: { [k('scripts')]: 'f'.repeat(64), [k('startercode')]: INCOMPLETE_PULL_MARKER, [k('lib')]: 'e'.repeat(64) },
        },
        forceAll, [], tempDir,
        new Map([['scripts', refusal]]),
      );
      expect(blockedDirs).toEqual([{ dir: 'startercode', reason: 'incomplete-pull' }, refusal]);
      expect(changedDirs).toEqual(['lib']);
      expect(hashes).not.toHaveProperty('scripts');
      expect(hashes).not.toHaveProperty('startercode');
    });
  }

  it('incomplete-pull wins over a refusal for the same directory', async () => {
    const key = path.join('lab1', 'part1', 'scripts');
    const { blockedDirs } = await detectChangedDirectories(
      'lab1', 'part1', ['scripts'],
      { timestamp: 't', commit_sha: 'abc', published_by: 'test', status: 'success', content_state: { [key]: INCOMPLETE_PULL_MARKER } },
      false, [], tempDir,
      new Map([['scripts', { dir: 'scripts', reason: 'layout-unverified', check: 'zip', detail: 'y' }]]),
    );
    expect(blockedDirs).toEqual([{ dir: 'scripts', reason: 'incomplete-pull' }]);
  });

  it('a real hash (a later complete pull) unblocks the directory', async () => {
    const key = path.join('lab1', 'part1', 'startercode');
    const hash = await calculateDirectoryHash(path.join(tempDir, key), [], { workspaceRoot: tempDir });
    const { changedDirs, blockedDirs } = await detectChangedDirectories(
      'lab1', 'part1', ['startercode'],
      { timestamp: '2026-06-02T00:00:00Z', commit_sha: 'abc', published_by: 'test', status: 'success', content_state: { [key]: hash } },
      false, [], tempDir
    );
    expect(blockedDirs).toEqual([]);
    expect(changedDirs).toEqual([]);
  });

  it('status reports a directory an incomplete pull left behind as error, never synced', async () => {
    const key = path.join('lab1', 'part1', 'startercode');
    const config = {
      version: '1.0',
      vocareum: { org_id: '1', course_id: 'c1', excluded_assignments: [] },
      assignments: [{
        assignment_id: 'a1', name: 'Lab 1', path: 'lab1', create_from_template: false, settings: {},
        parts: [{ part_id: 'p1', path: 'part1', directories: ['startercode'], settings: {} }],
      }],
      publish_history: [{
        timestamp: '2026-11-09T00:00:00Z', commit_sha: 'x', published_by: 'pull-command', status: 'failed',
        content_state: { [key]: INCOMPLETE_PULL_MARKER },
      }],
    } as unknown as Config;

    const result = await scanLocalContent(config, tempDir);

    expect(result.assignments[0].status).toBe('error');
    expect(result.assignments[0].parts[0].directories[0]).toEqual({ directory: 'startercode', status: 'error' });
    expect(result.summary.synced).toBe(0);
    expect(result.summary.error).toBe(1);
  });

  it('a push-incomplete directory needs publishing (not synced, not blocked), even with unchanged files', async () => {
    const key = path.join('lab1', 'part1', 'startercode');
    const config = makeConfig({
      publish_history: [{
        timestamp: '2026-11-11T00:00:00Z', commit_sha: 'x', published_by: 'push', status: 'failed',
        content_state: { [key]: PUSH_INCOMPLETE_MARKER },
      }],
    });
    const result = await scanLocalContent(config, tempDir);
    expect(result.assignments[0].parts[0].directories[0]).toEqual({ directory: 'startercode', status: 'needs_publish' });
    const { changedDirs, blockedDirs } = await detectChangedDirectories(
      'lab1', 'part1', ['startercode'], config.publish_history![0], false, ['.gitkeep', '**/.gitkeep'], tempDir);
    expect(changedDirs).toEqual(['startercode']);
    expect(blockedDirs).toEqual([]);
  });

  it('reads content_state from the newest history entry even when it is failed', async () => {
    const key = path.join('lab1', 'part1', 'startercode');
    const hash = await calculateDirectoryHash(
      path.join(tempDir, key),
      ['.gitkeep', '**/.gitkeep'],
      { workspaceRoot: tempDir },
    );
    const config = makeConfig({
      publish_history: [
        {
          timestamp: '2026-06-02T00:00:00Z',
          commit_sha: 'def',
          published_by: 'test',
          status: 'failed',
          content_state: { [key]: hash },
        },
        {
          timestamp: '2026-06-01T00:00:00Z',
          commit_sha: 'abc',
          published_by: 'test',
          status: 'success',
          content_state: { [key]: 'stale-old-hash' },
        },
      ],
    });

    const result = await scanLocalContent(config, tempDir);

    // The failed entry's content_state is what push retries against
    expect(result.assignments[0].parts[0].directories[0].status).toBe('synced');
  });
});

describe('assertConfinedToWorkspace', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-confine-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('allows a not-yet-created directory (fresh pull import target)', async () => {
    await expect(assertConfinedToWorkspace(tempDir, 'ilt-assignment-en-us'))
      .resolves.toBeUndefined();
  });

  it('rejects a path under an in-workspace symlink that points outside (import escape)', async () => {
    // Regression: pull import used a lexical-only check, so a user-typed name
    // beneath an in-workspace symlink escaped the workspace on write.
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-outside-'));
    try {
      await fs.symlink(outside, path.join(tempDir, 'link'));

      await expect(assertConfinedToWorkspace(tempDir, path.join('link', 'asn')))
        .rejects.toThrow(/escapes the workspace/);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects lexical traversal above the workspace', async () => {
    await expect(assertConfinedToWorkspace(tempDir, path.join('..', 'escape')))
      .rejects.toThrow(/escapes the workspace/);
  });
});

describe('scanLocalContent: symlink diagnostics (#34, S13)', () => {
  let root: string;
  let outside: string;

  function config(history: boolean, dirs: Array<'startercode' | 'scripts'> = ['startercode', 'scripts']): Config {
    return {
      version: '1.0',
      vocareum: {
        org_id: '1', course_id: '2', template_assignment_ids: [], templates: [],
        api_base_url: 'https://api.vocareum.com', excluded_assignments: [],
      },
      assignments: [{
        assignment_id: 'asn-1', name: 'Lab 1', path: 'lab1', create_from_template: false, settings: {},
        parts: [{ part_id: 'part-1', path: 'part1', directories: dirs, settings: {} }],
      }],
      publish_history: history
        ? [{ timestamp: 't', commit_sha: 'c', published_by: 'u', status: 'success', content_state: {} }]
        : [],
    } as unknown as Config;
  }

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-scan-sym-'));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-scan-out-'));
    const part = path.join(root, 'lab1', 'part1');
    await fs.mkdir(path.join(part, 'startercode'), { recursive: true });
    await fs.mkdir(path.join(part, 'scripts'), { recursive: true });
    await fs.mkdir(path.join(root, 'shared'), { recursive: true });
    await fs.writeFile(path.join(root, 'shared', 'a.txt'), 'a');
    await fs.writeFile(path.join(part, 'scripts', 'run.sh'), 'x');
    // startercode follows an in-workspace link; scripts holds a link out.
    await fs.symlink(path.join(root, 'shared'), path.join(part, 'startercode', 'shared'));
    await fs.symlink(outside, path.join(part, 'scripts', 'bad'));
    await fs.writeFile(path.join(root, 'vocareum.yaml'), 'x');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  for (const history of [true, false]) {
    it(`S13 ${history ? 'with' : 'without'} history: followed link and refused directory are reported`, async () => {
      const result = await scanLocalContent(config(history), root, path.join(root, 'vocareum.yaml'));
      const dirs = result.assignments[0].parts[0].directories;
      expect(dirs.find((d) => d.directory === 'scripts')?.status).toBe('error');
      expect(dirs.find((d) => d.directory === 'startercode')?.status).toBe(history ? 'needs_publish' : 'unknown');
      const followed = result.diagnostics.filter((d) => d.code === 'symlink_followed');
      expect(followed).toHaveLength(1);
      expect(followed[0].level).toBe('warn');
      expect(followed[0].data).toMatchObject({
        assignment: 'Lab 1', part: 'part1', directory: 'startercode', path: 'shared',
      });
      // Status uploads nothing: its message says what a push would do.
      expect(followed[0].message).toContain('push would upload a copy of');
      expect(followed[0].message).toContain('if this directory is pushed');
      expect(followed[0].message).not.toContain('will receive');
      const blocked = result.diagnostics.filter((d) => d.code === 'directory_blocked');
      expect(blocked).toHaveLength(1);
      expect(blocked[0].level).toBe('error');
      expect(blocked[0].data).toEqual({
        part_id: 'part-1', directory: 'scripts', reason: 'symlink', detail: 'outside: bad',
      });
      expect(blocked[0].message).toContain('Not pushing');
    });
  }

  it('one symlink_followed per (assignment, part, directory, path), even for two parts sharing a path', async () => {
    const cfg = config(true, ['startercode']);
    cfg.assignments[0].parts.push({ ...cfg.assignments[0].parts[0], part_id: 'part-2' });
    const result = await scanLocalContent(cfg, root, path.join(root, 'vocareum.yaml'));
    expect(result.diagnostics.filter((d) => d.code === 'symlink_followed')).toHaveLength(1);
  });

  it('a part path linked outside the workspace errors each directory with outside: ., not the part as a whole', async () => {
    await fs.rm(path.join(root, 'lab1', 'part1'), { recursive: true });
    await fs.mkdir(path.join(outside, 'startercode'), { recursive: true });
    await fs.mkdir(path.join(outside, 'scripts'), { recursive: true });
    await fs.symlink(outside, path.join(root, 'lab1', 'part1'));
    const result = await scanLocalContent(config(true), root, path.join(root, 'vocareum.yaml'));
    const part = result.assignments[0].parts[0];
    expect(part.directories.map((d) => d.status)).toEqual(['error', 'error']);
    const blocked = result.diagnostics.filter((d) => d.code === 'directory_blocked');
    expect(blocked.map((d) => d.data.detail)).toEqual(['outside: .', 'outside: .']);
  });

  it('a lexically escaping part path stays a part-level error without per-directory diagnostics', async () => {
    const cfg = config(true);
    cfg.assignments[0].parts[0].path = '../../elsewhere';
    const result = await scanLocalContent(cfg, root, path.join(root, 'vocareum.yaml'));
    expect(result.assignments[0].parts[0].status).toBe('error');
    expect(result.diagnostics).toEqual([]);
  });
});
