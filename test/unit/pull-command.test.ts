import { beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Config } from '../../src/types/config';
import { pullCommand } from '../../src/commands/pull';
import { UnknownFieldReporter } from '../../src/utils/unknown-field-reporter';
import { resolveThrottle } from '../../src/api/throttle';
import { VocareumClient } from '../../src/api/client';
import { downloadContent } from '../../src/api/content';

const {
  loadConfigMock,
  updateConfigMock,
  reconcileMock,
  getAssignmentMock,
  listPartsMock,
  getPartMock,
  loadDotEnvIfPresentMock,
  isCIMock,
  getApiKeyOrThrowMock,
  loggerWarnMock,
  loggerSuccessMock,
  mapAssignmentSettingsMock,
  mapPartSettingsMock,
  listDirectoryBoundedMock,
} = vi.hoisted(() => ({
  loadConfigMock: vi.fn(),
  updateConfigMock: vi.fn(),
  reconcileMock: vi.fn(),
  getAssignmentMock: vi.fn(),
  listPartsMock: vi.fn(),
  getPartMock: vi.fn(),
  loadDotEnvIfPresentMock: vi.fn(),
  isCIMock: vi.fn(),
  getApiKeyOrThrowMock: vi.fn().mockReturnValue('test-api-key'),
  loggerWarnMock: vi.fn(),
  loggerSuccessMock: vi.fn(),
  mapAssignmentSettingsMock: vi.fn(),
  mapPartSettingsMock: vi.fn(),
  listDirectoryBoundedMock: vi.fn(),
}));

vi.mock('../../src/core/config', () => ({
  loadConfig: loadConfigMock,
  updateConfig: updateConfigMock,
  withConfigLock: vi.fn((_path: string, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../src/core/reconciler', () => ({
  reconcile: reconcileMock,
}));

vi.mock('../../src/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api/client')>();
  return {
    ...actual,
    VocareumClient: vi.fn().mockImplementation(() => ({ request: vi.fn() })),
  };
});

vi.mock('../../src/api/assignments', () => ({
  getAssignment: getAssignmentMock,
}));

vi.mock('../../src/api/parts', () => ({
  listParts: listPartsMock,
  getPart: getPartMock,
}));

vi.mock('../../src/api/content', () => ({
  downloadContent: vi.fn(),
  // Part root listings behind each part's layout.
  listDirectoryBounded: listDirectoryBoundedMock,
}));

vi.mock('../../src/api/throttle', () => ({
  resolveThrottle: vi.fn(() => ({ maxConcurrency: 1, minIntervalMs: 0, jitter: false })),
  DEFAULT_THROTTLE: { maxConcurrency: 1, minIntervalMs: 0, jitter: false },
}));

vi.mock('../../src/utils/settings', () => ({
  mapAssignmentSettings: mapAssignmentSettingsMock,
  mapPartSettings: mapPartSettingsMock,
}));

vi.mock('../../src/utils/env', () => ({
  loadDotEnvIfPresent: loadDotEnvIfPresentMock,
  isCI: isCIMock,
  getApiKeyOrThrow: getApiKeyOrThrowMock,
  getOAuthClientId: vi.fn().mockReturnValue(undefined),
  getOAuthClientSecret: vi.fn().mockReturnValue(undefined),
  getAuthModeEnv: vi.fn().mockReturnValue(undefined),
  getApiBaseUrlEnv: vi.fn().mockReturnValue(undefined),
  getV3ApiBaseUrl: vi.fn().mockReturnValue('https://labs.vocareum.com/api/v3'),
  getOAuthTokenUrl: vi.fn().mockReturnValue('https://labs.vocareum.com/api/v3/oauth/token'),
}));

vi.mock('../../src/utils/prompts', () => ({
  prompt: vi.fn(),
  promptChoice: vi.fn(),
}));

vi.mock('../../src/utils/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: loggerWarnMock,
    info: vi.fn(),
    success: loggerSuccessMock,
    debug: vi.fn(),
    plain: vi.fn(),
    newline: vi.fn(),
    withJsonMode: async (_enabled: boolean, body: () => Promise<unknown>) => body(),
  },
}));

