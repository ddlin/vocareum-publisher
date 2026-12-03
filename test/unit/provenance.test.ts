import { describe, it, expect } from 'vitest';
import {
  isContentHash,
  isTrusted,
  pullSourceFor,
  sourceOf,
  type ContentSource,
  type ProvenanceLayout,
} from '../../src/core/provenance';
import { INCOMPLETE_PULL_MARKER, PUSH_INCOMPLETE_MARKER } from '../../src/core/local-scan';
import { PublishHistorySchema } from '../../src/types/config';

const HASH = 'a'.repeat(64);
const PART_ELITE: ProvenanceLayout = { source: 'part', architecture: 'elite' };
const CONFIG_ELITE: ProvenanceLayout = { source: 'config', architecture: 'elite' };
const UNPROVEN_ELITE: ProvenanceLayout = { source: 'unproven', architecture: 'elite' };
const UNPROVEN: ProvenanceLayout = { source: 'unproven', architecture: 'container' };
const entry = { timestamp: 't', commit_sha: 'c', published_by: 'p', content_state: {} };

describe('provenance', () => {
  it('S51: content_source validation and prototype keys', () => {
    expect(PublishHistorySchema.safeParse({ ...entry, content_source: { k: 'zip' } }).success).toBe(false);
    expect(PublishHistorySchema.safeParse({ ...entry, content_source: { k: 'push' } }).success).toBe(true);
    expect(PublishHistorySchema.safeParse(entry).success).toBe(true);
    const sources = JSON.parse('{"__proto__":"push","constructor":"push"}') as Record<string, ContentSource>;
    expect(sourceOf(sources, 'toString')).toBeUndefined();
    expect(sourceOf(undefined, 'k')).toBeUndefined();
    expect(isTrusted(HASH, sourceOf(sources, 'a/p/scripts'), PART_ELITE)).toBe(false);
  });

  it('isContentHash accepts only sha256 hex', () => {
    expect(isContentHash(HASH)).toBe(true);
    expect(isContentHash(undefined)).toBe(false);
    expect(isContentHash('abc')).toBe(false);
    expect(isContentHash(PUSH_INCOMPLETE_MARKER)).toBe(false);
  });

  it('isTrusted truth table', () => {
    expect(isTrusted(HASH, 'push', UNPROVEN)).toBe(true);
    expect(isTrusted(HASH, 'elite', PART_ELITE)).toBe(true);
    expect(isTrusted(HASH, 'elite', CONFIG_ELITE)).toBe(true);
    expect(isTrusted(HASH, 'container', PART_ELITE)).toBe(false);
    expect(isTrusted(HASH, 'elite', UNPROVEN_ELITE)).toBe(false);
    expect(isTrusted(HASH, undefined, PART_ELITE)).toBe(false);
    expect(isTrusted(undefined, 'push', PART_ELITE)).toBe(false);
    expect(isTrusted(PUSH_INCOMPLETE_MARKER, 'push', UNPROVEN)).toBe(true);
    expect(isTrusted(PUSH_INCOMPLETE_MARKER, undefined, PART_ELITE)).toBe(false);
    expect(isTrusted(PUSH_INCOMPLETE_MARKER, 'elite', PART_ELITE)).toBe(false);
    expect(isTrusted('abc', 'push', PART_ELITE)).toBe(false);
    expect(isTrusted(INCOMPLETE_PULL_MARKER, 'push', PART_ELITE)).toBe(false);
  });

  it('pullSourceFor writes the architecture only for a clean read whose hash equals the stored value', () => {
    const base = { layout: PART_ELITE, cleanDiskRead: true, readHash: HASH, storedValue: HASH };
    expect(pullSourceFor(base)).toBe('elite');
    expect(pullSourceFor({ ...base, layout: { source: 'config', architecture: 'container' } })).toBe('container');
    expect(pullSourceFor({ ...base, layout: UNPROVEN_ELITE })).toBeUndefined();
    expect(pullSourceFor({ ...base, cleanDiskRead: false })).toBeUndefined();
    expect(pullSourceFor({ ...base, storedValue: 'b'.repeat(64) })).toBeUndefined();
    expect(pullSourceFor({ ...base, readHash: undefined })).toBeUndefined();
  });
});
