import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import { createHash } from 'crypto';
import * as path from 'path';
import * as os from 'os';
import { calculateDirectoryHash, hashFileMap, readDirectory } from '../../src/utils/files';

describe('hashFileMap', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hashmap-')); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('equals calculateDirectoryHash on a nested tree', async () => {
    await fs.mkdir(path.join(dir, 'sub', 'deeper'), { recursive: true });
    await fs.writeFile(path.join(dir, 'a.txt'), 'alpha');
    await fs.writeFile(path.join(dir, 'sub', 'b.bin'), Buffer.from([0, 255, 1, 128]));
    await fs.writeFile(path.join(dir, 'sub', 'deeper', 'c.txt'), 'one\r\ntwo\r\n');
    await fs.writeFile(path.join(dir, 'é-ñame.txt'), 'unicode');
    const expected = await calculateDirectoryHash(dir, [], { workspaceRoot: dir });
    const map = await readDirectory(dir);
    expect(hashFileMap(map)).toBe(expected);
    const slashKeys = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.split(path.sep).join('/'), v]));
    expect(hashFileMap(slashKeys)).toBe(expected);
  });

  it('of {} is the empty digest', () => {
    expect(hashFileMap({})).toBe(createHash('sha256').update('empty').digest('hex'));
  });
});
