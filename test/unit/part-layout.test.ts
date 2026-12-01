import { describe, it, expect, vi } from 'vitest';
import {
  createPartLayoutResolver, absentCountsAsEmpty, layoutDirectories, emitLayoutUnproven,
  ELITE_LAYOUT_DIRECTORIES, type PartLayout,
} from '../../src/core/part-layout';
import { CollectingEventSink } from '../../src/core/services/event-sink';
import { collectDiagnostics } from '../../src/core/diagnostics';
import { CONTAINER_DIRECTORIES, DEFAULT_PART_DIRECTORIES, ELITE_DIRECTORIES } from '../../src/types/config';

const elite = { rawPages: [['resource', 'work']], complete: true };
const container = { rawPages: [['resource', 'voc', 'work']], complete: true };

describe('part layout resolver', () => {
  it('S12 (unit): two concurrent rootEvidence calls for one part → lister called once; a second part → called again', async () => {
    const list = vi.fn(async () => elite);
    const r = createPartLayoutResolver(list);
    const [a, b] = await Promise.all([r.rootEvidence('a1', 'p1', 'x'), r.rootEvidence('a1', 'p1', 'x')]);
    expect(a).toEqual({ kind: 'elite' });
    expect(b).toEqual(a);
    expect(list).toHaveBeenCalledTimes(1);
    await r.rootEvidence('a1', 'p2', 'y');
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('S11 (unit): lister throws an overload error for part B → B unproven with sanitized reason, part A part; unproven() has one entry', async () => {
    const list = vi.fn(async (_a: string, p: string) => {
      if (p === 'B') { throw new Error('VOCAREUM-ERROR: heavy traffic token=abc123'); }
      return container;
    });
    const r = createPartLayoutResolver(list);
    const a = await r.resolve({ assignmentId: '1', partId: 'A', label: 'lab/part1' });
    const b = await r.resolve({ labtype: 'Vocareum Elite', assignmentId: '1', partId: 'B', label: 'lab/part2' });
    expect(a.source).toBe('part');
    expect(a.architecture).toBe('container');
    expect(b.source).toBe('unproven');
    expect(b.reason).toContain('the course root listing failed (listed through the part at `lab/part2`)');
    expect(b.reason).not.toContain('abc123');
    expect(r.unproven()).toEqual([{ label: 'lab/part2', reason: b.reason }]);
  });

  it('S52: blank labtype, root {resource, work} → part elite', async () => {
    const r = createPartLayoutResolver(async () => elite);
    const l = await r.resolve({ labtype: '', assignmentId: '1', partId: 'p', label: 'l' });
    expect(l).toMatchObject({ source: 'part', architecture: 'elite' });
    expect(l.defaultDirectories).toEqual(ELITE_LAYOUT_DIRECTORIES);
  });

  it('config set → no lister call (S10 unit half)', async () => {
    const list = vi.fn(async () => elite);
    const r = createPartLayoutResolver(list);
    const l = await r.resolve({ configArchitecture: 'container', assignmentId: '1', partId: 'p', label: 'l' });
    expect(l).toMatchObject({ source: 'config', architecture: 'container', defaultDirectories: CONTAINER_DIRECTORIES });
    const e = await r.resolve({ configArchitecture: 'elite', label: 'l' });
    expect(e.defaultDirectories).toEqual(ELITE_DIRECTORIES);
    expect(list).not.toHaveBeenCalled();
    expect(r.unproven()).toEqual([]);
  });

  it('no IDs → unproven, not reported by unproven()', async () => {
    const list = vi.fn(async () => elite);
    const r = createPartLayoutResolver(list);
    const l = await r.resolve({ labtype: 'Vocareum Elite', label: 'l' });
    expect(l).toMatchObject({ source: 'unproven', reason: 'the part does not exist yet' });
    expect(list).not.toHaveBeenCalled();
    expect(r.unproven()).toEqual([]);
  });

  it('unproven with no labtype guesses container with the union default set', async () => {
    const r = createPartLayoutResolver(async () => ({ rawPages: [['x']], complete: true }));
    const l = await r.resolve({ assignmentId: '1', partId: 'p', label: 'l' });
    expect(l).toMatchObject({ source: 'unproven', architecture: 'container' });
    expect(l.defaultDirectories).toEqual(DEFAULT_PART_DIRECTORIES);
  });

  it('unproven() dedupes by label', async () => {
    const r = createPartLayoutResolver(async () => ({ rawPages: [['x']], complete: true }));
    await r.resolve({ assignmentId: '1', partId: 'p', label: 'l' });
    await r.resolve({ assignmentId: '1', partId: 'p', label: 'l' });
    expect(r.unproven()).toHaveLength(1);
  });

  it('a root name containing "token=abc" is redacted in reason', async () => {
    const r = createPartLayoutResolver(async () => ({ rawPages: [['token=abc']], complete: true }));
    const l = await r.resolve({ assignmentId: '1', partId: 'p', label: 'l' });
    expect(l.reason).toBeDefined();
    expect(l.reason).not.toContain('token=abc');
  });
});

describe('absentCountsAsEmpty', () => {
  const mk = (source: PartLayout['source'], architecture: 'elite' | 'container'): PartLayout =>
    ({ source, architecture, defaultDirectories: [] });
  it('part+elite: scripts true, docs false; config and unproven false', () => {
    expect(absentCountsAsEmpty(mk('part', 'elite'), 'scripts')).toBe(true);
    expect(absentCountsAsEmpty(mk('part', 'elite'), 'docs')).toBe(false);
    expect(absentCountsAsEmpty(mk('part', 'container'), 'docs')).toBe(true);
    expect(absentCountsAsEmpty(mk('config', 'elite'), 'scripts')).toBe(false);
    expect(absentCountsAsEmpty(mk('unproven', 'elite'), 'scripts')).toBe(false);
    expect(layoutDirectories('container')).toEqual(CONTAINER_DIRECTORIES);
  });
});

describe('emitLayoutUnproven', () => {
  it('emits one warning listing parts and reasons; nothing when empty', async () => {
    const r = createPartLayoutResolver(async () => ({ rawPages: [['x']], complete: true }));
    const none = new CollectingEventSink();
    emitLayoutUnproven(none, r);
    expect(none.drain()).toEqual([]);
    await r.resolve({ assignmentId: '1', partId: 'p', label: 'lab/p1' });
    const sink = new CollectingEventSink();
    emitLayoutUnproven(sink, r);
    const d = collectDiagnostics(sink.drain());
    expect(d).toHaveLength(1);
    expect(d[0].code).toBe('layout_unproven');
    expect(d[0].severity).toBe('warn');
    expect(d[0].message).toContain('could not confirm the workspace layout of 1 part(s)');
    expect(d[0].message).toContain('lab/p1 (');
    expect((d[0].data as { parts: Array<{ path: string }> }).parts[0].path).toBe('lab/p1');
  });
});
