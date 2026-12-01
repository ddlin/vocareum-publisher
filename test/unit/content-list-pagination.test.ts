/**
 * Directory listings are paged: at most 100 names per request, sorted, with a
 * 0-based `page` parameter (no `page` = page 0; `per_page`/`limit` ignored).
 * Probed on course 215500, 2026-11-11 — a 115-entry directory answered 100
 * names, then 15 on page=1, then none.
 *
 * Reading only page 0 silently dropped every name after the 100th: pull lost
 * the files, drift detection read them as remote deletions, and a `reset: 1`
 * push then deleted them from Vocareum. The fake API here pages exactly like
 * the real one, so each scenario is a directory of a given size.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { downloadContent, listFiles, type DownloadFailure } from '../../src/api/content';
import { APIError, type VocareumClient } from '../../src/api/client';
import type { ServiceEvent } from '../../src/core/services/event-sink';

vi.mock('axios');

// This branch predates the zip download; keep the walk explicit if it lands.
let savedPullZip: string | undefined;
beforeAll(() => { savedPullZip = process.env.VOCAREUM_PULL_ZIP; process.env.VOCAREUM_PULL_ZIP = '0'; });
afterAll(() => {
  if (savedPullZip === undefined) { delete process.env.VOCAREUM_PULL_ZIP; } else { process.env.VOCAREUM_PULL_ZIP = savedPullZip; }
});

const PAGE = 100;
const SIGNED = 'https://signed.example.com/';

/** `n` file names that sort in creation order. */
function names(n: number, prefix = 'f'): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(4, '0')}.txt`);
}

interface FakeOptions {
  /** API dir path → names. */
  dirs: Record<string, string[]>;
  /** Names per page (the real API: 100). */
  pageSize?: number;
  /** Serve page 0 for every page (a server that ignores `page`): everywhere, or for the listed dirs. */
  ignorePage?: boolean | string[];
  /** Each later page also starts with the previous page's last name (an insertion shifting pages). */
  overlap?: boolean;
  /** API dir path → the page number that answers "doesn't exist" (the directory vanished mid-listing). */
  vanishOnPage?: Record<string, number>;
  /** API dir path → page number → a body that is not a listing (what the client passes through as data). */
  oddBodyOnPage?: Record<string, Record<number, unknown>>;
}

function fakeClient(opts: FakeOptions) {
  const events: ServiceEvent[] = [];
  const listCalls: Array<{ dir: string; page: number | undefined }> = [];
  const request = vi.fn(async (cfg: { params: { dir?: string; page?: number; filename?: string } }) => {
    const { dir, page, filename } = cfg.params;
    if (dir !== undefined) {
      listCalls.push({ dir, page });
      const all = opts.dirs[dir];
      if (all === undefined || opts.vanishOnPage?.[dir] === (page ?? 0)) { throw new APIError(`${dir} doesn't exist`, 400); }
      const odd = opts.oddBodyOnPage?.[dir];
      if (odd !== undefined && (page ?? 0) in odd) { return odd[page ?? 0]; }
      const size = opts.pageSize ?? PAGE;
      const ignores = opts.ignorePage === true || (Array.isArray(opts.ignorePage) && opts.ignorePage.includes(dir));
      const p = ignores ? 0 : (page ?? 0);
      const start = p * size;
      const slice = all.slice(start, start + size);
      const withOverlap = opts.overlap === true && p > 0 && slice.length > 0 ? [all[start - 1], ...slice] : slice;
      // The real response shape (see the probe in the header comment).
      return { courseid: 'c', assignmentid: 'a', partid: 'p', directory: dir, files: withOverlap };
    }
    const isFile = Object.entries(opts.dirs).some(([d, ns]) => ns.includes(filename!.split('/').pop()!) && `/voc/${filename}`.startsWith(`${d}/`)
      && opts.dirs[`/voc/${filename}`] === undefined);
    if (isFile) { return { status: 'success', files: [{ filename, download_url: `${SIGNED}${filename}` }] }; }
    throw new APIError(`specified file does not exist ${filename}`, 400);
  });
  vi.mocked(axios.get).mockImplementation(async (url: string) => ({ data: Buffer.from(`content of ${url.slice(SIGNED.length)}`) }));
  const client = { request, events: { emit: (e: ServiceEvent) => events.push(e) } } as unknown as VocareumClient;
  return { client, events, listCalls };
}

