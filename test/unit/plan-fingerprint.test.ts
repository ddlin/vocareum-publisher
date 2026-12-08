import { describe, it, expect } from 'vitest';
import { semanticFingerprint } from '../../src/core/services/plan-fingerprint';
import type { PushIntent } from '../../src/core/services/types';

const base: PushIntent = { assignments: [{ path: 'lab1', name: 'Lab 1', assignmentId: '900', action: 'update', parts: [
  { partId: '901', path: 'part1', contentHashes: { startercode: 'h1' }, settingsPayload: { nosubmit: false } },
]}]};

describe('semanticFingerprint', () => {
  it('is order-independent for the same intent', () => {
    const reordered: PushIntent = { assignments: [{ ...base.assignments[0],
      parts: [{ ...base.assignments[0].parts[0] }] }] };
    expect(semanticFingerprint(base)).toBe(semanticFingerprint(reordered));
  });
  it('changes when a content hash changes (P0 #1)', () => {
    const changed: PushIntent = JSON.parse(JSON.stringify(base));
    changed.assignments[0].parts[0].contentHashes.startercode = 'h2';
    expect(semanticFingerprint(base)).not.toBe(semanticFingerprint(changed));
  });
  it('changes when a settings payload changes', () => {
    const changed: PushIntent = JSON.parse(JSON.stringify(base));
    changed.assignments[0].parts[0].settingsPayload = { nosubmit: true };
    expect(semanticFingerprint(base)).not.toBe(semanticFingerprint(changed));
  });
  it('changes when deletePaths set is different (P0 #1)', () => {
    const baseWithDelete: PushIntent = JSON.parse(JSON.stringify(base));
    baseWithDelete.assignments[0].parts[0].deletePaths = ['file1.txt', 'file2.txt'];
    const changed: PushIntent = JSON.parse(JSON.stringify(base));
    changed.assignments[0].parts[0].deletePaths = ['file1.txt', 'file3.txt'];
    expect(semanticFingerprint(baseWithDelete)).not.toBe(semanticFingerprint(changed));
  });
  it('does not change when deletePaths order is different (proves sort)', () => {
    const baseWithDelete: PushIntent = JSON.parse(JSON.stringify(base));
    baseWithDelete.assignments[0].parts[0].deletePaths = ['b.txt', 'a.txt'];
    const reordered: PushIntent = JSON.parse(JSON.stringify(base));
    reordered.assignments[0].parts[0].deletePaths = ['a.txt', 'b.txt'];
    expect(semanticFingerprint(baseWithDelete)).toBe(semanticFingerprint(reordered));
  });
  it('changes when templateAssignmentId changes (P0 #1)', () => {
    const baseWithTemplate: PushIntent = JSON.parse(JSON.stringify(base));
    baseWithTemplate.assignments[0].templateAssignmentId = 'tpl1';
    const changed: PushIntent = JSON.parse(JSON.stringify(base));
    changed.assignments[0].templateAssignmentId = 'tpl2';
    expect(semanticFingerprint(baseWithTemplate)).not.toBe(semanticFingerprint(changed));
  });
  it('changes when a create assignment name changes', () => {
    const changed: PushIntent = JSON.parse(JSON.stringify(base));
    changed.assignments[0].name = 'Renamed Lab';
    expect(semanticFingerprint(base)).not.toBe(semanticFingerprint(changed));
  });
  it('changes when templateCourseId changes (P0 #1 — cross-course template source)', () => {
    const baseWithCourse: PushIntent = JSON.parse(JSON.stringify(base));
    baseWithCourse.assignments[0].templateCourseId = 'course-A';
    const changed: PushIntent = JSON.parse(JSON.stringify(base));
    changed.assignments[0].templateCourseId = 'course-B';
    expect(semanticFingerprint(baseWithCourse)).not.toBe(semanticFingerprint(changed));
  });
  it('shifts when templateCourseId is added to an intent that previously had none', () => {
    const withoutCourse: PushIntent = JSON.parse(JSON.stringify(base));
    const withCourse: PushIntent = JSON.parse(JSON.stringify(base));
    withCourse.assignments[0].templateCourseId = 'course-X';
    expect(semanticFingerprint(withoutCourse)).not.toBe(semanticFingerprint(withCourse));
  });
  it('changes when a directory becomes blocked by an incomplete pull', () => {
    const blocked: PushIntent = JSON.parse(JSON.stringify(base));
    blocked.assignments[0].parts[0].blockedDirectories = [{ dir: 'data', reason: 'incomplete-pull' }];
    expect(semanticFingerprint(base)).not.toBe(semanticFingerprint(blocked));
  });
  it('does not change when blockedDirectories order differs', () => {
    const a: PushIntent = JSON.parse(JSON.stringify(base));
    a.assignments[0].parts[0].blockedDirectories = [
      { dir: 'data', reason: 'incomplete-pull' }, { dir: 'startercode', reason: 'incomplete-pull' },
    ];
    const b: PushIntent = JSON.parse(JSON.stringify(base));
    b.assignments[0].parts[0].blockedDirectories = [
      { dir: 'startercode', reason: 'incomplete-pull' }, { dir: 'data', reason: 'incomplete-pull' },
    ];
    expect(semanticFingerprint(a)).toBe(semanticFingerprint(b));
  });
  it('S35: a different block reason gives a different fingerprint', () => {
    const a: PushIntent = JSON.parse(JSON.stringify(base));
    a.assignments[0].parts[0].blockedDirectories = [{ dir: 'asnlib', reason: 'container-asnlib' }];
    const b: PushIntent = JSON.parse(JSON.stringify(base));
    b.assignments[0].parts[0].blockedDirectories = [{ dir: 'asnlib', reason: 'incomplete-pull' }];
    expect(semanticFingerprint(a)).not.toBe(semanticFingerprint(b));
  });
  it('S35: the same block objects in another order give the same fingerprint (sorted by dir)', () => {
    const a: PushIntent = JSON.parse(JSON.stringify(base));
    a.assignments[0].parts[0].blockedDirectories = [
      { dir: 'startercode', reason: 'incomplete-pull' }, { dir: 'asnlib', reason: 'container-asnlib' },
    ];
    const b: PushIntent = JSON.parse(JSON.stringify(base));
    b.assignments[0].parts[0].blockedDirectories = [
      { dir: 'asnlib', reason: 'container-asnlib' }, { dir: 'startercode', reason: 'incomplete-pull' },
    ];
    expect(semanticFingerprint(a)).toBe(semanticFingerprint(b));
  });
  it('S24: a changed apiArchitecture gives a different fingerprint', () => {
    const a: PushIntent = JSON.parse(JSON.stringify(base));
    a.assignments[0].parts[0].apiArchitecture = 'elite';
    a.assignments[0].parts[0].layoutSource = 'part';
    const b: PushIntent = JSON.parse(JSON.stringify(a));
    b.assignments[0].parts[0].apiArchitecture = 'container';
    expect(semanticFingerprint(a)).not.toBe(semanticFingerprint(b));
  });
  it('S24: a changed layoutSource gives a different fingerprint', () => {
    const a: PushIntent = JSON.parse(JSON.stringify(base));
    a.assignments[0].parts[0].apiArchitecture = 'elite';
    a.assignments[0].parts[0].layoutSource = 'part';
    const b: PushIntent = JSON.parse(JSON.stringify(a));
    b.assignments[0].parts[0].layoutSource = 'config';
    expect(semanticFingerprint(a)).not.toBe(semanticFingerprint(b));
  });
  it('S24: a changed block check or detail gives a different fingerprint', () => {
    const a: PushIntent = JSON.parse(JSON.stringify(base));
    a.assignments[0].parts[0].blockedDirectories = [
      { dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'differs' },
    ];
    const b: PushIntent = JSON.parse(JSON.stringify(a));
    b.assignments[0].parts[0].blockedDirectories = [
      { dir: 'scripts', reason: 'layout-unverified', check: 'zip', detail: 'differs' },
    ];
    const c: PushIntent = JSON.parse(JSON.stringify(a));
    c.assignments[0].parts[0].blockedDirectories = [
      { dir: 'scripts', reason: 'layout-unverified', check: 'mismatch', detail: 'timeout' },
    ];
    expect(semanticFingerprint(a)).not.toBe(semanticFingerprint(b));
    expect(semanticFingerprint(a)).not.toBe(semanticFingerprint(c));
  });

  it("fingerprint changes when a hidden-files block's paths change", () => {
    const mk = (paths: string[], count: number): PushIntent => {
      const i: PushIntent = JSON.parse(JSON.stringify(base));
      i.assignments[0].parts[0].blockedDirectories = [{ dir: 'startercode', reason: 'hidden-files', paths, count }];
      return i;
    };
    expect(semanticFingerprint(mk(['.env'], 1))).not.toBe(semanticFingerprint(mk(['.npmrc'], 1)));
    expect(semanticFingerprint(mk(['.env'], 1))).not.toBe(semanticFingerprint(mk(['.env'], 2)));
    expect(semanticFingerprint(mk(['.env'], 1))).toBe(semanticFingerprint(mk(['.env'], 1)));
  });
});
