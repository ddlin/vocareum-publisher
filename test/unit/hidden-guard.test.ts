import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const readDirStub = vi.hoisted(() => ({ fn: null as null | (() => Promise<Record<string, Buffer>>) }));
vi.mock('../../src/utils/files', async (orig) => {
  const actual = await orig<typeof import('../../src/utils/files')>();
  return {
    ...actual,
    readDirectory: (d: string, e: string[]) =>
      readDirStub.fn ? readDirStub.fn() : actual.readDirectory(d, e),
  };
});

import { checkHiddenFiles } from '../../src/core/hidden-guard';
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

  it('H3w: readDirectory keys with backslashes are normalised', async () => {
    readDirStub.fn = async () => ({ 'sub\\.n': Buffer.from('x') });
    expect(await checkHiddenFiles({ remote: remote('sub/.n'), dirAbs: '/nope', pushExcludePatterns: [] }))
      .toEqual({ ok: true });
  });

  it('H4: local .env is a symlink, remote .env -> hidden-files', async () => {
    const d = await mk({ 'real.txt': 'a', '.env': { link: 'real.txt' } });
    const r = await checkHiddenFiles({ remote: remote('.env'), dirAbs: d, pushExcludePatterns: [] });
    expect(r).toEqual({ ok: false, reason: 'hidden-files', paths: ['.env'], count: 1, copyable: true });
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

  it('remote ok:false or unproven -> hidden-check-incomplete', async () => {
    const bad: RemoteRead = { ok: false, check: 'zip', reason: 'zip failed' };
    expect(await checkHiddenFiles({ remote: bad, dirAbs: '/x', pushExcludePatterns: [] }))
      .toEqual({ ok: false, reason: 'hidden-check-incomplete', detail: 'zip failed' });
    const u = await checkHiddenFiles({ remote: 'unproven', dirAbs: '/x', pushExcludePatterns: [] });
    expect(u).toMatchObject({ ok: false, reason: 'hidden-check-incomplete' });
  });
});
