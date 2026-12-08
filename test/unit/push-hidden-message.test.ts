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
      { dir: 'startercode', reason: 'hidden-files', paths: ['.gitkeep'], count: 1 },
      ['.gitkeep'],
    );
    expect(msg).toContain('.gitkeep');
    expect(msg).not.toMatch(/copy/i);
    expect(msg).toContain(`--replace-hidden ${key}`);
  });

  it('H13b: a .git/ path never offers copying', () => {
    const msg = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-files', paths: ['.git/'], count: 1 }, [],
    );
    expect(msg).not.toMatch(/copy/i);
  });

  it('message for .env offers copy, web removal and --replace-hidden <key>', () => {
    const msg = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-files', paths: ['.env'], count: 1 }, ['.gitkeep'],
    );
    expect(msg).toContain('.env');
    expect(msg).toMatch(/copy/i);
    expect(msg).toContain("Vocareum's web interface");
    expect(msg).toContain(`--replace-hidden ${key}`);
  });

  it('U6: says "and N more" when count exceeds the listed paths', () => {
    const msg = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-files', paths: ['.a', '.b'], count: 25 }, [],
    );
    expect(msg).toContain('and 23 more');
  });

  it('U6: hidden-check-incomplete names the detail and the download limit variable on a budget reason', () => {
    const budget = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-check-incomplete', detail: 'file budget exceeded' }, [],
    );
    expect(budget).toContain('file budget exceeded');
    expect(budget).toContain('VOCAREUM_MAX_DOWNLOAD_FILES');
    const other = blockedDirectoryMessage(
      assignment, partAction,
      { dir: 'startercode', reason: 'hidden-check-incomplete', detail: 'listing failed: boom' }, [],
    );
    expect(other).toContain('listing failed: boom');
    expect(other).not.toContain('VOCAREUM_MAX_DOWNLOAD_FILES');
  });
});
