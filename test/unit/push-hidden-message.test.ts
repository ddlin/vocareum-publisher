import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { blockedDirectoryMessage } from '../../src/core/services/push-service';
import type { Part } from '../../src/types/config';

const assignment = { path: 'lab1', name: 'Lab One' };
const partAction = { part: { path: 'part1' } as Part };
const key = path.join('lab1', 'part1', 'startercode');

describe('hidden-files refusal messages (U6)', () => {
  it('H13b: remote .gitkeep refusal message does not offer copying', () => {
    const msg = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-files', paths: ['.gitkeep'], count: 1, copyable: false },
    );
    expect(msg).toContain('.gitkeep');
    expect(msg).not.toMatch(/copy/i);
    expect(msg).toContain(`--replace-hidden ${key}`);
  });

  it('FW5: changed-since-plan names the key, says why and asks for a new push, without --replace-hidden', () => {
    const msg = blockedDirectoryMessage(assignment, partAction, { dir: 'startercode', reason: 'changed-since-plan' });
    expect(msg).toContain(`Not pushing ${key}`);
    expect(msg).toMatch(/no files to upload when this push was planned/);
    expect(msg).toMatch(/push again/);
    expect(msg).not.toContain('--replace-hidden');
  });

  it('H13b: a .git/ path never offers copying', () => {
    const msg = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-files', paths: ['.git/'], count: 1, copyable: false },
    );
    expect(msg).not.toMatch(/copy/i);
  });

  it('message for .env offers copy, web removal and --replace-hidden <key>', () => {
    const msg = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-files', paths: ['.env'], count: 1, copyable: true },
    );
    expect(msg).toContain('.env');
    expect(msg).toMatch(/copy/i);
    expect(msg).toContain("Vocareum's web interface");
    expect(msg).toContain(`--replace-hidden ${key}`);
  });

  it('FW4: the advice follows the guard\'s copyable decision, not the collapsed names', () => {
    const block = { dir: 'startercode' as const, reason: 'hidden-files' as const, paths: ['.jupyter/'], count: 1 };
    expect(blockedDirectoryMessage(assignment, partAction, { ...block, copyable: false })).not.toMatch(/copy/i);
    expect(blockedDirectoryMessage(assignment, partAction, { ...block, copyable: true })).toMatch(/copy them into/);
    // No decision recorded: never offer a copy that might not help.
    expect(blockedDirectoryMessage(assignment, partAction, block)).not.toMatch(/copy/i);
  });

  it('U6: says "and N more" when count exceeds the listed paths', () => {
    const msg = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-files', paths: ['.a', '.b'], count: 25 },
    );
    expect(msg).toContain('and 23 more');
  });

  const incomplete = (detail: string): string => blockedDirectoryMessage(
    assignment, partAction, { dir: 'startercode', reason: 'hidden-check-incomplete', detail },
  );

  it('U6: file-count detail (real content.ts text) names VOCAREUM_MAX_DOWNLOAD_FILES once', () => {
    const detail = 'Download limit exceeded: more than 5000 files while downloading lab/startercode ' +
      '(raise it with VOCAREUM_MAX_DOWNLOAD_FILES)';
    const msg = incomplete(detail);
    expect(msg).toContain(detail);
    expect(msg).toContain('Raise the limit and retry');
    expect(msg.split('VOCAREUM_MAX_DOWNLOAD_FILES')).toHaveLength(2);
    expect(incomplete('Download limit exceeded: more than 5000 files while downloading x'))
      .toContain('Raise `VOCAREUM_MAX_DOWNLOAD_FILES`');
    expect(incomplete('listing_over_budget')).toContain('VOCAREUM_MAX_DOWNLOAD_FILES');
  });

  it.each([
    'Download limit exceeded: lab/startercode/a.bin exceeds 52428800 bytes',
    'Download limit exceeded: lab/startercode is listed as 99999999 bytes (max 52428800)',
    'Download limit exceeded: 999999999 total bytes (max 1)',
    'directory nesting exceeds the 10-level download limit; it and anything below it were NOT downloaded',
    'listed_size_over_limit',
  ])('U6: byte/depth detail "%s" gives no env-var hint and says it cannot be raised', (detail) => {
    const msg = incomplete(detail);
    expect(msg).toContain(detail);
    expect(msg).not.toContain('VOCAREUM_MAX_DOWNLOAD_FILES');
    expect(msg).toContain('cannot be raised');
  });

  it.each(['budget', 'zip_over_budget'])('U6: ambiguous zip reason "%s" names both the count and byte causes', (detail) => {
    const msg = incomplete(detail);
    expect(msg).toContain('too many files');
    expect(msg).toContain('VOCAREUM_MAX_DOWNLOAD_FILES');
    expect(msg).toContain('too large');
    expect(msg).toContain('byte limit cannot be raised');
  });

  it('U6: other causes get neutral retry wording', () => {
    const msg = incomplete('listing failed: boom');
    expect(msg).toContain('listing failed: boom');
    expect(msg).toContain('Retry, or fix the cause named above');
    expect(msg).not.toContain('VOCAREUM_MAX_DOWNLOAD_FILES');
  });

  it('C1: the hidden-check-incomplete message never offers --replace-hidden', () => {
    expect(incomplete('listing failed: boom')).not.toContain('--replace-hidden');
    expect(incomplete('budget')).not.toContain('--replace-hidden');
  });

  it('U7: for a part created in this run, neither message offers --replace-hidden; both say to push again', () => {
    const files = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-files', paths: ['.jupyter/'], count: 1 },
      { createdThisRun: true },
    );
    expect(files).toContain('.jupyter/');
    expect(files).not.toContain('--replace-hidden');
    expect(files).toMatch(/push again now that the part exists/);
    const inc = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-check-incomplete', detail: 'listing failed: boom' },
      { createdThisRun: true },
    );
    expect(inc).not.toContain('--replace-hidden');
    expect(inc).toMatch(/push again now that the part exists/);
  });
});
