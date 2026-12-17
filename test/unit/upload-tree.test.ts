/**
 * The follow-aware upload walker (#34, spec R1–R3). Trees are real, built
 * under a temp workspace that is deliberately not realpath'd: on macOS
 * os.tmpdir() sits under the /var -> /private/var link, which the walker must
 * not mistake for a followed link (Review Focus 4).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Dirent } from 'fs';
import { promises as fs } from 'fs';
import { createHash } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import {
  listUploadTree,
  readUploadTree,
  hashUploadTree,
  resolveFollowableLink,
  toPosixRelative,
  DEFAULT_FOLLOW_LIMITS,
  SymlinkRefusedError,
  type FollowOptions,
} from '../../src/utils/upload-tree';
import { calculateDirectoryHash, hashFileMap } from '../../src/utils/files';

let ws: string;
let follow: FollowOptions;

beforeEach(async () => {
  ws = await fs.mkdtemp(path.join(os.tmpdir(), 'ut-'));
  follow = { workspaceRoot: ws };
});
afterEach(async () => {
  await fs.rm(ws, { recursive: true, force: true });
});

const abs = (rel: string): string => path.join(ws, ...rel.split('/'));
async function put(rel: string, content: string | Buffer = rel): Promise<void> {
  await fs.mkdir(path.dirname(abs(rel)), { recursive: true });
  await fs.writeFile(abs(rel), content);
}
async function link(rel: string, target: string): Promise<void> {
  await fs.mkdir(path.dirname(abs(rel)), { recursive: true });
  await fs.symlink(target, abs(rel));
}
const SC = 'a1/p/startercode';

describe('listUploadTree / readUploadTree', () => {
  it('S1: file link inside the workspace is followed', async () => {
    await put('a1/p/shared/data.csv', 'shared bytes');
    await put(`${SC}/main.py`, 'print(1)');
    await link(`${SC}/data.csv`, '../shared/data.csv');

    const read = await readUploadTree(abs(SC), [], follow);
    expect(read.refusal).toBeUndefined();
    expect(Object.keys(read.files).sort()).toEqual(['data.csv', 'main.py']);
    expect(read.files['data.csv'].toString()).toBe('shared bytes');
    expect(read.followed).toEqual([{ path: 'data.csv', target: 'a1/p/shared/data.csv' }]);
  });

  it('S1: the target is relative to the workspace, the path to the synced directory', async () => {
    await put('shared/data.csv', 'shared bytes');
    await link(`${SC}/data.csv`, '../../../shared/data.csv');
    const listing = await listUploadTree(abs(SC), [], follow);
    expect(listing.followed).toEqual([{ path: 'data.csv', target: 'shared/data.csv' }]);
  });

  it('S2: directory link contributes its subtree once', async () => {
    await put('shared/data/a.csv', 'A');
    await put('shared/data/b/c.csv', 'C');
    await link(`${SC}/data`, '../../../shared/data');

    const read = await readUploadTree(abs(SC), [], follow);
    expect(read.refusal).toBeUndefined();
    expect(Object.keys(read.files).sort()).toEqual(['data/a.csv', 'data/b/c.csv']);
    expect(read.files['data/b/c.csv'].toString()).toBe('C');
    expect(read.followed).toEqual([{ path: 'data', target: 'shared/data' }]);
  });

  it('S3: link outside the workspace, direct and via a two-hop chain', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'ut-out-'));
    try {
      await fs.writeFile(path.join(outside, 'id_rsa'), 'secret');
      await link(`${SC}/key`, path.join(outside, 'id_rsa'));
      const direct = await readUploadTree(abs(SC), [], follow);
      expect(direct.refusal).toEqual({ case: 'outside', path: 'key' });
      expect(direct.files).toEqual({});

      await fs.rm(abs(`${SC}/key`));
      // hop 1 stays inside the workspace, hop 2 leaves it.
      await link('hop', path.join(outside, 'id_rsa'));
      await link(`${SC}/key`, '../../../hop');
      const chained = await listUploadTree(abs(SC), [], follow);
      expect(chained.refusal).toEqual({ case: 'outside', path: 'key' });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('S4: dot target, config file, dot entry under a followed dir, dot-named link', async () => {
    await put('.env', 'TOKEN=secret');
    await put('vocareum.yaml', 'vocareum: {}');
    await put('shared/x.csv', 'x');
    await put('shared/.env', 'TOKEN=secret');
    await put('elsewhere/x', 'plain');

    const run = async (): Promise<Awaited<ReturnType<typeof readUploadTree>>> => readUploadTree(abs(SC), [], follow);

    await link(`${SC}/env`, '../../../.env');
    let read = await run();
    expect(read.refusal).toEqual({ case: 'dot-target', path: 'env' });
    expect(read.files).toEqual({});
    await fs.rm(abs(`${SC}/env`));

    await link(`${SC}/cfg`, '../../../vocareum.yaml');
    read = await run();
    expect(read.refusal).toEqual({ case: 'config-file', path: 'cfg' });
    await fs.rm(abs(`${SC}/cfg`));

    await link(`${SC}/data`, '../../../shared');
    read = await run();
    expect(read.refusal).toEqual({ case: 'dot-key', path: 'data/.env' });
    expect(read.files).toEqual({});
    await fs.rm(abs(`${SC}/data`));

    await link(`${SC}/.env`, '../../../elsewhere/x');
    read = await run();
    expect(read.refusal).toEqual({ case: 'dot-key', path: '.env' });
  });

  it('S4 (ruling 3): the config file reached through a followed directory link', async () => {
    await put('conf/vocareum.yaml', 'vocareum: {}');
    await put('conf/readme.txt', 'r');
    await link(`${SC}/conf`, '../../../conf');
    const listing = await listUploadTree(abs(SC), [], { workspaceRoot: ws, configPath: abs('conf/vocareum.yaml') });
    expect(listing.refusal).toEqual({ case: 'config-file', path: 'conf/vocareum.yaml' });
  });

  it('#11: a plain config file in a synced directory (no link) is config-in-directory', async () => {
    await put(`${SC}/vocareum.yaml`, 'vocareum: {}');
    await put(`${SC}/main.py`);
    const listing = await listUploadTree(abs(SC), [], { workspaceRoot: abs(SC), configPath: abs(`${SC}/vocareum.yaml`) });
    expect(listing.refusal).toEqual({ case: 'config-in-directory', path: 'vocareum.yaml' });
  });

  it('S5: broken, self, ., workspace root, three-folder cycle', { timeout: 5000 }, async () => {
    await put(`${SC}/main.py`);
    const run = async (): Promise<Awaited<ReturnType<typeof listUploadTree>>> => listUploadTree(abs(SC), [], follow);

    await link(`${SC}/gone`, 'nowhere');
    expect((await run()).refusal).toEqual({ case: 'broken', path: 'gone' });
    await fs.rm(abs(`${SC}/gone`));

    await link(`${SC}/loop`, 'loop');
    expect((await run()).refusal).toEqual({ case: 'loop', path: 'loop' });
    await fs.rm(abs(`${SC}/loop`));

    await link(`${SC}/up`, '.');
    expect((await run()).refusal).toEqual({ case: 'loop', path: 'up' });
    await fs.rm(abs(`${SC}/up`));

    await link(`${SC}/root`, '../../..');
    expect((await run()).refusal).toEqual({ case: 'loop', path: 'root' });
    await fs.rm(abs(`${SC}/root`));

    // a -> x, x/y -> ../z, z/back -> ../a
    await put(`${SC}/x/file.txt`);
    await put(`${SC}/z/file.txt`);
    await link(`${SC}/a`, 'x');
    await link(`${SC}/x/y`, '../z');
    await link(`${SC}/z/back`, '../a');
    const cycle = await run();
    expect(cycle.refusal?.case).toBe('loop');
  });

  it('S15: root is a link', async () => {
    await put('a1/shared/sc/main.py', 'm');
    await fs.mkdir(abs('a1/p'), { recursive: true });
    await link(SC, '../shared/sc');
    const listing = await listUploadTree(abs(SC), [], follow);
    expect(listing.refusal).toBeUndefined();
    expect(listing.entries.map((e) => e.key)).toEqual(['main.py']);
    expect(listing.followed).toEqual([{ path: '.', target: 'a1/shared/sc' }]);

    await fs.rm(abs(SC));
    await put('a1/.hidden/sc/main.py');
    await link(SC, '../.hidden/sc');
    expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'dot-target', path: '.' });

    await fs.rm(abs(SC));
    await put('a1/file.txt');
    await link(SC, '../file.txt');
    expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'not-a-directory', path: '.' });

    await fs.rm(abs(SC));
    await link(SC, '../missing');
    expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'broken', path: '.' });
    await expect(calculateDirectoryHash(abs(SC), [], follow)).rejects.toBeInstanceOf(SymlinkRefusedError);
  });

  it('D7: a dot file under a top-level-linked synced dir is dot-key; an exclude pattern clears it', async () => {
    await put('a1/shared/sc/.env', 'TOKEN=secret');
    await put('a1/shared/sc/main.py', 'm');
    await fs.mkdir(abs('a1/p'), { recursive: true });
    await link(SC, '../shared/sc');
    const listing = await listUploadTree(abs(SC), [], follow);
    expect(listing.refusal).toEqual({ case: 'dot-key', path: '.env' });
    const read = await readUploadTree(abs(SC), [], follow);
    expect(read.files).toEqual({});

    const cleared = await listUploadTree(abs(SC), ['.env'], follow);
    expect(cleared.refusal).toBeUndefined();
    expect(cleared.entries.map((e) => e.key)).toEqual(['main.py']);
  });

  it('D7: a .git tree under a top-level-linked synced dir is dot-key', async () => {
    await put('a1/shared/sc/.git/config', '[core]');
    await put('a1/shared/sc/main.py', 'm');
    await fs.mkdir(abs('a1/p'), { recursive: true });
    await link(SC, '../shared/sc');
    expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'dot-key', path: '.git' });
  });

  it('D7: a dot file under a synced dir under a linked part path is dot-key', async () => {
    await put('a1/real-p/startercode/.gitignore', '*.log');
    await put('a1/real-p/startercode/main.py', 'm');
    await link('a1/p', 'real-p');
    const listing = await listUploadTree(abs(SC), [], follow);
    expect(listing.refusal).toEqual({ case: 'dot-key', path: '.gitignore' });
  });

  it('D7: an empty dot-named folder under a link refuses dot-key (linked root and nested link)', async () => {
    await put('a1/shared/sc/main.py', 'm');
    await fs.mkdir(abs('a1/shared/sc/.private'), { recursive: true });
    await fs.mkdir(abs('a1/p'), { recursive: true });
    await link(SC, '../shared/sc');
    expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'dot-key', path: '.private' });
    expect((await listUploadTree(abs(SC), ['.private'], follow)).refusal).toBeUndefined();

    await fs.rm(abs(SC));
    await put(`${SC}/main.py`);
    await put('shared/data/x.csv');
    await fs.mkdir(abs('shared/data/.cache'), { recursive: true });
    await link(`${SC}/data`, '../../../shared/data');
    expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'dot-key', path: 'data/.cache' });
    // A plain dot folder not reached through a link stays allowed.
    await fs.rm(abs(`${SC}/data`));
    await fs.mkdir(abs(`${SC}/.local`), { recursive: true });
    expect((await listUploadTree(abs(SC), [], follow)).refusal).toBeUndefined();
  });

  it('D7: the link budget applies under a top-level-linked synced dir', async () => {
    await put('a1/shared/sc/a.bin', Buffer.alloc(40));
    await put('a1/shared/sc/b.bin', Buffer.alloc(40));
    await fs.mkdir(abs('a1/p'), { recursive: true });
    await link(SC, '../shared/sc');
    const limits = { maxFiles: 1000, maxBytes: 50 };
    expect((await listUploadTree(abs(SC), [], { workspaceRoot: ws, limits })).refusal).toEqual({ case: 'too-large', path: '.' });
    expect((await listUploadTree(abs(SC), [], { workspaceRoot: ws, limits: { maxFiles: 1, maxBytes: 2 ** 31 } })).refusal)
      .toEqual({ case: 'too-large', path: '.' });
  });

  it('R6: a linked synced dir with no dot entries hashes as the plain directory did', async () => {
    await put('a1/shared/sc/main.py', 'm');
    await put('a1/shared/sc/sub/data.csv', 'd');
    await fs.mkdir(abs('a1/p'), { recursive: true });
    await link(SC, '../shared/sc');
    const linked = await calculateDirectoryHash(abs(SC), [], follow);
    expect(linked).toBe(await calculateDirectoryHash(abs('a1/shared/sc'), [], follow));
    expect(linked).toBe(hashFileMap((await readUploadTree(abs(SC), [], follow)).files));
  });

  it('S15: a nested link inside a linked root that brings in a dot entry is still dot-key', async () => {
    await put('a1/shared/sc/main.py', 'm');
    await put('shared/data/x.csv');
    await put('shared/data/.env', 'TOKEN=secret');
    await fs.mkdir(abs('a1/p'), { recursive: true });
    await link(SC, '../shared/sc');
    await link('a1/shared/sc/data', '../../../shared/data');
    const listing = await listUploadTree(abs(SC), [], follow);
    expect(listing.refusal).toEqual({ case: 'dot-key', path: 'data/.env' });
  });

  it('I2: the config file is refused under a synced directory that is itself a link; its dot files are dot-key (D7)', async () => {
    await put('cfg/vocareum.yaml', 'vocareum: {}');
    await put('cfg/a.txt', 'a');
    await fs.mkdir(abs('a1/p'), { recursive: true });
    await link(SC, '../../cfg');
    const opts = { workspaceRoot: ws, configPath: abs('cfg/vocareum.yaml') };
    const listing = await listUploadTree(abs(SC), [], opts);
    expect(listing.refusal).toEqual({ case: 'config-file', path: 'vocareum.yaml' });
    const read = await readUploadTree(abs(SC), [], opts);
    expect(read.files).toEqual({});

    // Without the config file, a dot file in the linked root is refused (D7).
    await fs.rm(abs('cfg/vocareum.yaml'));
    await put('cfg/.env', 'TOKEN=secret');
    const kept = await listUploadTree(abs(SC), [], opts);
    expect(kept.refusal).toEqual({ case: 'dot-key', path: '.env' });
  });

  it('S15: a synced directory under a linked assignment path is judged as a link', async () => {
    await put('real-a1/p/startercode/main.py');
    await link('a1', 'real-a1');
    const listing = await listUploadTree(abs(SC), [], follow);
    expect(listing.refusal).toBeUndefined();
    expect(listing.followed).toEqual([{ path: '.', target: 'real-a1/p/startercode' }]);
    expect(listing.entries.map((e) => e.key)).toEqual(['main.py']);
  });

  it('#8: a looping part or assignment path refuses the directory as loop instead of throwing', async () => {
    await fs.mkdir(abs('a1'), { recursive: true });
    await link('a1/p', 'p');
    expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'loop', path: '.' });
    await expect(calculateDirectoryHash(abs(SC), [], follow)).rejects.toBeInstanceOf(SymlinkRefusedError);

    await fs.rm(abs('a1'), { recursive: true });
    await link('a1', 'a1');
    expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'loop', path: '.' });
  });

  it('a missing root is an empty listing', async () => {
    const listing = await listUploadTree(abs('nope/startercode'), [], follow);
    expect(listing).toEqual({ entries: [], followed: [] });
  });

  it('S15: a missing root under a part path linked out of the workspace is refused outside', async () => {
    const out = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'upload-tree-out-')));
    try {
      await link('a1/p', out);
      const listing = await listUploadTree(abs('a1/p/scripts'), [], follow);
      expect(listing.refusal).toEqual({ case: 'outside', path: '.' });
      expect(listing.entries).toEqual([]);
    } finally {
      await fs.rm(out, { recursive: true, force: true });
    }
  });

  it('S16: excluded dot entry under a followed dir clears dot-key', async () => {
    await put('shared/data/x.csv');
    await put('shared/data/.ipynb_checkpoints/x-checkpoint.csv');
    await link(`${SC}/data`, '../../../shared/data');
    expect((await listUploadTree(abs(SC), [], follow)).refusal)
      .toEqual({ case: 'dot-key', path: 'data/.ipynb_checkpoints' });
    const listing = await listUploadTree(abs(SC), ['data/.ipynb_checkpoints/**'], follow);
    expect(listing.refusal).toBeUndefined();
    expect(listing.entries.map((e) => e.key)).toEqual(['data/x.csv']);
  });

  it('S17: alias web of 15 levels × 2 links refuses too-large', { timeout: 10000 }, async () => {
    // level i holds one file and two links to level i+1: 2^15 paths, no cycle.
    for (let i = 0; i <= 15; i++) { await put(`web/l${i}/f.txt`, 'x'); }
    for (let i = 0; i < 15; i++) {
      await link(`web/l${i}/a`, `../l${i + 1}`);
      await link(`web/l${i}/b`, `../l${i + 1}`);
    }
    await link(`${SC}/web`, '../../../web/l0');
    const started = Date.now();
    const listing = await listUploadTree(abs(SC), [], { workspaceRoot: ws, limits: { maxFiles: 1000, maxBytes: 2 ** 31 } });
    expect(listing.refusal).toEqual({ case: 'too-large', path: 'web' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('S17: the default limits are 20,000 files and 2 GiB', () => {
    expect(DEFAULT_FOLLOW_LIMITS).toEqual({ maxFiles: 20_000, maxBytes: 2 * 1024 ** 3 });
  });

  it('S17: the byte budget counts only bytes reached through links', async () => {
    await put(`${SC}/big.bin`, Buffer.alloc(64));
    await put('shared/a.bin', Buffer.alloc(40));
    await link(`${SC}/a`, '../../../shared/a.bin');
    const limits = { maxFiles: 1000, maxBytes: 50 };
    expect((await listUploadTree(abs(SC), [], { workspaceRoot: ws, limits })).refusal).toBeUndefined();
    await link(`${SC}/b`, '../../../shared/a.bin');
    expect((await listUploadTree(abs(SC), [], { workspaceRoot: ws, limits })).refusal).toEqual({ case: 'too-large', path: 'b' });
  });

  it('S20: backslash-relative dot path is refused', () => {
    expect(toPosixRelative('sub\\.env')).toBe('sub/.env');
  });

  describe('#7: a nested directory whose real path differs from its place is judged as a link', () => {
    /** Make every symlink to a directory report as a plain directory, as a junction may on Windows. */
    function disguiseLinks(): () => void {
      const original = fs.readdir.bind(fs);
      const spy = vi.spyOn(fs, 'readdir').mockImplementation((async (p: string, opts?: unknown) => {
        const entries = await (original as (p: string, o?: unknown) => Promise<Dirent[]>)(p, opts);
        if (typeof opts !== 'object' || opts === null || !(opts as { withFileTypes?: boolean }).withFileTypes) { return entries; }
        return Promise.all(entries.map(async (d) => {
          if (!d.isSymbolicLink()) { return d; }
          const isDir = await fs.stat(path.join(p, d.name)).then((st) => st.isDirectory(), () => false);
          if (!isDir) { return d; }
          return Object.assign(Object.create(Object.getPrototypeOf(d) as object) as Dirent, d, {
            isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false,
          });
        }));
      }) as unknown as typeof fs.readdir);
      return () => spy.mockRestore();
    }

    it('POSIX symlink: behaviour unchanged (followed, reported)', async () => {
      await put('shared/data/a.csv', 'A');
      await put(`${SC}/main.py`);
      await link(`${SC}/data`, '../../../shared/data');
      const listing = await listUploadTree(abs(SC), [], follow);
      expect(listing.refusal).toBeUndefined();
      expect(listing.followed).toEqual([{ path: 'data', target: 'shared/data' }]);
      expect(listing.entries.map((e) => e.key).sort()).toEqual(['data/a.csv', 'main.py']);
    });

    it('a link that reports as a plain directory is still followed and reported', async () => {
      await put('shared/data/a.csv', 'A');
      await put(`${SC}/main.py`);
      await link(`${SC}/data`, '../../../shared/data');
      const restore = disguiseLinks();
      try {
        const listing = await listUploadTree(abs(SC), [], follow);
        expect(listing.refusal).toBeUndefined();
        expect(listing.followed).toEqual([{ path: 'data', target: 'shared/data' }]);
      } finally { restore(); }
    });

    it('a link that reports as a plain directory into a dot path or outside is refused', async () => {
      await put('.secret/a.txt');
      await link(`${SC}/s`, '../../../.secret');
      const restore = disguiseLinks();
      try {
        expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'dot-target', path: 's' });
      } finally { restore(); }

      await fs.rm(abs(`${SC}/s`));
      const out = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'upload-tree-out-')));
      try {
        await put(`${SC}/x.txt`);
        await fs.writeFile(path.join(out, 'secret.txt'), 'secret');
        await link(`${SC}/o`, out);
        const restore2 = disguiseLinks();
        try {
          expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'outside', path: 'o' });
        } finally { restore2(); }
      } finally {
        await fs.rm(out, { recursive: true, force: true });
      }
    });
  });

  it.skipIf(process.platform !== 'win32')('S20: a junction is followed or refused like a symlink', async () => {
    await put('shared/data/a.csv', 'A');
    await fs.mkdir(abs(SC), { recursive: true });
    await fs.symlink(abs('shared/data'), abs(`${SC}/data`), 'junction');
    const listing = await listUploadTree(abs(SC), [], follow);
    expect(listing.refusal).toBeUndefined();
    expect(listing.followed).toEqual([{ path: 'data', target: 'shared/data' }]);

    await put('.secret/a.txt');
    await fs.symlink(abs('.secret'), abs(`${SC}/s`), 'junction');
    expect((await listUploadTree(abs(SC), [], follow)).refusal).toEqual({ case: 'dot-target', path: 's' });
  });

  it('S21: excluded link is neither followed nor reported', async () => {
    await put(`${SC}/main.py`);
    await put('shared/data/a.csv');
    await link(`${SC}/data`, '../../../shared/data');
    let listing = await listUploadTree(abs(SC), ['data'], follow);
    expect(listing).toEqual({ entries: [expect.objectContaining({ key: 'main.py' })], followed: [] });

    await fs.rm(abs(`${SC}/data`));
    await link(`${SC}/data`, 'broken-target');
    listing = await listUploadTree(abs(SC), ['data'], follow);
    expect(listing.refusal).toBeUndefined();
    expect(listing.followed).toEqual([]);
  });

  it('Review Focus 2: 30,000 regular files and no links is not too-large', { timeout: 60000 }, async () => {
    const dir = abs(SC);
    for (let b = 0; b < 30; b++) { await fs.mkdir(path.join(dir, `d${b}`), { recursive: true }); }
    for (let start = 0; start < 30_000; start += 1000) {
      await Promise.all(Array.from({ length: 1000 }, (_, i) => {
        const n = start + i;
        return fs.writeFile(path.join(dir, `d${n % 30}`, `f${n}.txt`), '');
      }));
    }
    const listing = await listUploadTree(dir, [], follow);
    expect(listing.refusal).toBeUndefined();
    expect(listing.entries).toHaveLength(30_000);
  });

  it('Review Focus 3: link inside an ordinary dot folder is dot-key; plain dot files still listed', async () => {
    await put(`${SC}/.config/settings.json`, '{}');
    await put(`${SC}/.gitignore`, '*.log');
    let listing = await listUploadTree(abs(SC), [], follow);
    expect(listing.refusal).toBeUndefined();
    expect(listing.entries.map((e) => e.key).sort()).toEqual(['.config/settings.json', '.gitignore']);

    await put('shared/x.txt');
    await link(`${SC}/.config/link`, '../../../../shared/x.txt');
    listing = await listUploadTree(abs(SC), [], follow);
    expect(listing.refusal).toEqual({ case: 'dot-key', path: '.config/link' });
  });

  it('assignment under a dot folder may link within itself', async () => {
    await put('.course/a1/p/shared/x', 'x');
    await link('.course/a1/p/startercode/x', '../shared/x');
    const sc = abs('.course/a1/p/startercode');
    const listing = await listUploadTree(sc, [], { workspaceRoot: ws, assignmentPath: '.course/a1' });
    expect(listing.refusal).toBeUndefined();
    expect(listing.followed).toEqual([{ path: 'x', target: '.course/a1/p/shared/x' }]);
    // Without the assignment path, the same target is dot-named.
    expect((await listUploadTree(sc, [], follow)).refusal).toEqual({ case: 'dot-target', path: 'x' });
  });
});

