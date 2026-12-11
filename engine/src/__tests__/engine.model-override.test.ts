import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMRequest, LLMResponse } from '@studio-foundation/contracts';
import { ProviderRegistry, ToolRegistry } from '@studio-foundation/runner';
import { PipelineEngine, type EngineConfig } from '../engine.js';
import { DirectEngineSpawner } from '../spawners/direct-engine-spawner.js';

class FakeProvider {
  readonly models: string[] = [];
  constructor(readonly name: string) {}

  async call(request: LLMRequest): Promise<LLMResponse> {
    this.models.push(request.model);
    return {
      content: '{}',
      tool_calls: [],
      finish_reason: 'stop',
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
  }
}

describe('engine — provider override and default model', () => {
  let dir: string;
  let local: FakeProvider;
  let cloud: FakeProvider;
  let mock: FakeProvider;

  const file = (path: string, body: string) => writeFileSync(join(dir, path), body);
  const pipeline = (name: string, stages: string) =>
    file(`pipelines/${name}.pipeline.yaml`, `name: ${name}\ndescription: test\nversion: 1\nstages:\n${stages}`);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'studio-model-override-'));
    mkdirSync(join(dir, 'agents'));
    mkdirSync(join(dir, 'pipelines'));
    file('agents/plain.agent.yaml', 'name: plain\n');
    file('agents/pinned.agent.yaml', 'name: pinned\nmodel: pinned-model\n');
    file('agents/compacting.agent.yaml',
      'name: compacting\nmodel: pinned-model\ncompact:\n  threshold_tokens: 1000\n  summarizer: plain\n');
    pipeline('simple', '  - name: one\n    kind: work\n    agent: plain\n');
    pipeline('pinned', '  - name: one\n    kind: work\n    agent: pinned\n');
    pipeline('late', '  - name: one\n    kind: work\n    agent: pinned\n  - name: two\n    kind: work\n    agent: plain\n');
    pipeline('early', '  - name: one\n    kind: work\n    agent: plain\n  - name: two\n    kind: work\n    agent: pinned\n');
    pipeline('grouped', '  - name: one\n    kind: work\n    agent: pinned\n  - group: g\n    max_iterations: 1\n    stages:\n      - name: two\n        kind: work\n        agent: plain\n      - name: three\n        kind: work\n        agent: pinned\n');
    pipeline('nested', '  - name: one\n    kind: work\n    agent: pinned\n  - call: two\n    pipeline: simple\n');
    pipeline('mapped', '  - name: one\n    kind: work\n    agent: pinned\n  - map: two\n    over: input.items\n    pipeline: simple\n');
    pipeline('compacting', '  - name: one\n    kind: work\n    agent: compacting\n');
    local = new FakeProvider('local');
    cloud = new FakeProvider('cloud');
    mock = new FakeProvider('mock');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (name: string, overrides: Partial<EngineConfig>, input: Record<string, unknown> = {}) => {
    const providerRegistry = new ProviderRegistry();
    for (const p of [local, cloud, mock]) providerRegistry.register(p as never);
    const config: EngineConfig = {
      configsDir: dir,
      providerRegistry,
      toolRegistry: new ToolRegistry(),
      defaultProvider: 'local',
      defaultModel: 'local-model',
      ...overrides,
    };
    return new PipelineEngine({ ...config, spawner: new DirectEngineSpawner(config) })
      .run({ pipeline: name, userInput: { topic: 'go' }, ...input });
  };

  it.each(['simple', 'late', 'grouped', 'nested', 'mapped', 'compacting'])(
    'refuses a mismatched provider before any call (%s)',
    async (name) => {
      const error = await run(name, { providerOverride: 'cloud' }).catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/'cloud'.*'local-model'.*--model/);
      expect(cloud.models).toEqual([]);
      expect(local.models).toEqual([]);
    },
  );

  it('sends the overriding model to every stage, pinned or nested', async () => {
    const result = await run('nested', { providerOverride: 'cloud', modelOverride: 'cloud-model' });
    expect(result.status).toBe('success');
    expect(cloud.models).toEqual(['cloud-model', 'cloud-model']);
  });

  it('overrides the model with no provider override', async () => {
    await run('pinned', { modelOverride: 'other' });
    expect(local.models).toEqual(['other']);
  });

  it('keeps the model an agent names itself', async () => {
    await run('pinned', { providerOverride: 'cloud' });
    expect(cloud.models).toEqual(['pinned-model']);
  });

  it('does not check the mock provider', async () => {
    await run('simple', { providerOverride: 'mock' });
    expect(mock.models).toEqual(['local-model']);
  });

  it.each([{}, { providerOverride: 'local' }])('uses the default model on the default provider (%o)', async (o) => {
    await run('simple', o);
    expect(local.models).toEqual(['local-model']);
  });

  it('ignores stages a resumed run skips', async () => {
    await run('early', { providerOverride: 'cloud' }, { resumeFromStage: 'two' });
    expect(cloud.models).toEqual(['pinned-model']);
  });
});