describe('pullCommand settings drift behavior', () => {
  const config: Config = {
    version: '1.0',
    vocareum: {
      org_id: '1',
      course_id: '201303',
      template_assignment_id: 'tmpl-1',
      api_base_url: 'https://api.vocareum.com',
      excluded_assignments: [],
    },
    assignments: [
      {
        assignment_id: 'asn-1',
        name: 'Lab 1',
        path: 'lab1',
        create_from_template: false,
        settings: {},
        parts: [
          {
            part_id: 'part-1',
            path: 'part1',
            settings: {
              submission_filters: ['*.py'],
            },
          },
        ],
      },
    ],
    publish_options: {
      on_missing_id: 'skip',
      auto_commit: false,
      abort_on_error: false,
      sync_deletes: false,
      exclude_patterns: [],
    },
    publish_history: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VOCAREUM_API_KEY = 'token';
    isCIMock.mockReturnValue(false);
    loadConfigMock.mockResolvedValue(config);
    updateConfigMock.mockResolvedValue(undefined);
    mapAssignmentSettingsMock.mockReturnValue({});
    mapPartSettingsMock.mockReturnValue({});
    reconcileMock.mockResolvedValue({
      config,
      course: { type: 'skip' },
      assignments: [],
      summary: {
        coursesToUpdate: 0,
        assignmentsToCreate: 0,
        assignmentsToUpdate: 0,
        assignmentsWithDiscoveredIds: 0,
        assignmentsToSkip: 0,
        partsToCreate: 0,
        partsToUpdate: 0,
        estimatedApiCalls: 0,
      },
      orphanedInVocareum: [],
      staleInConfig: [],
    });
  });

  it('should not report drift for equivalent submission_filters array vs object', async () => {
    getAssignmentMock.mockResolvedValue({
      id: 'asn-1',
      name: 'Lab 1',
      deleted: '0',
    });
    listPartsMock.mockResolvedValue([
      { id: 'part-1', seqnum: '0', name: 'Part 1', deleted: '0' },
    ]);
    getPartMock.mockResolvedValue({
      id: 'part-1',
      seqnum: '0',
      name: 'Part 1',
      deleted: '0',
      assignmentid: 'asn-1',
      courseid: '201303',
      submission_filters: { include: ['*.py'] },
    });
    // mapPartSettings normalizes remote submission_filters to the object form
    // that is equivalent to the local array form — return the normalized shape
    // so that comparePartSettings sees no drift.
    mapPartSettingsMock.mockReturnValue({ submission_filters: { include: ['*.py'] } });

    await pullCommand({ nonInteractive: true });

    expect(updateConfigMock).not.toHaveBeenCalled();
    expect(loggerSuccessMock).toHaveBeenCalledWith('No sync issues found.');
  });

  it('should warn when settings fetch fails for an assignment', async () => {
    getAssignmentMock.mockRejectedValue(new Error('network error'));

    // Unknown is not clean: the pull warns AND fails as partial (exit 6).
    await expect(pullCommand({ nonInteractive: true })).rejects.toMatchObject({ exitCode: 6 });

    expect(loggerWarnMock).toHaveBeenCalledWith(
      'Could not fetch settings for assignment "Lab 1" (ID: asn-1): network error'
    );
    expect(updateConfigMock).not.toHaveBeenCalled();
  });

  it('skips settings drift detection when global sync_settings is false', async () => {
    loadConfigMock.mockResolvedValue({
      ...config,
      publish_options: {
        ...config.publish_options!,
        sync_settings: false,
      },
    });

    await pullCommand({ nonInteractive: true });

    expect(getAssignmentMock).not.toHaveBeenCalled();
    expect(listPartsMock).not.toHaveBeenCalled();
    expect(updateConfigMock).not.toHaveBeenCalled();
    expect(loggerSuccessMock).toHaveBeenCalledWith('No sync issues found.');
  });
});

