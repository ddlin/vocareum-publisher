/**
 * Validates the structural contract of action.yml without needing the npm
 * package published.  Catches drift between the composite action definition
 * and the CLI inputs/flags it delegates to.
 *
 * Assertions are grounded in the CURRENT action.yml — run `git diff` after
 * modifying either file to spot new drift.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, writeFileSync, mkdtempSync, chmodSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import * as yaml from 'js-yaml';

const ACTION_YML = join(__dirname, '../../action.yml');

interface ActionInput {
  description: string;
  required?: boolean;
  default?: string;
}

interface ActionStep {
  name?: string;
  id?: string;
  shell?: string;
  run?: string;
  env?: Record<string, string>;
}

interface ActionYml {
  name: string;
  description: string;
  inputs: Record<string, ActionInput>;
  outputs: Record<string, { description: string; value: string }>;
  runs: {
    using: string;
    steps: ActionStep[];
  };
}

const action = yaml.load(readFileSync(ACTION_YML, 'utf8')) as ActionYml;

describe('action.yml — structural contract', () => {
  it('is a composite action', () => {
    expect(action.runs).toBeDefined();
    expect(action.runs.using).toBe('composite');
  });

  it('has at least two steps (install + push)', () => {
    expect(Array.isArray(action.runs.steps)).toBe(true);
    expect(action.runs.steps.length).toBeGreaterThanOrEqual(2);
  });

  it('install step references vocareum-publisher', () => {
    const installStep = action.runs.steps[0];
    expect(installStep.run).toBeDefined();
    expect(installStep.run).toContain('vocareum-publisher');
  });

  it('install step installs and runs the vocgit CLI', () => {
    const installStep = action.runs.steps[0];
    expect(installStep.run).toContain('vocgit');
    expect(installStep.shell).toBe('bash');
  });

  it('push step invokes vocgit with the push subcommand', () => {
    const pushStep = action.runs.steps.find(s => s.id === 'push');
    expect(pushStep).toBeDefined();
    expect(pushStep!.run).toContain('vocgit');
    expect(pushStep!.run).toContain('push');
  });

  it('push step has shell: bash', () => {
    const pushStep = action.runs.steps.find(s => s.id === 'push');
    expect(pushStep!.shell).toBe('bash');
  });
});

describe('action.yml — declared inputs', () => {
  const EXPECTED_INPUTS = [
    'config-file',
    'root',
    'api-key',
    'auth',
    'client-id',
    'client-secret',
    'dry-run',
    'non-interactive',
    'assignment',
    'part',
    'force-all',
    'sync-deletes',
    'auto-commit',
    'verbose',
    'replace-hidden',
  ] as const;

  it('declares all expected inputs', () => {
    for (const input of EXPECTED_INPUTS) {
      expect(action.inputs, `input "${input}" should be declared`).toHaveProperty(input);
    }
  });

  it('config-file has a default of vocareum.yaml', () => {
    expect(action.inputs['config-file'].default).toBe('vocareum.yaml');
  });

  it('dry-run defaults to false', () => {
    expect(action.inputs['dry-run'].default).toBe('false');
  });

  it('non-interactive defaults to true (CI-safe)', () => {
    expect(action.inputs['non-interactive'].default).toBe('true');
  });

  it('auth defaults to token', () => {
    expect(action.inputs['auth'].default).toBe('token');
  });
});

describe('action.yml — input wiring to push step env', () => {
  const pushStep = action.runs.steps.find(s => s.id === 'push');

  it('wires api-key to VOCAREUM_API_KEY', () => {
    expect(pushStep!.env?.['VOCAREUM_API_KEY']).toContain('inputs.api-key');
  });

  it('wires auth to VOCAREUM_AUTH_MODE', () => {
    expect(pushStep!.env?.['VOCAREUM_AUTH_MODE']).toContain('inputs.auth');
  });

  it('wires client-id to VOCAREUM_OAUTH_CLIENT_ID', () => {
    expect(pushStep!.env?.['VOCAREUM_OAUTH_CLIENT_ID']).toContain('inputs.client-id');
  });

  it('wires client-secret to VOCAREUM_OAUTH_CLIENT_SECRET', () => {
    expect(pushStep!.env?.['VOCAREUM_OAUTH_CLIENT_SECRET']).toContain('inputs.client-secret');
  });

  it('wires config-file to CONFIG_FILE', () => {
    expect(pushStep!.env?.['CONFIG_FILE']).toContain('inputs.config-file');
  });

  it('wires dry-run to DRY_RUN', () => {
    expect(pushStep!.env?.['DRY_RUN']).toContain('inputs.dry-run');
  });

  it('wires root to WORKSPACE_ROOT', () => {
    expect(pushStep!.env?.['WORKSPACE_ROOT']).toContain('inputs.root');
  });

  it('wires replace-hidden to REPLACE_HIDDEN', () => {
    expect(pushStep!.env?.['REPLACE_HIDDEN']).toContain('inputs.replace-hidden');
  });

  it('replace-hidden has no default (off unless set)', () => {
    expect(action.inputs['replace-hidden'].default).toBeUndefined();
    expect(action.inputs['replace-hidden'].required).toBe(false);
  });
});

/**
 * Runs the push step's real script with a stub `vocgit` that records its
 * arguments, so the flag mapping is tested as bash executes it.
 */
