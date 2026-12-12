import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const readDirStub = vi.hoisted(() => ({ fn: null as null | (() => Promise<Record<string, Buffer>>) }));
vi.mock('../../src/utils/upload-tree', async (orig) => {
  const actual = await orig<typeof import('../../src/utils/upload-tree')>();
  return {
    ...actual,
    readUploadTree: async (...args: Parameters<typeof actual.readUploadTree>) =>
      readDirStub.fn ? { files: await readDirStub.fn(), followed: [] } : actual.readUploadTree(...args),
    listUploadTree: async (...args: Parameters<typeof actual.listUploadTree>) =>
      readDirStub.fn
        ? { entries: Object.keys(await readDirStub.fn()).map((key) => ({ key, absPath: key })), followed: [] }
        : actual.listUploadTree(...args),
  };
});

import { checkHiddenFiles, guardDirectoryForHidden, hiddenOutcomeBlock, uploadMapPaths } from '../../src/core/hidden-guard';
import type { RemoteRead } from '../../src/core/layout-verification';

const dirs: string[] = [];
async function mk(files: Record<string, string | { link: string }>): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-'));
  dirs.push(d);
  for (const [rel, v] of Object.entries(files)) {
    const p = path.join(d, rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    if (typeof v === 'string') { await fs.writeFile(p, v); }
    else { await fs.symlink(v.link, p); }
  }
  return d;
}
const remote = (...names: string[]): RemoteRead => ({
  ok: true,
  files: Object.fromEntries(names.map((n) => [n, Buffer.from('x')])),
});

afterEach(async () => {
  readDirStub.fn = null;
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('hidden guard core', () => {
  it('H3: remote .env and local regular .env -> ok', async () => {
    const d = await mk({ '.env': 'a' });
    expect(await checkHiddenFiles({ remote: remote('.env'), dirAbs: d, pushExcludePatterns: [] }))
      .toEqual({ ok: true });
  });

  it('H3w: upload-map keys with backslashes are normalised', async () => {
    readDirStub.fn = async () => ({ 'sub\\.n': Buffer.from('x') });
    expect(await checkHiddenFiles({ remote: remote('sub/.n'), dirAbs: '/nope', pushExcludePatterns: [] }))
      .toEqual({ ok: true });
  });

  it('H4: local .env is a symlink, remote .env -> refused symlink dot-key, no map (spec R7)', async () => {
    const d = await mk({ 'real.txt': 'a', '.env': { link: 'real.txt' } });
    const r = await checkHiddenFiles({ remote: remote('.env'), dirAbs: d, pushExcludePatterns: [] });
    expect(r).toEqual({ ok: false, reason: 'symlink', refusal: { case: 'dot-key', path: '.env' } });
  });

  it('uploadMapPaths: a followed link\'s key is in the map; a refused walk returns no set (spec R7)', async () => {
    const d = await mk({ 'real.txt': 'a', 'sub/alias.txt': { link: '../real.txt' } });
    expect(await uploadMapPaths(d, [], { workspaceRoot: d }))
      .toEqual({ paths: new Set(['real.txt', 'sub/alias.txt']) });
    await fs.symlink('missing', path.join(d, 'broken'));
    expect(await uploadMapPaths(d, [], { workspaceRoot: d }))
      .toEqual({ refusal: { case: 'broken', path: 'broken' } });
  });

  it('H5: remote sub/.n, local sub/a only', async () => {
    const d = await mk({ 'sub/a': 'a' });
    const r = await checkHiddenFiles({ remote: remote('sub/a', 'sub/.n'), dirAbs: d, pushExcludePatterns: [] });
    expect(r).toMatchObject({ ok: false, reason: 'hidden-files', paths: ['sub/.n'] });
  });

  it('H6: remote old/.x, no local old/', async () => {
    const d = await mk({ 'a.txt': 'a' });
    const r = await checkHiddenFiles({ remote: remote('old/.x'), dirAbs: d, pushExcludePatterns: [] });
    expect(r).toMatchObject({ ok: false, reason: 'hidden-files', paths: ['old/.x'] });
  });

  it('remote sub/.n where local sub is a file -> hidden-files', async () => {
    const d = await mk({ sub: 'file' });
    const r = await checkHiddenFiles({ remote: remote('sub/.n'), dirAbs: d, pushExcludePatterns: [] });
    expect(r).toMatchObject({ ok: false, reason: 'hidden-files', paths: ['sub/.n'] });
  });

  it('H13b-core: local .gitkeep push-excluded, remote .gitkeep -> hidden-files', async () => {
    const d = await mk({ '.gitkeep': '' });
    const r = await checkHiddenFiles({ remote: remote('.gitkeep'), dirAbs: d, pushExcludePatterns: ['.gitkeep'] });
    expect(r).toMatchObject({ ok: false, reason: 'hidden-files', paths: ['.gitkeep'] });
  });

  it('collapses .git trees and caps paths at 20 with full count', async () => {
    const d = await mk({ 'a.txt': 'a' });
    const c = await checkHiddenFiles({
      remote: remote('.git/HEAD', '.git/objects/ab/cd'),
      dirAbs: d, pushExcludePatterns: [],
    });
    expect(c).toMatchObject({ paths: ['.git/'], count: 1 });
    const many = Array.from({ length: 25 }, (_, i) => `.f${String(i).padStart(2, '0')}`);
    const r = await checkHiddenFiles({ remote: remote(...many), dirAbs: d, pushExcludePatterns: [] });
    expect(r).toMatchObject({ ok: false, reason: 'hidden-files', count: 25 });
    if (!r.ok && r.reason === 'hidden-files') { expect(r.paths).toHaveLength(20); }
  });

  it('guardDirectoryForHidden: a refused walk is a symlink verdict, Vocareum is not read, and it maps to a symlink block', async () => {
    const ws = await mk({ 'vocareum.yaml': 'x', 'lab/p/startercode/a.py': '1', 'lab/p/startercode/cfg': { link: '../../../vocareum.yaml' } });
    const read = vi.fn();
    const outcome = await guardDirectoryForHidden({
      baseDir: ws, key: path.join('lab', 'p', 'startercode'), pushExcludePatterns: [], read,
      configPath: path.join(ws, 'vocareum.yaml'), assignmentPath: 'lab',
    });
    expect(outcome).toEqual({ ok: false, reason: 'symlink', refusal: { case: 'config-file', path: 'cfg' } });
    expect(read).not.toHaveBeenCalled();
    if (outcome.ok) { throw new Error('unreachable'); }
    expect(hiddenOutcomeBlock('startercode', outcome))
      .toEqual({ dir: 'startercode', reason: 'symlink', detail: 'config-file: cfg' });
  });

  it('remote ok:false or unproven -> hidden-check-incomplete', async () => {
    const bad: RemoteRead = { ok: false, check: 'zip', reason: 'zip failed' };
    expect(await checkHiddenFiles({ remote: bad, dirAbs: '/x', pushExcludePatterns: [] }))
      .toEqual({ ok: false, reason: 'hidden-check-incomplete', detail: 'zip failed' });
    const u = await checkHiddenFiles({ remote: 'unproven', dirAbs: '/x', pushExcludePatterns: [] });
    expect(u).toMatchObject({ ok: false, reason: 'hidden-check-incomplete' });
  });
});