describe('pullCommand — unknown-only settings drift', () => {
  const config: Config = {
    version: '1.0',
    vocareum: {
      org_id: '1',
      course_id: '201303',
      template_assignment_id: 'tmpl-1',
      api_base_url: 'https://api.vocareum.com',
      excluded_assignments: [],
    },
    assignments: [
      {
        assignment_id: 'asn-1',
        name: 'Lab 1',
        path: 'lab1',
        create_from_template: false,
        settings: { nosubmit: false },
        parts: [
          {
            part_id: 'part-1',
            path: 'part1',
            settings: {},
          },
        ],
      },
    ],
    publish_options: {
      on_missing_id: 'skip',
      auto_commit: false,
      abort_on_error: false,
      sync_deletes: false,
      exclude_patterns: [],
    },
    publish_history: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VOCAREUM_API_KEY = 'token';
    isCIMock.mockReturnValue(false);
    loadConfigMock.mockResolvedValue(config);
    updateConfigMock.mockResolvedValue(undefined);
    reconcileMock.mockResolvedValue({
      course: { type: 'skip' },
      assignments: [],
      orphanedInVocareum: [],
      staleInConfig: [],
    });
    getAssignmentMock.mockResolvedValue({
      id: 'asn-1',
      name: 'Lab 1',
      deleted: '0',
      courseid: '201303',
    });
    listPartsMock.mockResolvedValue([
      { id: 'part-1', seqnum: '0', name: 'Part 1', deleted: '0' },
    ]);
    getPartMock.mockResolvedValue({
      id: 'part-1',
      seqnum: '0',
      name: 'Part 1',
      deleted: '0',
      assignmentid: 'asn-1',
      courseid: '201303',
    });
  });

  it('calls updateConfig with remote settings (including _unknown_settings) when only unknowns differ — batch mode', async () => {
    // Remote assignment has a new unknown field; known fields identical to local
    mapAssignmentSettingsMock.mockReturnValue({
      nosubmit: false,
      _unknown_settings: { vendor_flag: true },
    });
    // No known-field diff in parts
    mapPartSettingsMock.mockReturnValue({});

    await pullCommand({ batch: true });

    expect(updateConfigMock).toHaveBeenCalled();
    const callArg = updateConfigMock.mock.calls[0][1];
    const updatedAssignment = callArg.assignments?.find(
      (a: { path: string }) => a.path === 'lab1',
    );
    expect(updatedAssignment).toBeDefined();
    expect(updatedAssignment.settings).toMatchObject({
      nosubmit: false,
      _unknown_settings: { vendor_flag: true },
    });
  });

  it('clears local _unknown_settings when remote no longer returns any unknowns (stale unknowns)', async () => {
    // Local has _unknown_settings; remote no longer returns any unknown field.
    const configWithStaleUnknown: Config = {
      ...config,
      assignments: [
        {
          ...config.assignments[0],
          settings: {
            nosubmit: false,
            _unknown_settings: { stale_field: true },
          },
        },
      ],
    };
    loadConfigMock.mockResolvedValue(configWithStaleUnknown);
    // Remote returns only known fields — no _unknown_settings attached by the mapper.
    mapAssignmentSettingsMock.mockReturnValue({ nosubmit: false });
    mapPartSettingsMock.mockReturnValue({});

    await pullCommand({ batch: true });

    expect(updateConfigMock).toHaveBeenCalled();
    const callArg = updateConfigMock.mock.calls[0][1];
    const updatedAssignment = callArg.assignments?.find(
      (a: { path: string }) => a.path === 'lab1',
    );
    expect(updatedAssignment).toBeDefined();
    // _unknown_settings must be ABSENT in the merged settings (stale cleared).
    expect(updatedAssignment.settings).not.toHaveProperty('_unknown_settings');
    expect(updatedAssignment.settings.nosubmit).toBe(false);
  });

  it('does NOT report drift when local and remote _unknown_settings are identical', async () => {
    // Both local and remote have the same unknown — no drift expected
    const configWithUnknown: Config = {
      ...config,
      assignments: [
        {
          ...config.assignments[0],
          settings: {
            nosubmit: false,
            _unknown_settings: { vendor_flag: true },
          },
        },
      ],
    };
    loadConfigMock.mockResolvedValue(configWithUnknown);
    mapAssignmentSettingsMock.mockReturnValue({
      nosubmit: false,
      _unknown_settings: { vendor_flag: true },
    });
    mapPartSettingsMock.mockReturnValue({});

    await pullCommand({ nonInteractive: true });

    expect(updateConfigMock).not.toHaveBeenCalled();
    expect(loggerSuccessMock).toHaveBeenCalledWith('No sync issues found.');
  });

  it('moves legacy top-level observed settings into _observed_settings during pull', async () => {
    const configWithLegacyObserved: Config = {
      ...config,
      assignments: [
        {
          ...config.assignments[0],
          settings: {
            nosubmit: false,
            description: 'Remote description',
          },
        },
      ],
    };
    loadConfigMock.mockResolvedValue(configWithLegacyObserved);
    mapAssignmentSettingsMock.mockReturnValue({
      nosubmit: false,
      _observed_settings: { description: 'Remote description' },
    });
    mapPartSettingsMock.mockReturnValue({});

    await pullCommand({ batch: true });

    expect(updateConfigMock).toHaveBeenCalled();
    const callArg = updateConfigMock.mock.calls[0][1];
    const updatedAssignment = callArg.assignments?.find(
      (a: { path: string }) => a.path === 'lab1',
    );
    expect(updatedAssignment?.settings).toMatchObject({
      nosubmit: false,
      _observed_settings: { description: 'Remote description' },
    });
    expect(updatedAssignment?.settings).not.toHaveProperty('description');
  });
});