describe('action.yml — push step passes --replace-hidden', () => {
  const pushStep = action.runs.steps.find(s => s.id === 'push')!;

  function runPushStep(replaceHidden: string): string[] {
    const dir = mkdtempSync(join(tmpdir(), 'action-yml-'));
    try {
      const argsFile = join(dir, 'args');
      const stub = join(dir, 'vocgit');
      writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsFile}"\n`);
      chmodSync(stub, 0o755);
      const res = spawnSync('bash', ['-c', pushStep.run!], {
        env: {
          PATH: `${dir}:${process.env.PATH ?? ''}`,
          GITHUB_OUTPUT: join(dir, 'out'),
          CONFIG_FILE: 'vocareum.yaml', WORKSPACE_ROOT: '.', DRY_RUN: 'false', NON_INTERACTIVE: 'true',
          ASSIGNMENT: '', PART: '', FORCE_ALL: 'false', SYNC_DELETES: 'false', AUTO_COMMIT: 'false',
          VERBOSE: 'false', REPLACE_HIDDEN: replaceHidden,
        },
        encoding: 'utf8',
      });
      expect(res.status, res.stderr).toBe(0);
      return readFileSync(argsFile, 'utf8').split('\n').filter((l) => l.length > 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const replaceArgs = (args: string[]): string[] =>
    args.flatMap((a, i) => (a === '--replace-hidden' ? [args[i + 1]] : []));

  it('empty or blank input passes no --replace-hidden', () => {
    expect(runPushStep('')).not.toContain('--replace-hidden');
    expect(runPushStep('  \n \n')).not.toContain('--replace-hidden');
  });

  it('a single key is passed as given', () => {
    expect(replaceArgs(runPushStep('lab1/part1/startercode'))).toEqual(['lab1/part1/startercode']);
  });

  it('a comma-separated list is passed as one value for the CLI to split', () => {
    expect(replaceArgs(runPushStep('lab1/part1/startercode, scripts'))).toEqual(['lab1/part1/startercode, scripts']);
  });

  it('a multi-line block (one per line, trailing newline) becomes a comma-separated value', () => {
    expect(replaceArgs(runPushStep('lab1/part1/startercode\nscripts\n'))).toEqual(['lab1/part1/startercode,scripts']);
  });

  it('a value with spaces or shell characters stays one argument', () => {
    expect(replaceArgs(runPushStep('My Lab/part 1/startercode;$(x)'))).toEqual(['My Lab/part 1/startercode;$(x)']);
  });
});

describe('action.yml — outputs', () => {
  it('declares a success output', () => {
    expect(action.outputs).toHaveProperty('success');
  });

  it('success output value references the push step', () => {
    expect(action.outputs['success'].value).toContain('steps.push.outputs.success');
  });
});