beforeEach(() => { vi.clearAllMocks(); });

describe('listFiles reads every page', () => {
  // Reads until an EMPTY page: one more request than there are non-empty pages.
  it.each([
    [0, 1],
    [1, 2],
    [99, 2],
    [100, 2],
    [101, 3],
    [115, 3],
    [200, 3],
    [250, 4],
  ])('%i entries → all of them, in %i request(s)', async (count, requests) => {
    const all = names(count);
    const { client, listCalls } = fakeClient({ dirs: { '/voc/startercode': all } });
    const entries = await listFiles(client, 'c', 'a', 'p', 'startercode', 'container');
    expect(entries.map((e) => e.path)).toEqual(all);
    expect(listCalls).toHaveLength(requests);
    // Page 0 is requested without `page`, exactly as before this fix.
    expect(listCalls[0].page).toBeUndefined();
    expect(listCalls.slice(1).map((c) => c.page)).toEqual(Array.from({ length: requests - 1 }, (_, i) => i + 1));
  });

  it('keeps every name, once each, when a name repeats across page boundaries', async () => {
    const all = names(250);
    const { client } = fakeClient({ dirs: { '/voc/startercode': all }, overlap: true });
    const entries = await listFiles(client, 'c', 'a', 'p', 'startercode', 'container');
    expect(entries.map((e) => e.path)).toEqual(all);
  });

  it('a short page is not taken as the end (a smaller page size, or entries filtered after paging)', async () => {
    const all = names(150);
    const { client } = fakeClient({ dirs: { '/voc/startercode': all }, pageSize: 50 });
    const entries = await listFiles(client, 'c', 'a', 'p', 'startercode', 'container');
    expect(entries.map((e) => e.path)).toEqual(all);
  });

  it('fails loudly, rather than looping or returning a short list, when the server ignores `page`', async () => {
    const { client, listCalls } = fakeClient({ dirs: { '/voc/startercode': names(250) }, ignorePage: true });
    await expect(listFiles(client, 'c', 'a', 'p', 'startercode', 'container')).rejects.toThrow(/page 1 repeated names/);
    expect(listCalls).toHaveLength(2);
  });

  it('"doesn\'t exist" on a later page fails the listing; it never discards the names already read as an absent directory', async () => {
    const { client } = fakeClient({ dirs: { '/voc/startercode': names(250) }, vanishOnPage: { '/voc/startercode': 1 } });
    await expect(listFiles(client, 'c', 'a', 'p', 'startercode', 'container')).rejects.toThrow(/doesn't exist/);
  });

  it('reads up to 10,000 pages plus the empty page that ends them, and refuses more', async () => {
    // Page size 1 keeps the fixture small; the guard counts pages, not names.
    const atLimit = fakeClient({ dirs: { '/voc/startercode': names(10_000) }, pageSize: 1 });
    expect(await listFiles(atLimit.client, 'c', 'a', 'p', 'startercode', 'container')).toHaveLength(10_000);
    const overLimit = fakeClient({ dirs: { '/voc/startercode': names(10_002) }, pageSize: 1 });
    await expect(listFiles(overLimit.client, 'c', 'a', 'p', 'startercode', 'container')).rejects.toThrow(/still returning names after 10000 pages/);
  });

  it('a missing directory is still absent (no paging attempted)', async () => {
    const { client, listCalls } = fakeClient({ dirs: {} });
    expect(await listFiles(client, 'c', 'a', 'p', 'startercode', 'container')).toEqual([]);
    expect(listCalls).toHaveLength(1);
  });
});

describe('a page whose body is not a listing fails the listing; it never reads as an empty page', () => {
  // The client turns a VOCAREUM-ERROR text body into an error, but any other
  // body without a listing array must not read as "no more names" either:
  // on page 0 that is an empty directory, on a later page a truncated one.
  const bodies: Array<[string, unknown]> = [
    ['a text body', 'VOCAREUM-ERROR: Sorry, your access to Vocareum is temporarily unavailable due to heavy traffic'],
    ['an error object without files', { status: 'error', message: 'temporarily unavailable' }],
    ['an object with a non-array files field', { files: 'none' }],
    ['null', null],
    ['a files array with no file names in it', { files: [{ status: 'error' }] }],
  ];

  it.each(bodies)('%s on page 0 throws instead of reporting an empty directory', async (_label, body) => {
    const { client } = fakeClient({ dirs: { '/voc/startercode': names(5) }, oddBodyOnPage: { '/voc/startercode': { 0: body } } });
    await expect(listFiles(client, 'c', 'a', 'p', 'startercode', 'container')).rejects.toThrow(/not a file listing/);
  });

  it.each(bodies)('%s on page 1 throws instead of ending the listing after 100 names', async (_label, body) => {
    const { client } = fakeClient({ dirs: { '/voc/startercode': names(150) }, oddBodyOnPage: { '/voc/startercode': { 1: body } } });
    await expect(listFiles(client, 'c', 'a', 'p', 'startercode', 'container')).rejects.toThrow(/not a file listing/);
  });

  it('an empty files array is still an empty page (the end, or an empty directory)', async () => {
    const { client } = fakeClient({ dirs: { '/voc/startercode': [] } });
    expect(await listFiles(client, 'c', 'a', 'p', 'startercode', 'container')).toEqual([]);
  });

  it('strict mode: a non-listing body on a later page throws, so drift plans no deletions', async () => {
    const { client } = fakeClient({ dirs: { '/voc/startercode': names(150) }, oddBodyOnPage: { '/voc/startercode': { 1: { status: 'error' } } } });
    await expect(downloadContent(client, 'c', 'a', 'p', ['startercode'], 'container', undefined, { strict: true })).rejects.toThrow();
  });

  it('pull records the directory as a failure (marked incomplete), not as a short listing', async () => {
    const { client } = fakeClient({ dirs: { '/voc/startercode': ['sub'], '/voc/startercode/sub': names(150, 's') }, oddBodyOnPage: { '/voc/startercode/sub': { 1: null } } });
    const failures: DownloadFailure[] = [];
    await downloadContent(client, 'c', 'a', 'p', ['startercode'], 'container', undefined, { failures });
    expect(failures.map((f) => f.path)).toEqual(['startercode/sub']);
  });
});

describe('downloads past the 100th entry', () => {
  it('pull gets every file in a 150-file directory and in a 120-entry subdirectory', async () => {
    const root = [...names(149), 'sub'];
    const sub = names(120, 's');
    const { client } = fakeClient({ dirs: { '/voc/startercode': root, '/voc/startercode/sub': sub } });
    const failures: DownloadFailure[] = [];
    const files = await downloadContent(client, 'c', 'a', 'p', ['startercode'], 'container', undefined, { failures });
    expect(Object.keys(files)).toHaveLength(149 + 120);
    expect(files['startercode/f0148.txt']).toBeDefined();
    expect(files['startercode/sub/s0119.txt']).toBeDefined();
    expect(failures).toEqual([]);
  });

  it('strict mode (drift detection) sees the files after the 100th, so they are not read as remote deletions', async () => {
    const { client } = fakeClient({ dirs: { '/voc/startercode': names(130) } });
    const files = await downloadContent(client, 'c', 'a', 'p', ['startercode'], 'container', undefined, { strict: true });
    expect(Object.keys(files)).toHaveLength(130);
    expect(files['startercode/f0129.txt']).toBeDefined();
  });

  it('strict mode: a directory that vanishes mid-listing throws, so drift plans no deletions', async () => {
    const { client } = fakeClient({ dirs: { '/voc/startercode': names(250) }, vanishOnPage: { '/voc/startercode': 2 } });
    await expect(downloadContent(client, 'c', 'a', 'p', ['startercode'], 'container', undefined, { strict: true })).rejects.toThrow();
  });

  it('a subdirectory whose server ignores `page` is recorded as a failure (pull marked incomplete), not silently short', async () => {
    const { client } = fakeClient({ dirs: { '/voc/startercode': ['sub'], '/voc/startercode/sub': names(250, 's') }, ignorePage: ['/voc/startercode/sub'] });
    const failures: DownloadFailure[] = [];
    await downloadContent(client, 'c', 'a', 'p', ['startercode'], 'container', undefined, { failures });
    expect(failures.map((f) => f.path)).toEqual(['startercode/sub']);
  });
});
