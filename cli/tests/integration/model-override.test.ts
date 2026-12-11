import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CLI_BIN = resolve(import.meta.dirname, '../../dist/index.js');

/** Every model reached the stub `claude` CLI through its `--model` argument. */
describe('--provider and --model', () => {
  let dir: string;
  let argsFile: string;

  const write = (path: string, body: string) => writeFileSync(join(dir, path), body);
  const config = (provider: string, model: string) =>
    write('.studio/config.yaml',
      `providers:\n  claude-code: {}\n  ollama: {}\ndefaults:\n  provider: ${provider}\n  model: ${model}\n`);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-model-override-'));
    argsFile = join(dir, 'claude-args');
    for (const d of ['.studio/agents', '.studio/pipelines', '.studio/contracts', 'bin']) {
      mkdirSync(join(dir, d), { recursive: true });
    }
    config('ollama', 'local-model');
    write('.studio/agents/a.agent.yaml', 'name: a\nsystem_prompt: hi\ntools: []\n');
    write('.studio/contracts/c.contract.yaml', 'name: c\nversion: 1\nschema:\n  required_fields: [summary]\n');
    write('.studio/pipelines/p.pipeline.yaml',
      'name: p\ndescription: test\nversion: 1\nstages:\n  - name: one\n    kind: work\n    agent: a\n    contract: c\n    ralph:\n      max_attempts: 1\n');
    write('.studio/mock.yaml', 'stages:\n  c:\n    output: { summary: ok }\n    tool_calls: []\n');
    write('bin/claude', `#!/bin/sh\nprintf '%s\\n' "$@" >> '${argsFile}'\nexit 1\n`);
    chmodSync(join(dir, 'bin/claude'), 0o755);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const studio = (...args: string[]) =>
    spawnSync(process.execPath, [CLI_BIN, ...args], {
      cwd: dir,
      env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
      encoding: 'utf-8',
      timeout: 20_000,
    });
  const run = (...args: string[]) => studio('run', 'p', '--input', 'x', ...args);
  const modelSent = () => {
    const args = readFileSync(argsFile, 'utf-8').split('\n');
    return args[args.indexOf('--model') + 1];
  };

  it('stops before any call when the default model is another provider\'s', () => {
    const result = run('--provider', 'claude-code');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/claude-code.*local-model.*--model/);
    expect(existsSync(argsFile)).toBe(false);
  }, 25_000);

  it('sends --model', () => {
    run('--provider', 'claude-code', '--model', 'chosen');
    expect(modelSent()).toBe('chosen');
  }, 25_000);

  it('runs the mock provider with no model check', () => {
    expect(run('--provider', 'mock').status).toBe(0);
  }, 25_000);

  it('uses the default model on the default provider', () => {
    config('claude-code', 'default-model');
    run('--provider', 'claude-code');
    expect(modelSent()).toBe('default-model');
  }, 25_000);

  it('applies the same rules to replay --restart', () => {
    const out = run('--provider', 'mock').stdout;
    const id = /Run ID: (\S+)/.exec(out)?.[1];
    expect(id).toBeTruthy();
    const replay = ['replay', id!, '--restart', '--stage', 'one', '--provider', 'claude-code'];

    const refused = studio(...replay);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/--model/);
    expect(existsSync(argsFile)).toBe(false);

    studio(...replay, '--model', 'chosen');
    expect(modelSent()).toBe('chosen');
  }, 60_000);
});