describe('pullCommand — reporter lifecycle', () => {
  const minimalConfig = {
    version: '1.0',
    vocareum: { org_id: '1', course_id: '1', api_base_url: 'https://api.vocareum.com' },
    assignments: [{
      assignment_id: 'a1',
      name: 'Lab 1', path: 'lab1',
      create_from_template: false,
      parts: [],
    }],
    publish_history: [],
    publish_options: {
      on_missing_id: 'skip', auto_commit: false, abort_on_error: false,
      sync_deletes: false, exclude_patterns: [],
    },
  };

  const emptyReconcileResult = {
    course: { type: 'skip' },
    assignments: [],
    orphanedInVocareum: [],
    staleInConfig: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VOCAREUM_API_KEY = 'token';
    isCIMock.mockReturnValue(false);
    mapAssignmentSettingsMock.mockReturnValue({});
    mapPartSettingsMock.mockReturnValue({});
  });

  it('calls reporter.printSummary even when an internal step throws', async () => {
    const printSpy = vi.spyOn(UnknownFieldReporter.prototype, 'printSummary');
    loadConfigMock.mockRejectedValue(new Error('config bad'));

    await expect(pullCommand({ config: 'vocareum.yaml' })).rejects.toThrow();
    expect(printSpy).toHaveBeenCalledTimes(1);
    printSpy.mockRestore();
  });

  it('threads the reporter into detectSettingsDrift', async () => {
    loadConfigMock.mockResolvedValue(minimalConfig);
    reconcileMock.mockResolvedValue(emptyReconcileResult);
    getAssignmentMock.mockResolvedValue({
      id: 'a1', courseid: '1', name: 'Lab 1', deleted: '0',
    });
    listPartsMock.mockResolvedValue([]);

    await pullCommand({ config: 'vocareum.yaml', nonInteractive: true });

    expect(mapAssignmentSettingsMock).toHaveBeenCalled();
    const secondArg = mapAssignmentSettingsMock.mock.calls[0][1];
    expect(secondArg).toBeInstanceOf(UnknownFieldReporter);
  });
});

describe('pullCommand resolves throttle before using the client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VOCAREUM_API_KEY = 'token';
    isCIMock.mockReturnValue(false);
    loadConfigMock.mockResolvedValue({
      version: '1.0',
      vocareum: { org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com' },
      assignments: [],
      publish_options: {},
      publish_history: [],
    });
    vi.mocked(resolveThrottle).mockReturnValue({ maxConcurrency: 1, minIntervalMs: 0, jitter: false });
  });

  it('does not construct the client or call reconcile when throttle resolution throws', async () => {
    vi.mocked(resolveThrottle).mockImplementationOnce(() => { throw new Error('bad throttle env'); });
    await expect(pullCommand({ nonInteractive: true })).rejects.toThrow('bad throttle env');
    expect(vi.mocked(VocareumClient)).not.toHaveBeenCalled();
    expect(reconcileMock).not.toHaveBeenCalled();
  });
});

