/**
 * The `hidden` read option (spec V2): `includeHidden=true` goes on every listing
 * page when set, and on nothing otherwise. Default reads stay byte-identical.
 */
import { describe, expect, it, vi } from 'vitest';
import { downloadContent, listDirectoryBounded } from '../../src/api/content';
import { APIError, type VocareumClient } from '../../src/api/client';
import { collapseDotPath, hasDotSegment } from '../../src/utils/dot-paths';
import type { DownloadFailure } from '../../src/api/content';

type Params = Record<string, unknown>;

function fakeClient(total: number): { client: VocareumClient; listParams: Params[] } {
  const all = Array.from({ length: total }, (_, i) => `f${String(i).padStart(4, '0')}.txt`);
  const listParams: Params[] = [];
  const request = vi.fn(async (cfg: { params: Params }) => {
    const { params } = cfg;
    if (params.list !== undefined) {
      listParams.push(params);
      const page = typeof params.page === 'number' ? params.page : 0;
      return { files: all.slice(page * 100, page * 100 + 100) };
    }
    throw new APIError('specified file does not exist', 400);
  });
  const client = { request, events: { emit: (): void => undefined } } as unknown as VocareumClient;
  return { client, listParams };
}

describe('hidden read option', () => {
  it.each([[false], [true], [undefined]])('H15: downloadContent hidden=%s sends includeHidden only when true, on every page', async (hidden) => {
    const { client, listParams } = fakeClient(150);
    const failures: DownloadFailure[] = [];
    await downloadContent(client, 'c', 'a', 'p', ['startercode'], 'container', undefined, { failures, hidden });
    // The walk also lists each unreadable name to see if it is a directory; those probes count too.
    expect(listParams.length).toBeGreaterThanOrEqual(3);
    for (const params of listParams) {
      if (hidden === true) { expect(params.includeHidden).toBe(true); } else { expect('includeHidden' in params).toBe(false); }
    }
  });

  it('H15: listDirectoryBounded sends includeHidden only when asked', async () => {
    for (const hidden of [true, false, undefined]) {
      const { client, listParams } = fakeClient(150);
      await listDirectoryBounded(client, 'c', 'a', 'p', '/voc/d', { remaining: 1000 }, hidden);
      expect(listParams).toHaveLength(3);
      for (const params of listParams) {
        if (hidden === true) { expect(params.includeHidden).toBe(true); } else { expect('includeHidden' in params).toBe(false); }
      }
    }
  });

  it('collapseDotPath collapses to the first dot segment', () => {
    expect(collapseDotPath('.git/objects/ab')).toBe('.git/');
    expect(collapseDotPath('sub/.n')).toBe('sub/.n');
    expect(collapseDotPath('sub/.d/x')).toBe('sub/.d/');
    expect(collapseDotPath('a/b')).toBe('a/b');
    expect(hasDotSegment('a/b')).toBe(false);
    expect(hasDotSegment('a/.b/c')).toBe(true);
  });
});