describe('hashUploadTree', () => {
  it('G3: hashUploadTree equals hashFileMap(readUploadTree(...).files)', async () => {
    await put('a1/p/shared/data.csv', 'shared bytes');
    await put('shared/data/a.csv', 'A');
    await put('shared/data/b/c.csv', 'C');
    await put(`${SC}/main.py`, 'print(1)');
    await link(`${SC}/data.csv`, '../shared/data.csv');
    await link(`${SC}/data`, '../../../shared/data');

    const hashed = await hashUploadTree(abs(SC), [], follow);
    const read = await readUploadTree(abs(SC), [], follow);
    expect(hashed.refusal).toBeUndefined();
    expect(hashed.hash).toBe(hashFileMap(read.files));
    expect(hashed.followed).toHaveLength(2);
    expect(await calculateDirectoryHash(abs(SC), [], follow)).toBe(hashed.hash);
  });

  it('G3: a tree without links hashes as calculateDirectoryHash did before #34', async () => {
    await put(`${SC}/a.txt`, 'alpha');
    await put(`${SC}/sub/b.txt`, 'beta');
    await put(`${SC}/skip.tmp`, 'excluded');
    // Today's algorithm, pinned: sorted `relativePath:sha256` joined by ':'.
    const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
    const pinned = sha([`a.txt:${sha('alpha')}`, `${path.join('sub', 'b.txt')}:${sha('beta')}`].sort().join(':'));
    expect(await calculateDirectoryHash(abs(SC), ['*.tmp'], follow)).toBe(pinned);
    expect((await hashUploadTree(abs(SC), ['*.tmp'], follow)).hash).toBe(pinned);
  });

  it('a missing directory hashes as the empty digest', async () => {
    const empty = createHash('sha256').update('empty').digest('hex');
    expect(await calculateDirectoryHash(abs('nope'), [], follow)).toBe(empty);
  });

  it('calculateDirectoryHash throws SymlinkRefusedError carrying the refusal', async () => {
    await link(`${SC}/gone`, 'nowhere');
    const err = await calculateDirectoryHash(abs(SC), [], follow).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SymlinkRefusedError);
    expect((err as SymlinkRefusedError).refusal).toEqual({ case: 'broken', path: 'gone' });
  });
});

describe('resolveFollowableLink', () => {
  it('answers the real target and its workspace-relative path, or the refusal case', async () => {
    await put('shared/x.txt');
    await link('l1', 'shared/x.txt');
    await link('l2', 'nowhere');
    const ok = await resolveFollowableLink(abs('l1'), follow);
    expect(ok).toEqual({ ok: true, targetAbs: await fs.realpath(abs('shared/x.txt')), target: 'shared/x.txt' });
    expect(await resolveFollowableLink(abs('l2'), follow)).toEqual({ ok: false, case: 'broken' });
  });
});