describe('pullCommand content-drift gating', () => {
  const twoAssignmentConfig: Config = {
    version: '1.0',
    vocareum: { org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com', excluded_assignments: [] },
    assignments: [
      { assignment_id: 'a-lab1', name: 'lab1', path: 'lab1', create_from_template: false, settings: {},
        parts: [{ part_id: 'p1', path: 'part1', settings: {} }] },
      { assignment_id: 'a-lab2', name: 'lab2', path: 'lab2', create_from_template: false, settings: {},
        parts: [{ part_id: 'p2', path: 'part1', settings: {} }] },
    ],
    publish_options: { on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false, exclude_patterns: [] },
    publish_history: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VOCAREUM_API_KEY = 'token';
    isCIMock.mockReturnValue(false);
    // Settings drift is out of scope here. Skip it the honest way: a settings
    // read that FAILS now makes the pull incomplete (exit 6), as it should.
    loadConfigMock.mockResolvedValue({
      ...twoAssignmentConfig,
      publish_options: { ...twoAssignmentConfig.publish_options, sync_settings: false },
    });
    updateConfigMock.mockResolvedValue(undefined);
    getAssignmentMock.mockRejectedValue(new Error('settings are not read in these tests'));
    reconcileMock.mockResolvedValue({
      config: twoAssignmentConfig, course: { type: 'skip' }, assignments: [],
      summary: { coursesToUpdate: 0, assignmentsToCreate: 0, assignmentsToUpdate: 0, assignmentsWithDiscoveredIds: 0, assignmentsToSkip: 0, partsToCreate: 0, partsToUpdate: 0, estimatedApiCalls: 0 },
      orphanedInVocareum: [], staleInConfig: [],
    });
    vi.mocked(downloadContent).mockResolvedValue({});
  });

  it('bare pull does NOT download content for drift', async () => {
    await pullCommand({ nonInteractive: true });
    expect(vi.mocked(downloadContent)).not.toHaveBeenCalled();
  });

  it('--content downloads content for all linked parts', async () => {
    await pullCommand({ nonInteractive: true, content: true });
    expect(vi.mocked(downloadContent)).toHaveBeenCalled();
    const courseIds = vi.mocked(downloadContent).mock.calls.map((c) => c[2]); // assignmentId arg
    expect(new Set(courseIds)).toEqual(new Set(['a-lab1', 'a-lab2']));
  });

  it('--content --assignment lab1 downloads only lab1 parts', async () => {
    await pullCommand({ nonInteractive: true, content: true, assignment: ['lab1'] });
    expect(vi.mocked(downloadContent)).toHaveBeenCalled();
    const assignmentIds = vi.mocked(downloadContent).mock.calls.map((c) => c[2]);
    expect(new Set(assignmentIds)).toEqual(new Set(['a-lab1']));
  });

  it('X6 (gate): a pull whose only work is a hash refresh still reaches apply', async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-pull-refresh-'));
    try {
      await fs.mkdir(path.join(workspace, 'lab1', 'part1', 'startercode'), { recursive: true });
      await fs.writeFile(path.join(workspace, 'lab1', 'part1', 'startercode', 'a.txt'), 'same');
      vi.mocked(downloadContent).mockResolvedValue({ 'startercode/a.txt': Buffer.from('same') });

      await pullCommand({ nonInteractive: true, content: true, assignment: ['lab1'], root: workspace });

      expect(loggerSuccessMock).not.toHaveBeenCalledWith('No sync issues found.');
      expect(updateConfigMock).toHaveBeenCalledTimes(1);
      const state = updateConfigMock.mock.calls[0][1].publish_history[0].content_state as Record<string, string>;
      expect(Object.keys(state)).toEqual([path.join('lab1', 'part1', 'startercode')]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it('FW1a: only a link into a dot path differs → not "No sync issues found"; Not written, exit 6', async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-pull-hidden-alias-'));
    try {
      const part = path.join(workspace, 'lab1', 'part1');
      await fs.mkdir(path.join(part, '.private'), { recursive: true });
      await fs.writeFile(path.join(part, '.private', 'key'), 'SECRET');
      await fs.mkdir(path.join(part, 'startercode'), { recursive: true });
      await fs.writeFile(path.join(part, 'startercode', 'a.txt'), 'same');
      await fs.symlink('../.private', path.join(part, 'startercode', 'alias'));
      vi.mocked(downloadContent).mockResolvedValue({
        'startercode/a.txt': Buffer.from('same'),
        'startercode/alias/key': Buffer.from('REMOTE'),
      });

      for (const mode of [{ nonInteractive: true }, { batch: true }]) {
        await expect(pullCommand({ ...mode, content: true, assignment: ['lab1'], root: workspace }))
          .rejects.toMatchObject({ exitCode: 6 });
      }
      expect(loggerSuccessMock).not.toHaveBeenCalledWith('No sync issues found.');
      expect(await fs.readFile(path.join(part, '.private', 'key'), 'utf8')).toBe('SECRET');
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });

  it('does not read local drift-comparison files through symlinks escaping the part directory', async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-pull-read-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-pull-outside-'));
    try {
      await fs.mkdir(path.join(workspace, 'lab1', 'part1'), { recursive: true });
      await fs.writeFile(path.join(outside, 'secret.txt'), 'outside');
      await fs.symlink(outside, path.join(workspace, 'lab1', 'part1', 'startercode'));
      vi.mocked(downloadContent).mockResolvedValue({
        'startercode/secret.txt': Buffer.from('remote'),
      });

      await pullCommand({
        nonInteractive: true,
        content: true,
        assignment: ['lab1'],
        root: workspace,
      });

      // The escaping symlink file is skipped (never read/compared/restored) with a
      // targeted per-file warning — the rest of the drift check is NOT aborted.
      // The warning carries the symlink_skipped diagnostic's data as metadata.
      expect(loggerWarnMock).toHaveBeenCalledWith(
        expect.stringContaining('Skipping "startercode/secret.txt" in content drift check'),
        expect.objectContaining({ path: 'startercode/secret.txt', reason: 'escapes_part' }),
      );
      expect(loggerWarnMock).toHaveBeenCalledWith(
        expect.stringContaining('path escapes the local part directory through a symlink'),
        expect.anything(),
      );
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

describe('pullCommand --json', () => {
  const emptyConfig: Config = {
    version: '1.0',
    vocareum: {
      org_id: '1',
      course_id: '201303',
      api_base_url: 'https://api.vocareum.com',
      excluded_assignments: [],
    },
    assignments: [],
    publish_options: {
      on_missing_id: 'skip',
      auto_commit: false,
      abort_on_error: false,
      sync_deletes: false,
      exclude_patterns: [],
    },
    publish_history: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VOCAREUM_API_KEY = 'token';
    isCIMock.mockReturnValue(false);
    loadConfigMock.mockResolvedValue(emptyConfig);
    updateConfigMock.mockResolvedValue(undefined);
    reconcileMock.mockResolvedValue({
      config: emptyConfig,
      course: { type: 'skip' },
      assignments: [],
      summary: {
        coursesToUpdate: 0,
        assignmentsToCreate: 0,
        assignmentsToUpdate: 0,
        assignmentsWithDiscoveredIds: 0,
        assignmentsToSkip: 0,
        partsToCreate: 0,
        partsToUpdate: 0,
        estimatedApiCalls: 0,
      },
      orphanedInVocareum: [],
      staleInConfig: [],
    });
  });

  it('writes one pull envelope for a no-op pull', async () => {
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      await pullCommand({ json: true });
    } finally {
      stdoutSpy.mockRestore();
    }

    expect(chunks).toHaveLength(1);
    const doc = JSON.parse(chunks[0]) as {
      schema_version: string;
      command: string;
      result: string;
      payload: { payload_schema_version: number; applied: { importsFailed: number; filesNotDownloaded: number } };
      error: unknown;
    };
    expect(doc.schema_version).toBe('1.2');
    expect(doc.command).toBe('pull');
    expect(doc.result).toBe('no-op');
    expect(doc.payload.payload_schema_version).toBe(2);
    expect((doc.payload.applied as { hashesRefreshed?: number }).hashesRefreshed).toBe(0);
    expect(doc.payload.applied.importsFailed).toBe(0);
    expect(doc.payload.applied.filesNotDownloaded).toBe(0);
    expect(doc.error).toBeNull();
  });
});

// Field report (1.3.7): `pull --non-interactive --content` printed "Skipping
// content drift check …" and then "✓ No sync issues found." while 1,374 files
// were missing locally. A skipped check is unknown, not clean, and must fail.
describe('pullCommand — incomplete content drift check', () => {
  const config: Config = {
    version: '1.0',
    vocareum: { org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com', excluded_assignments: [] },
    assignments: [
      { assignment_id: 'a-lab1', name: 'lab1', path: 'lab1', create_from_template: false, settings: {},
        parts: [{ part_id: 'p1', path: 'part1', settings: {} }] },
    ],
    publish_options: { on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false, exclude_patterns: [] },
    publish_history: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VOCAREUM_API_KEY = 'token';
    isCIMock.mockReturnValue(false);
    loadConfigMock.mockResolvedValue(config);
    getAssignmentMock.mockResolvedValue({ assignments: [{ id: 'a-lab1', name: 'lab1' }] });
    mapAssignmentSettingsMock.mockReturnValue({});
    mapPartSettingsMock.mockReturnValue({});
    listPartsMock.mockResolvedValue([]);
    reconcileMock.mockResolvedValue({
      config, course: { type: 'skip' }, assignments: [],
      summary: { coursesToUpdate: 0, assignmentsToCreate: 0, assignmentsToUpdate: 0, assignmentsWithDiscoveredIds: 0, assignmentsToSkip: 0, partsToCreate: 0, partsToUpdate: 0, estimatedApiCalls: 0 },
      orphanedInVocareum: [], staleInConfig: [],
    });
  });

  it('a skipped check exits 6 (partial) and never prints "No sync issues found"', async () => {
    vi.mocked(downloadContent).mockRejectedValue(new Error('specified file does not exist startercode.0/py3.10-exercises'));
    const { logger } = await import('../../src/utils/logger');

    const run = pullCommand({ nonInteractive: true, content: true });
    await expect(run).rejects.toMatchObject({
      name: 'CommandFailureError',
      // Per-item failure: partial (exit 6), the same code --json gives.
      exitCode: 6,
      message: expect.stringMatching(/Pull incomplete: content drift check skipped for 1 assignment\(s\): "lab1"/),
    });
    expect(loggerSuccessMock).not.toHaveBeenCalledWith('No sync issues found.');
    // Logged once by the command (AGENTS.md #14); the entrypoint does not re-log.
    expect(vi.mocked(logger.error)).toHaveBeenCalledTimes(1);
  });

  it('an assignment whose settings cannot be read is unknown, not clean: exit 6, no "No sync issues"', async () => {
    // Before: the settings read failed (e.g. Vocareum overloaded past the
    // retries), the pull warned, printed "No sync issues found." and exited 0.
    getAssignmentMock.mockRejectedValue(new Error('Vocareum is overloaded: VOCAREUM-ERROR: heavy traffic'));
    const run = pullCommand({ nonInteractive: true });
    await expect(run).rejects.toMatchObject({
      name: 'CommandFailureError',
      exitCode: 6,
      message: expect.stringMatching(/settings could not be read for 1 assignment\(s\): "lab1"/),
    });
    expect(loggerSuccessMock).not.toHaveBeenCalledWith('No sync issues found.');
  });

  it('a check that completes with no drift is still clean and exits 0', async () => {
    vi.mocked(downloadContent).mockResolvedValue({});
    await expect(pullCommand({ nonInteractive: true, content: true })).resolves.toBeUndefined();
    expect(loggerSuccessMock).toHaveBeenCalledWith('No sync issues found.');
  });
});

describe('pullCommand --batch — import that could not download every file', () => {
  it('keeps the import, prints "Not downloaded", and exits 6 (partial)', async () => {
    vi.clearAllMocks();
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-pull-incomplete-'));
    try {
      const config: Config = {
        version: '1.0',
        vocareum: { org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com', excluded_assignments: [] },
        assignments: [],
        publish_options: { on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false, exclude_patterns: [] },
        publish_history: [],
      };
      process.env.VOCAREUM_API_KEY = 'token';
      isCIMock.mockReturnValue(false);
      loadConfigMock.mockResolvedValue(config);
      updateConfigMock.mockResolvedValue(undefined);
      reconcileMock.mockResolvedValue({
        config, course: { type: 'skip' }, assignments: [],
        summary: { coursesToUpdate: 0, assignmentsToCreate: 0, assignmentsToUpdate: 0, assignmentsWithDiscoveredIds: 0, assignmentsToSkip: 0, partsToCreate: 0, partsToUpdate: 0, estimatedApiCalls: 0 },
        orphanedInVocareum: [{ type: 'assignment', id: 'a-1', name: 'CD15315 v2', message: 'orphan' }],
        staleInConfig: [],
      });
      getAssignmentMock.mockResolvedValue({ assignments: [{ id: 'a-1', name: 'CD15315 v2' }] });
      mapAssignmentSettingsMock.mockReturnValue({});
      mapPartSettingsMock.mockReturnValue({});
      listPartsMock.mockResolvedValue([{ id: 'p-1', name: 'Part 1', seqnum: '0', deleted: '0' }]);
      getPartMock.mockResolvedValue({ parts: [{ id: 'p-1', name: 'Part 1' }] });
      vi.mocked(downloadContent).mockImplementation(async (...args: unknown[]) => {
        const opts = args[7] as { failures?: Array<{ path: string; reason: string }> } | undefined;
        opts?.failures?.push({ path: 'startercode/py3.10-exercises', reason: 'r' });
        return { 'startercode/README.md': Buffer.from('readme') };
      });
      const { logger } = await import('../../src/utils/logger');

      await expect(pullCommand({ batch: true, root: workspace, config: path.join(workspace, 'vocareum.yaml') }))
        .rejects.toMatchObject({ exitCode: 6, message: expect.stringMatching(/1 file\(s\) could not be downloaded/) });

      expect(vi.mocked(logger.plain)).toHaveBeenCalledWith('  Not downloaded:  1');
      // What did arrive is written and the assignment is saved to config.
      expect(await fs.readFile(path.join(workspace, 'cd15315-v2', 'startercode', 'README.md'), 'utf8')).toBe('readme');
      expect(updateConfigMock).toHaveBeenCalled();
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});

describe('pullCommand --batch — import that fails outright', () => {
  it('prints "Import failed" and exits 6 (partial) instead of 0', async () => {
    vi.clearAllMocks();
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-pull-failed-'));
    try {
      const config: Config = {
        version: '1.0',
        vocareum: { org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com', excluded_assignments: [] },
        assignments: [],
        publish_options: { on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false, exclude_patterns: [] },
        publish_history: [],
      };
      process.env.VOCAREUM_API_KEY = 'token';
      isCIMock.mockReturnValue(false);
      loadConfigMock.mockResolvedValue(config);
      reconcileMock.mockResolvedValue({
        config, course: { type: 'skip' }, assignments: [],
        summary: { coursesToUpdate: 0, assignmentsToCreate: 0, assignmentsToUpdate: 0, assignmentsWithDiscoveredIds: 0, assignmentsToSkip: 0, partsToCreate: 0, partsToUpdate: 0, estimatedApiCalls: 0 },
        orphanedInVocareum: [{ type: 'assignment', id: 'a-1', name: 'Big Course', message: 'orphan' }],
        staleInConfig: [],
      });
      getAssignmentMock.mockResolvedValue({ assignments: [{ id: 'a-1', name: 'Big Course' }] });
      mapAssignmentSettingsMock.mockReturnValue({});
      mapPartSettingsMock.mockReturnValue({});
      listPartsMock.mockResolvedValue([{ id: 'p-1', name: 'Part 1', seqnum: '0', deleted: '0' }]);
      getPartMock.mockResolvedValue({ parts: [{ id: 'p-1', name: 'Part 1' }] });
      vi.mocked(downloadContent).mockRejectedValue(new Error('Download limit exceeded: listed 5001 files'));
      const { logger } = await import('../../src/utils/logger');

      await expect(pullCommand({ batch: true, root: workspace, config: path.join(workspace, 'vocareum.yaml') }))
        .rejects.toMatchObject({ exitCode: 6, message: expect.stringMatching(/1 import\(s\) failed/) });
      expect(vi.mocked(logger.plain)).toHaveBeenCalledWith('  Import failed:   1');
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});


describe('pullCommand — layout_unproven once per run', () => {
  it('one unproven drift part and one unproven imported part → exactly one layout_unproven naming both', async () => {
    vi.clearAllMocks();
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'voc-pull-unproven-'));
    try {
      const config: Config = {
        version: '1.0',
        vocareum: { org_id: '1', course_id: 'c1', api_base_url: 'https://api.vocareum.com', excluded_assignments: [] },
        assignments: [{ assignment_id: 'a-lab1', name: 'lab1', path: 'lab1', create_from_template: false, settings: {},
          parts: [{ part_id: 'p1', path: 'part1', settings: {} }] }],
        publish_options: { on_missing_id: 'skip', auto_commit: false, abort_on_error: false, sync_deletes: false, sync_settings: false, exclude_patterns: [] },
        publish_history: [],
      };
      process.env.VOCAREUM_API_KEY = 'token';
      isCIMock.mockReturnValue(false);
      loadConfigMock.mockResolvedValue(config);
      updateConfigMock.mockResolvedValue(undefined);
      reconcileMock.mockResolvedValue({
        config, course: { type: 'skip' }, assignments: [],
        summary: { coursesToUpdate: 0, assignmentsToCreate: 0, assignmentsToUpdate: 0, assignmentsWithDiscoveredIds: 0, assignmentsToSkip: 0, partsToCreate: 0, partsToUpdate: 0, estimatedApiCalls: 0 },
        orphanedInVocareum: [{ type: 'assignment', id: 'a-2', name: 'Orphan Two', message: 'orphan' }],
        staleInConfig: [],
      });
      getAssignmentMock.mockResolvedValue({ assignments: [{ id: 'a-2', name: 'Orphan Two' }] });
      mapAssignmentSettingsMock.mockReturnValue({});
      mapPartSettingsMock.mockReturnValue({});
      listPartsMock.mockResolvedValue([{ id: 'p-2', name: 'Part 1', seqnum: '0', deleted: '0' }]);
      getPartMock.mockResolvedValue({ parts: [{ id: 'p-2', name: 'Part 1' }] });
      vi.mocked(downloadContent).mockResolvedValue({});
      listDirectoryBoundedMock.mockRejectedValue(new Error('root listing down'));

      await pullCommand({ batch: true, content: true, root: workspace, config: path.join(workspace, 'vocareum.yaml') });

      const unproven = loggerWarnMock.mock.calls.map((c) => String(c[0]))
        .filter((m) => m.includes('could not confirm the workspace layout'));
      expect(unproven).toHaveLength(1);
      expect(unproven[0]).toContain('2 part(s)');
      expect(unproven[0]).toContain(path.join('lab1', 'part1'));
      expect(unproven[0]).toContain('orphan-two');
      // One listing per part for the whole run.
      expect(listDirectoryBoundedMock.mock.calls.map((c) => c[3]).sort()).toEqual(['p-2', 'p1']);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});
