import { describe, it, expect, vi } from 'vitest';
import {
  classifyCourseRoot,
  type RootEvidence,
} from '../../src/core/course-architecture';

const kind = (pages: unknown[][], complete = true): string => classifyCourseRoot(pages, complete).kind;

describe('classifyCourseRoot', () => {
  it('classifies exactly {resource, work} as elite', () => {
    expect(kind([['resource', 'work']])).toBe('elite');
    expect(kind([['work', 'resource']])).toBe('elite');
  });
  it('treats duplicates as one name (set semantics)', () => {
    expect(kind([['resource', 'work', 'work']])).toBe('elite');
  });
  it('classifies exactly {resource, voc, work} as container, paged', () => {
    expect(kind([['resource', 'work'], ['voc']])).toBe('container');
  });
  it('voc/ gives container (one trailing slash stripped)', () => {
    expect(kind([['resource/', 'voc/', 'work/']])).toBe('container');
  });
  it('accepts object elements by path ?? filename ?? name', () => {
    expect(kind([[{ path: 'resource' }, { filename: 'work' }, { name: 'voc' }]])).toBe('container');
    expect(kind([[{ path: 'resource', name: 'resource' }, { name: 'work' }]])).toBe('elite');
  });
  it.each([
    ['empty array', [[]]],
    ['no pages', []],
    ['["resource"]', [['resource']]],
    ['["work"]', [['work']]],
    ['Voc', [['resource', 'Voc', 'work']]],
    ['/voc', [['resource', '/voc', 'work']]],
    ['extra name', [['resource', 'work', 'extra']]],
    ['resource+voc+work+extra', [['resource', 'voc', 'work', 'extra']]],
    ['double slash', [['resource', 'work//']]],
    ['empty path with name', [[{ path: '', name: 'voc' }, 'resource', 'work']]],
    ['non-string path', [[{ path: 17, name: 'voc' }, 'resource', 'work']]],
    ['disagreeing fields', [[{ path: 'resource', name: 'voc' }, 'work']]],
    ['disagreeing filename', [[{ name: 'resource', filename: 'x' }, 'work']]],
    ['no name field', [[{ size: 3 }, 'resource', 'work']]],
    ['null element', [[null, 'resource', 'work']]],
    ['number element', [[7, 'resource', 'work']]],
    ['array element', [[['voc'], 'resource', 'work']]],
    ['empty string element', [['', 'resource', 'work']]],
  ])('refuses %s', (_n, pages) => {
    expect(kind(pages as unknown[][])).toBe('unknown');
  });
  it('refuses an incomplete listing even if the names fit', () => {
    expect(kind([['resource', 'work']], false)).toBe('unknown');
  });
  it('refuses more than 1,000 names', () => {
    const names = Array.from({ length: 1001 }, (_, i) => `n${i}`);
    expect(kind([names])).toBe('unknown');
    const split = [names.slice(0, 500), names.slice(500)];
    expect(kind(split)).toBe('unknown');
  });
  it('detail is human readable and has no URL', () => {
    const r = classifyCourseRoot([['resource', 'extra']], true);
    expect(r.kind).toBe('unknown');
    if (r.kind === 'unknown') {
      expect(r.detail).toContain('extra');
      expect(r.detail).not.toMatch(/https?:/);
    }
  });
});

describe('unknown root detail (review: Codex F2)', () => {
  const detailOf = (pages: unknown[][]): string => {
    const r = classifyCourseRoot(pages, true);
    if (r.kind !== 'unknown') { throw new Error(`expected unknown, got ${r.kind}`); }
    return r.detail;
  };

  it('a signed URL among the root names never reaches the detail', () => {
    const detail = detailOf([['resource', 'work', 'https://bucket.s3.amazonaws.com/a?X-Amz-Signature=TEST_SECRET']]);
    expect(detail).not.toContain('TEST_SECRET');
    expect(detail).toContain('https://bucket.s3.amazonaws.com/a?[REDACTED]');
  });

  it('a token=... name is redacted', () => {
    const detail = detailOf([['resource', 'work', 'token=TEST_SECRET']]);
    expect(detail).not.toContain('TEST_SECRET');
  });

  it('each displayed name is capped at 80 characters', () => {
    const long = 'x'.repeat(500);
    const detail = detailOf([['resource', long]]);
    expect(detail).toContain(`"${'x'.repeat(80)}..."`);
    expect(detail).not.toContain('x'.repeat(81));
  });
});
