import { describe, it, expect, vi } from 'vitest';
import { join } from 'node:path';
import { PipelineEngine, type EngineConfig } from '../../src/engine.js';
import { InMemoryRunStore } from '../../src/state/run-store.js';
import type {
  EngineEvents,
  PipelineCompleteEvent,
  StageCompleteEvent,
  StageRetryEvent,
} from '../../src/events.js';
import { ToolRegistry } from '@studio-foundation/runner';

// Provider mock that hangs forever unless the abort signal fires.
// Using a never-resolving inner promise means the abort is the ONLY way
// the test completes — no timing race possible.
function createHangingProvider() {
  return {
    name: 'anthropic',
    call: vi.fn().mockImplementation(
      (_req: unknown, _onToken: unknown, signal?: AbortSignal) => {
        if (signal?.aborted) {
          return Promise.reject(new DOMException('Aborted', 'AbortError'));
        }
        return new Promise<never>((_, reject) => {
          if (!signal) return; // never resolves (only reached if no signal)
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
    ),
  };
}

// Minimal mock for ProviderRegistry
function createMockProviderRegistry() {
  const mockProvider = {
    name: 'anthropic',
    call: vi.fn().mockResolvedValue({
      content: JSON.stringify({
        summary: 'Test summary',
        requirements: ['req1'],
        acceptance_criteria: ['ac1'],
        steps: ['step1'],
        files_to_modify: ['file.ts'],
        risks: ['none'],
        files_changed: ['file.ts'],
        status: 'pass',
        issues: [],
      }),
      tool_calls: [],
      finish_reason: 'stop',
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    }),
  };

  return {
    get: vi.fn().mockReturnValue(mockProvider),
    register: vi.fn(),
  };
}

// Minimal mock for ToolRegistry
function createMockToolRegistry() {
  return {
    register: vi.fn(),
    get: vi.fn(),
    has: vi.fn().mockReturnValue(false),
    list: vi.fn().mockReturnValue([]),
    toToolDefinitions: vi.fn().mockReturnValue([]),
    filter: vi.fn().mockReturnThis(),
    getActiveSnippets: vi.fn().mockReturnValue([]),
  };
}

const FIXTURES_DIR = join(import.meta.dirname, '..', 'fixtures');
const PROJECT_DIR = join(FIXTURES_DIR, 'test-project');
const PIPELINES_DIR = join(PROJECT_DIR, 'pipelines');
const AGENTS_DIR = join(PROJECT_DIR, 'agents');
const CONTRACTS_DIR = join(PROJECT_DIR, 'contracts');

// Create minimal test fixtures
import { mkdirSync, writeFileSync } from 'node:fs';

function setupTestFixtures() {
  mkdirSync(PIPELINES_DIR, { recursive: true });
  mkdirSync(AGENTS_DIR, { recursive: true });
  mkdirSync(CONTRACTS_DIR, { recursive: true });

  writeFileSync(join(PIPELINES_DIR, 'simple.pipeline.yaml'), `
name: simple
description: Simple test pipeline
version: 1
stages:
  - name: analysis
    kind: analysis
    agent: test-agent
    contract: test-contract
    ralph:
      max_attempts: 2
      retry_strategy: none
    context:
      include:
        - input
`);

  writeFileSync(join(PIPELINES_DIR, 'timeout-agent.pipeline.yaml'), `
name: timeout-agent
description: Agent stage with a short timeout_ms, for STU-1485
version: 1
stages:
  - name: analysis
    kind: analysis
    agent: test-agent
    contract: test-contract
    timeout_ms: 20
    ralph:
      max_attempts: 2
      retry_strategy: none
    context:
      include:
        - input
`);

  writeFileSync(join(PIPELINES_DIR, 'two-stage.pipeline.yaml'), `
name: two-stage
description: Two stage pipeline
version: 1
stages:
  - name: stage-1
    kind: analysis
    agent: test-agent
    ralph:
      max_attempts: 1
      retry_strategy: none
    context:
      include:
        - input
  - name: stage-2
    kind: planning
    agent: test-agent
    ralph:
      max_attempts: 1
      retry_strategy: none
    context:
      include:
        - input
        - previous_stage_output
`);

  writeFileSync(join(PIPELINES_DIR, 'approval-fail.pipeline.yaml'), `
name: approval-fail
description: Two-stage pipeline where stage-1 pauses for approval, default on_unavailable (STU-1653)
version: 1
stages:
  - name: stage-1
    kind: analysis
    agent: test-agent
    ralph:
      max_attempts: 1
      retry_strategy: none
    context:
      include:
        - input
    approval: {}
  - name: stage-2
    kind: planning
    agent: test-agent
    ralph:
      max_attempts: 1
      retry_strategy: none
    context:
      include:
        - input
        - previous_stage_output
`);

  writeFileSync(join(PIPELINES_DIR, 'approval-auto.pipeline.yaml'), `
name: approval-auto
description: Single-stage pipeline where stage-1 pauses for approval, auto-approve on_unavailable (STU-1653)
version: 1
stages:
  - name: stage-1
    kind: analysis
    agent: test-agent
    ralph:
      max_attempts: 1
      retry_strategy: none
    context:
      include:
        - input
    approval:
      on_unavailable: auto-approve
`);

  writeFileSync(join(AGENTS_DIR, 'test-agent.agent.yaml'), `
name: test-agent
provider: anthropic
model: claude-sonnet-4-20250514
temperature: 0.3
`);

  writeFileSync(join(CONTRACTS_DIR, 'test-contract.contract.yaml'), `
name: test-contract
version: 1
schema:
  required_fields:
    - summary
`);
  writeFileSync(join(PIPELINES_DIR, 'hook-output-template.pipeline.yaml'), `
name: hook-output-template
description: Pipeline that verifies on_stage_complete hook receives stage output as template context
version: 1
stages:
  - name: analysis
    kind: analysis
    agent: test-agent
    contract: test-contract
    hooks:
      on_stage_complete:
        - command: "sh -c 'echo {{output.files_changed}} | grep -qx file.ts'"
          on_failure: reject
    ralph:
      max_attempts: 1
      retry_strategy: none
    context:
      include:
        - input
`);
  writeFileSync(join(PIPELINES_DIR, 'hook-reject-on-failure.pipeline.yaml'), `
name: hook-reject-on-failure
description: Pipeline where on_stage_complete hook fails and rejects the stage
version: 1
stages:
  - name: analysis
    kind: analysis
    agent: test-agent
    contract: test-contract
    hooks:
      on_stage_complete:
        - command: "sh -c 'echo hook-error-output >&2; exit 1'"
          on_failure: reject
    ralph:
      max_attempts: 1
      retry_strategy: none
    context:
      include:
        - input
`);

  // Fixtures for maximum-only tool_calls contract
  writeFileSync(join(CONTRACTS_DIR, 'maximum-only.contract.yaml'), `
name: maximum-only
version: 1
schema:
  required_fields:
    - summary
tool_calls:
  maximum: 2
`);
  // Dedicated agent for maximum-only tests — declares test-tool so the whitelist allows it.
  writeFileSync(join(AGENTS_DIR, 'maximum-only-agent.agent.yaml'), `
name: maximum-only-agent
provider: anthropic
model: claude-sonnet-4-20250514
temperature: 0.3
tools:
  - test-tool
`);
  writeFileSync(join(PIPELINES_DIR, 'maximum-only.pipeline.yaml'), `
name: maximum-only
description: Pipeline with a contract that only sets maximum tool_calls
version: 1
stages:
  - name: analysis
    kind: analysis
    agent: maximum-only-agent
    contract: maximum-only
    ralph:
      max_attempts: 1
      retry_strategy: none
    context:
      include:
        - input
`);

  // Fixture for on_pipeline_start integration test
  writeFileSync(join(PIPELINES_DIR, 'with-startup.pipeline.yaml'), `
name: with-startup
description: Pipeline that exercises on_pipeline_start context injection
version: 1
on_pipeline_start:
  - command: "echo git-status-output"
    inject_as: git_status
stages:
  - name: analysis
    kind: analysis
    agent: test-agent
    contract: test-contract
    ralph:
      max_attempts: 1
      retry_strategy: none
    context:
      include:
        - input
        - pipeline_start_context
`);

  writeFileSync(join(PIPELINES_DIR, 'group-simple.pipeline.yaml'), `
name: group-simple
description: Pipeline with a simple group for cancellation testing
version: 1
stages:
  - group: review-loop
    max_iterations: 2
    stages:
      - name: review-stage-1
        kind: analysis
        agent: test-agent
        ralph:
          max_attempts: 1
          retry_strategy: none
        context:
          include:
            - input
      - name: review-stage-2
        kind: analysis
        agent: test-agent
        ralph:
          max_attempts: 1
          retry_strategy: none
        context:
          include:
            - input
`);

  // Fixtures for external validator (validates the REAL output via a command).
  writeFileSync(join(CONTRACTS_DIR, 'external-validator.contract.yaml'), `
name: external-validator
version: 1
schema:
  required_fields:
    - summary
validators:
  - name: summary-good
    command: |
      node -e "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const o=JSON.parse(s);const ok=o.summary==='good';process.stdout.write(JSON.stringify({valid:ok,errors:ok?[]:['summary must be good']}))})"
`);
  writeFileSync(join(PIPELINES_DIR, 'external-validator.pipeline.yaml'), `
name: external-validator
description: Pipeline whose contract validates the real output via an external command
version: 1
stages:
  - name: analysis
    kind: analysis
    agent: test-agent
    contract: external-validator
    ralph:
      max_attempts: 1
      retry_strategy: none
    context:
      include:
        - input
`);
}

// Setup fixtures before all tests
setupTestFixtures();

function createTestEngine(overrides: Partial<EngineConfig> = {}): PipelineEngine {
  return new PipelineEngine({
    configsDir: PROJECT_DIR,
    providerRegistry: createMockProviderRegistry() as any,
    toolRegistry: createMockToolRegistry() as any,
    db: new InMemoryRunStore(),
    ...overrides,
  });
}

describe('PipelineEngine', () => {
  it('runs a simple single-stage pipeline', async () => {
    const engine = createTestEngine();
    const result = await engine.run({
      pipeline: 'simple',
      input: 'Add a FAQ section',
    });

    expect(result.status).toBe('success');
    expect(result.pipeline_name).toBe('simple');
    expect(result.stages).toHaveLength(1);
    expect(result.stages[0].stage_name).toBe('analysis');
    expect(result.stages[0].status).toBe('success');
  });

  it('runs a multi-stage pipeline', async () => {
    const engine = createTestEngine();
    const result = await engine.run({
      pipeline: 'two-stage',
      input: 'Build feature X',
    });

    expect(result.status).toBe('success');
    expect(result.stages).toHaveLength(2);
    expect(result.stages[0].stage_name).toBe('stage-1');
    expect(result.stages[1].stage_name).toBe('stage-2');
  });

  it('persists run to store', async () => {
    const store = new InMemoryRunStore();
    const engine = createTestEngine({ db: store });

    const result = await engine.run({
      pipeline: 'simple',
      input: 'Test persist',
    });

    const stored = store.getPipelineRun(result.id);
    expect(stored).not.toBeNull();
    expect(stored!.id).toBe(result.id);
    expect(stored!.status).toBe('success');
  });

  it('emits lifecycle events', async () => {
    const events: string[] = [];
    const engineEvents: EngineEvents = {
      onPipelineStart: () => events.push('pipeline_start'),
      onPipelineComplete: () => events.push('pipeline_complete'),
      onStageStart: () => events.push('stage_start'),
      onStageComplete: () => events.push('stage_complete'),
    };

    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: createMockProviderRegistry() as any,
        toolRegistry: createMockToolRegistry() as any,
      },
      engineEvents
    );

    await engine.run({ pipeline: 'simple', input: 'test events' });

    expect(events).toEqual([
      'pipeline_start',
      'stage_start',
      'stage_complete',
      'pipeline_complete',
    ]);
  });

  it('stops pipeline on stage failure (validation fails)', async () => {
    // Provider returns output missing required 'summary' field
    const badProvider = {
      name: 'anthropic',
      call: vi.fn().mockResolvedValue({
        content: JSON.stringify({ no_summary: true }),
        tool_calls: [],
        finish_reason: 'stop',
      }),
    };

    const engine = createTestEngine({
      providerRegistry: { get: vi.fn().mockReturnValue(badProvider), register: vi.fn() } as any,
    });

    const result = await engine.run({
      pipeline: 'simple',
      input: 'This should fail validation',
    });

    expect(result.status).toBe('failed');
    expect(result.stages[0].status).toBe('failed');
  });

  it('records the last attempt\'s validation failures as the agent run\'s error on exhaustion (STU-1483)', async () => {
    // Provider returns output missing required 'summary' field on every attempt,
    // so ralph exhausts its 2 attempts on a contract rejection. The agent itself
    // never errors — until this fix the exhausted attempt's agent_run.error stayed
    // undefined, which is exactly what made a parent `map` stage report
    // "no error recorded" for a contract rejection.
    const badProvider = {
      name: 'anthropic',
      call: vi.fn().mockResolvedValue({
        content: JSON.stringify({ no_summary: true }),
        tool_calls: [],
        finish_reason: 'stop',
      }),
    };

    const engine = createTestEngine({
      providerRegistry: providerRegistryOf(badProvider),
    });

    const result = await engine.run({
      pipeline: 'simple',
      input: 'This should exhaust retries',
    });

    expect(result.status).toBe('failed');
    const agentRuns = result.stages[0].tasks[0].agent_runs;
    expect(agentRuns).toHaveLength(2);
    expect(agentRuns[0].error).toBeUndefined(); // retried attempt — not the final word
    expect(agentRuns[1].error).toBeDefined();
    expect(agentRuns[1].error).toContain('summary');
    expect(result.stages[0].attempts).toBe(2); // STU-1287: exposed on the record, not only the event
  });

  it('fails the stage after one attempt when the agent calls a tool outside its list (STU-2205)', async () => {
    const provider = {
      name: 'anthropic',
      call: vi.fn().mockResolvedValue({
        content: '',
        tool_calls: [{ id: 'call-1', name: 'other-tool', arguments: {} }],
        finish_reason: 'tool_calls',
      }),
    };
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: 'other-tool',
      description: 'registered, but not in test-agent\'s list',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ success: true, output: 'ok' }),
    });

    const engine = createTestEngine({ providerRegistry: providerRegistryOf(provider), toolRegistry });
    const result = await engine.run({ pipeline: 'simple', input: 'x' });

    expect(result.stages[0].status).toBe('failed');
    expect(result.stages[0].attempts).toBe(1); // the pipeline allows 2
    expect(provider.call).toHaveBeenCalledTimes(1);
    expect(result.stages[0].tasks[0].agent_runs[0].error).toContain("'other-tool'");
  });

  it('fails the stage when an external validator rejects the real output', async () => {
    // required_fields [summary] is satisfied, but the external validator rejects
    // because summary !== 'good'. Without the hook this run would succeed.
    const badProvider = {
      name: 'anthropic',
      call: vi.fn().mockResolvedValue({
        content: JSON.stringify({ summary: 'bad' }),
        tool_calls: [],
        finish_reason: 'stop',
      }),
    };
    const engine = createTestEngine({
      providerRegistry: { get: vi.fn().mockReturnValue(badProvider), register: vi.fn() } as any,
    });

    const result = await engine.run({ pipeline: 'external-validator', input: 'x' });

    expect(result.status).toBe('failed');
    expect(result.stages[0].status).toBe('failed');
  });

  it('passes the stage when the external validator accepts the real output', async () => {
    const goodProvider = {
      name: 'anthropic',
      call: vi.fn().mockResolvedValue({
        content: JSON.stringify({ summary: 'good' }),
        tool_calls: [],
        finish_reason: 'stop',
      }),
    };
    const engine = createTestEngine({
      providerRegistry: { get: vi.fn().mockReturnValue(goodProvider), register: vi.fn() } as any,
    });

    const result = await engine.run({ pipeline: 'external-validator', input: 'x' });

    expect(result.status).toBe('success');
  });

  it('sets completed_at on pipeline run', async () => {
    const engine = createTestEngine();
    const result = await engine.run({
      pipeline: 'simple',
      input: 'test timestamps',
    });

    expect(result.started_at).toBeDefined();
    expect(result.completed_at).toBeDefined();
  });

  it('creates proper stage run with tasks and agent runs', async () => {
    const engine = createTestEngine();
    const result = await engine.run({
      pipeline: 'simple',
      input: 'test structure',
    });

    const stage = result.stages[0];
    expect(stage.tasks).toHaveLength(1);
    expect(stage.attempts).toBe(1); // STU-1287

    const task = stage.tasks[0];
    expect(task.task_name).toBe('analysis');
    expect(task.agent_runs.length).toBeGreaterThanOrEqual(1);

    const agentRun = task.agent_runs[0];
    expect(agentRun.agent_name).toBe('test-agent');
    expect(agentRun.attempt).toBe(1);
  });

  it('throws for non-existent pipeline', async () => {
    const engine = createTestEngine();
    await expect(
      engine.run({ pipeline: 'nonexistent', input: 'test' })
    ).rejects.toThrow('Failed to load pipeline');
  });

  it('emits enriched stage complete events with summary and tokens', async () => {
    const stageEvents: any[] = [];
    const engineEvents: EngineEvents = {
      onPipelineStart: () => {},
      onPipelineComplete: () => {},
      onStageStart: () => {},
      onStageComplete: (e) => stageEvents.push(e),
    };

    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: createMockProviderRegistry() as any,
        toolRegistry: createMockToolRegistry() as any,
      },
      engineEvents
    );

    await engine.run({ pipeline: 'simple', input: 'test enriched events' });

    expect(stageEvents).toHaveLength(1);
    const e = stageEvents[0];
    expect(e.stage_name).toBe('analysis');
    expect(e.stage_index).toBe(0);
    expect(e.total_stages).toBe(1);
    expect(e.status).toBe('success');
    expect(e.attempts).toBe(1);
    expect(e.duration_ms).toBeGreaterThanOrEqual(0);
    expect(e.output_summary).toBeDefined();
    expect(typeof e.output_summary).toBe('string');
  });

  it('emits pipeline complete with totals', async () => {
    const pipelineEvents: any[] = [];
    const engineEvents: EngineEvents = {
      onPipelineComplete: (e) => pipelineEvents.push(e),
    };

    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: createMockProviderRegistry() as any,
        toolRegistry: createMockToolRegistry() as any,
      },
      engineEvents
    );

    await engine.run({ pipeline: 'simple', input: 'test totals' });

    expect(pipelineEvents).toHaveLength(1);
    const e = pipelineEvents[0];
    expect(e.status).toBe('success');
    expect(typeof e.total_tokens).toBe('number');
    expect(typeof e.total_tool_calls).toBe('number');
    expect(typeof e.duration_ms).toBe('number');
  });

  it('emits pipeline_complete with status failed when stage fails', async () => {
    const pipelineEvents: any[] = [];
    const badProvider = {
      name: 'anthropic',
      call: vi.fn().mockResolvedValue({
        content: JSON.stringify({ no_summary: true }),
        tool_calls: [],
        finish_reason: 'stop',
      }),
    };

    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: { get: vi.fn().mockReturnValue(badProvider), register: vi.fn() } as any,
        toolRegistry: createMockToolRegistry() as any,
      },
      { onPipelineComplete: (e) => pipelineEvents.push(e) }
    );

    const result = await engine.run({ pipeline: 'simple', input: 'will fail' });

    expect(result.status).toBe('failed');
    expect(pipelineEvents).toHaveLength(1);
    expect(pipelineEvents[0].status).toBe('failed');
    expect(typeof pipelineEvents[0].duration_ms).toBe('number');
    expect(typeof pipelineEvents[0].total_tokens).toBe('number');
    expect(typeof pipelineEvents[0].total_tool_calls).toBe('number');
  });

  it('emits pipeline_complete with status rejected when stage is rejected', async () => {
    const pipelineEvents: any[] = [];

    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: createMockProviderRegistry() as any,
        toolRegistry: createMockToolRegistry() as any,
      },
      { onPipelineComplete: (e) => pipelineEvents.push(e) }
    );

    const result = await engine.run({ pipeline: 'hook-reject-on-failure', input: 'will reject' });

    expect(result.status).toBe('rejected');
    expect(pipelineEvents).toHaveLength(1);
    expect(pipelineEvents[0].status).toBe('rejected');
    expect(typeof pipelineEvents[0].duration_ms).toBe('number');
  });

  it('on_stage_complete hook receives stage output as template context', async () => {
    const engine = createTestEngine();
    const result = await engine.run({
      pipeline: 'hook-output-template',
      input: 'test',
    });

    // The hook checks {{output.files_changed}} == 'file.ts'
    // The mock provider returns files_changed: ['file.ts'] → renders as 'file.ts'
    // Without the fix: template not resolved → hook fails → stage rejected
    // With the fix: template resolves correctly → hook passes → stage succeeds
    expect(result.status).toBe('success');
    expect(result.stages[0].status).toBe('success');
  });

  it('on_stage_complete hook failure with on_failure:reject causes stage rejection', async () => {
    const engine = createTestEngine();
    const result = await engine.run({
      pipeline: 'hook-reject-on-failure',
      input: 'test',
    });

    expect(result.status).toBe('rejected');
    expect(result.stages[0].status).toBe('rejected');
    expect(result.stages[0]).toMatchObject({
      status: 'rejected',
    });
  });

  it('returns cancelled when signal is aborted before stages run', async () => {
    const controller = new AbortController();
    controller.abort(); // Pre-aborted

    const engine = createTestEngine();
    const result = await engine.run({
      pipeline: 'simple',
      input: 'test input',
      signal: controller.signal,
    });

    expect(result.status).toBe('cancelled');
    expect(result.stages).toHaveLength(0);
  });

  it('cancels cleanly when signal is aborted while a stage is executing', async () => {
    const controller = new AbortController();

    const engine = createTestEngine({
      providerRegistry: { get: vi.fn().mockReturnValue(createHangingProvider()), register: vi.fn() } as any,
    });

    // Abort after the engine has started (next microtask), before the hanging provider resolves
    queueMicrotask(() => controller.abort());

    const result = await engine.run({
      pipeline: 'simple',
      input: 'test input',
      signal: controller.signal,
    });

    expect(result.status).toBe('cancelled');
  });

  it('enforces timeout_ms on an agent stage as a retry-eligible failed attempt, not a stage-ending throw (STU-1485)', async () => {
    const engine = createTestEngine({
      providerRegistry: providerRegistryOf(createHangingProvider()),
    });

    const result = await engine.run({
      pipeline: 'timeout-agent',
      input: 'test input',
    });

    // Agent stages are stochastic and keep their retries — the timeout burns
    // both configured attempts (max_attempts: 2) instead of failing on the first.
    expect(result.status).toBe('failed');
    expect(result.stages[0].status).toBe('failed');
    const agentRuns = result.stages[0].tasks[0].agent_runs;
    expect(agentRuns).toHaveLength(2);
    expect(agentRuns[0].error).toContain('Agent timed out after 20ms');
    expect(agentRuns[1].error).toContain('Agent timed out after 20ms');
  }, 10_000);

  it('spends one attempt, not the whole budget, when the provider call throws (STU-1489)', async () => {
    // A network error raised by the SDK used to propagate out of runAgent and
    // ralph, failing the stage on attempt 1 with max_attempts: 2 unspent.
    const provider = {
      name: 'anthropic',
      call: vi.fn().mockRejectedValue(new Error('fetch failed: ECONNRESET')),
    };
    const engine = createTestEngine({ providerRegistry: providerRegistryOf(provider) });

    const result = await engine.run({ pipeline: 'simple', input: 'test input' });

    expect(result.status).toBe('failed');
    expect(provider.call).toHaveBeenCalledTimes(2);
    const agentRuns = result.stages[0].tasks[0].agent_runs;
    expect(agentRuns).toHaveLength(2);
    expect(agentRuns[0].error).toContain('ECONNRESET');
    expect(agentRuns[1].error).toContain('ECONNRESET');
  });

  it('recovers on the retry when the throw was transient (STU-1489)', async () => {
    let calls = 0;
    const provider = {
      name: 'anthropic',
      call: vi.fn().mockImplementation(() => {
        calls++;
        if (calls === 1) return Promise.reject(new Error('429 rate_limit_error'));
        return Promise.resolve({
          content: JSON.stringify({
            summary: 'Test summary',
            requirements: ['req1'],
            acceptance_criteria: ['ac1'],
          }),
          tool_calls: [],
          finish_reason: 'stop',
        });
      }),
    };
    const engine = createTestEngine({ providerRegistry: providerRegistryOf(provider) });

    const result = await engine.run({ pipeline: 'simple', input: 'test input' });

    expect(result.status).toBe('success');
    expect(result.stages[0].status).toBe('success');
    expect(provider.call).toHaveBeenCalledTimes(2);
  });

  it('cancels between stages when signal is aborted after first stage completes', async () => {
    const controller = new AbortController();
    let stage1Completed = false;

    const events: EngineEvents = {
      onStageComplete: (e) => {
        if (e.stage_name === 'stage-1') {
          stage1Completed = true;
          controller.abort(); // abort after stage 1 finishes
        }
      },
    };

    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: createMockProviderRegistry() as any,
        toolRegistry: createMockToolRegistry() as any,
        db: new InMemoryRunStore(),
      },
      events
    );

    const result = await engine.run({
      pipeline: 'two-stage',
      input: 'test input',
      signal: controller.signal,
    });

    expect(result.status).toBe('cancelled');
    expect(stage1Completed).toBe(true);
    expect(result.stages).toHaveLength(1);
    expect(result.stages[0].stage_name).toBe('stage-1');
    expect(result.stages[0].status).toBe('success');
  });

  it('cancels cleanly when signal is aborted during a group stage', async () => {
    const controller = new AbortController();

    const engine = createTestEngine({
      providerRegistry: { get: vi.fn().mockReturnValue(createHangingProvider()), register: vi.fn() } as any,
    });

    // Abort after the engine has started (next microtask), before the hanging provider resolves
    queueMicrotask(() => controller.abort());

    const result = await engine.run({
      pipeline: 'group-simple',
      input: 'test input',
      signal: controller.signal,
    });

    expect(result.status).toBe('cancelled');
  });

  it('on_pipeline_start output is injected into stage context', async () => {
    // The 'with-startup' pipeline runs `echo git-status-output` and injects it
    // as 'git_status'. The stage includes 'pipeline_start_context'.
    // The prompt-builder formats startup_context as:
    //   ## Pipeline Startup Context
    //   ### git_status
    //   ```
    //   git-status-output
    //   ```
    // So we assert that the provider received a user message containing that value.
    const capturedRequests: any[] = [];
    const provider = {
      name: 'anthropic',
      call: vi.fn().mockImplementation(async (req: any) => {
        capturedRequests.push(req);
        return {
          content: JSON.stringify({ summary: 'done', requirements: [], acceptance_criteria: [] }),
          tool_calls: [],
          finish_reason: 'stop',
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        };
      }),
    };

    const engine = createTestEngine({
      providerRegistry: { get: vi.fn().mockReturnValue(provider), register: vi.fn() } as any,
    });

    const result = await engine.run({ pipeline: 'with-startup', input: 'test startup' });

    expect(result.status).toBe('success');
    expect(capturedRequests).toHaveLength(1);

    const userMessage = capturedRequests[0].messages.find((m: any) => m.role === 'user');
    expect(userMessage).toBeDefined();
    expect(userMessage.content).toContain('git-status-output');
  });

  it('fails stage when tool_calls maximum is exceeded (maximum-only contract)', async () => {
    // A contract with only `maximum: 2` and no `minimum`.
    // Before the guard fix, this validator was silently skipped.
    // After the fix it must be activated and fail when 3 successful tool calls are made.

    // Create a real ToolRegistry with a succeeding test tool
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: 'test-tool',
      description: 'A simple test tool',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ success: true, output: 'ok' }),
    });

    // Mock provider: returns 3 tool calls on the first call, then valid output
    let callCount = 0;
    const provider = {
      name: 'anthropic',
      call: vi.fn().mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          // First turn: 3 tool calls (exceeds maximum of 2)
          return {
            content: '',
            tool_calls: [
              { id: 'tc-1', name: 'test-tool', arguments: {} },
              { id: 'tc-2', name: 'test-tool', arguments: {} },
              { id: 'tc-3', name: 'test-tool', arguments: {} },
            ],
            finish_reason: 'tool_calls',
          };
        }
        // Second turn: final response with valid output
        return {
          content: JSON.stringify({ summary: 'done' }),
          tool_calls: [],
          finish_reason: 'stop',
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        };
      }),
    };

    const engine = new PipelineEngine({
      configsDir: PROJECT_DIR,
      providerRegistry: { get: vi.fn().mockReturnValue(provider), register: vi.fn() } as any,
      toolRegistry: toolRegistry as any,
      db: new InMemoryRunStore(),
    });

    const result = await engine.run({ pipeline: 'maximum-only', input: 'test maximum' });

    expect(result.status).toBe('failed');
    expect(result.stages[0].status).toBe('failed');
  });

  it('succeeds stage when tool_calls count is within maximum (maximum-only contract)', async () => {
    // Same contract (maximum: 2), but only 1 tool call made — should pass.

    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      name: 'test-tool',
      description: 'A simple test tool',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: async () => ({ success: true, output: 'ok' }),
    });

    let callCount = 0;
    const provider = {
      name: 'anthropic',
      call: vi.fn().mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          // First turn: 1 tool call (within maximum of 2)
          return {
            content: '',
            tool_calls: [
              { id: 'tc-1', name: 'test-tool', arguments: {} },
            ],
            finish_reason: 'tool_calls',
          };
        }
        // Second turn: final response with valid output
        return {
          content: JSON.stringify({ summary: 'done' }),
          tool_calls: [],
          finish_reason: 'stop',
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        };
      }),
    };

    const engine = new PipelineEngine({
      configsDir: PROJECT_DIR,
      providerRegistry: { get: vi.fn().mockReturnValue(provider), register: vi.fn() } as any,
      toolRegistry: toolRegistry as any,
      db: new InMemoryRunStore(),
    });

    const result = await engine.run({ pipeline: 'maximum-only', input: 'test maximum within bounds' });

    expect(result.status).toBe('success');
    expect(result.stages[0].status).toBe('success');
  });
});

describe('PipelineEngine — stage approval pause (STU-1653)', () => {
  it('substitutes the edited output into downstream context and reports both on onStagePause', async () => {
    const events: unknown[] = [];
    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: createMockProviderRegistry() as unknown as EngineConfig['providerRegistry'],
        toolRegistry: createMockToolRegistry() as unknown as EngineConfig['toolRegistry'],
        reviewStageOutput: async (_stageName: string, output: unknown) => ({
          decision: 'edited' as const,
          output: { ...(output as Record<string, unknown>), summary: 'EDITED BY HUMAN' },
        }),
      },
      { onStagePause: (e) => events.push(e) }
    );

    const result = await engine.run({ pipeline: 'approval-fail', input: 'test approval edit' });

    expect(result.status).toBe('success');
    expect(result.stages[0].status).toBe('success');
    expect((result.stages[0].output as Record<string, unknown>).summary).toBe('EDITED BY HUMAN');
    expect(events).toEqual([
      expect.objectContaining({
        stage_name: 'stage-1',
        decision: 'edited',
        resolved_output: expect.objectContaining({ summary: 'EDITED BY HUMAN' }),
        original_output: expect.objectContaining({ summary: 'Test summary' }),
      }),
    ]);
  });

  it('fails the stage without hanging when no reviewer is available (default on_unavailable: fail)', async () => {
    const engine = createTestEngine();

    const result = await engine.run({ pipeline: 'approval-fail', input: 'test approval unavailable' });

    expect(result.stages[0].status).toBe('failed');
  });

  it("auto-approves and keeps the original output when on_unavailable: auto-approve", async () => {
    const events: unknown[] = [];
    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: createMockProviderRegistry() as unknown as EngineConfig['providerRegistry'],
        toolRegistry: createMockToolRegistry() as unknown as EngineConfig['toolRegistry'],
      },
      { onStagePause: (e) => events.push(e) }
    );

    const result = await engine.run({ pipeline: 'approval-auto', input: 'test auto approve' });

    expect(result.status).toBe('success');
    expect(result.stages[0].status).toBe('success');
    expect((result.stages[0].output as Record<string, unknown>).summary).toBe('Test summary');
    expect(events).toEqual([
      expect.objectContaining({ stage_name: 'stage-1', decision: 'auto_approved' }),
    ]);
  });

  it('finalizes the stage as failed, not an uncaught rejection, when reviewStageOutput throws', async () => {
    const events: unknown[] = [];
    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: createMockProviderRegistry() as unknown as EngineConfig['providerRegistry'],
        toolRegistry: createMockToolRegistry() as unknown as EngineConfig['toolRegistry'],
        reviewStageOutput: async () => {
          throw new Error('ExitPromptError: User force closed the prompt');
        },
      },
      { onStagePause: (e) => events.push(e) }
    );

    const result = await engine.run({ pipeline: 'approval-fail', input: 'test approval throws' });

    expect(result.stages[0].status).toBe('failed');
    expect(events).toEqual([
      expect.objectContaining({ stage_name: 'stage-1', decision: 'failed' }),
    ]);
  });
});

/** Wrap a stub provider as the registry the engine expects. */
function providerRegistryOf(provider: { name: string; call: unknown }): EngineConfig['providerRegistry'] {
  return { get: vi.fn().mockReturnValue(provider), register: vi.fn() } as unknown as EngineConfig['providerRegistry'];
}

describe('PipelineEngine — token usage (STU-750)', () => {
  const VALID_OUTPUT = JSON.stringify({
    summary: 'Test summary',
    requirements: ['req1'],
    acceptance_criteria: ['ac1'],
  });

  /** Fails the contract on the first attempt, passes on the second. Both cost tokens. */
  function createRetryingProvider() {
    let calls = 0;
    return {
      name: 'anthropic',
      call: vi.fn().mockImplementation(() => {
        calls++;
        const model = calls === 1 ? 'model-a' : 'model-b';
        const counts = {
          prompt_tokens: 100 * calls,
          completion_tokens: 10 * calls,
          total_tokens: 110 * calls,
          cached_input_tokens: 5,
        };
        return Promise.resolve({
          content: calls === 1 ? JSON.stringify({ no_summary: true }) : VALID_OUTPUT,
          tool_calls: [],
          finish_reason: 'stop',
          usage: { ...counts, by_model: { [model]: counts } },
        });
      }),
    };
  }

  it('counts the failed attempts too — a retry is not free', async () => {
    const stageEvents: StageCompleteEvent[] = [];
    const retryEvents: StageRetryEvent[] = [];
    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: providerRegistryOf(createRetryingProvider()),
        toolRegistry: createMockToolRegistry() as unknown as EngineConfig['toolRegistry'],
      },
      { onStageComplete: (e) => stageEvents.push(e), onTaskRetry: (e) => retryEvents.push(e) },
    );

    // `simple` allows 2 attempts; the first fails validation.
    const result = await engine.run({ pipeline: 'simple', input: 'retry then succeed' });

    expect(result.status).toBe('success');
    expect(result.stages[0].token_usage).toEqual({
      prompt_tokens: 300,      // 100 (discarded attempt) + 200
      completion_tokens: 30,   // 10 + 20
      total_tokens: 330,
      cached_input_tokens: 10,
      by_model: {
        'model-a': { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cached_input_tokens: 5 },
        'model-b': { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220, cached_input_tokens: 5 },
      },
    });
    expect(stageEvents[0].token_usage?.total_tokens).toBe(330);
    // The discarded attempt reports its own cost, so the gap is attributable.
    expect(retryEvents[0].token_usage?.total_tokens).toBe(110);
  });

  it('sums LLM turns and time across attempts onto the stage and its event (STU-2101)', async () => {
    const provider = createRetryingProvider();
    const inner = provider.call;
    provider.call = vi.fn().mockImplementation(async (...args: unknown[]) => {
      await new Promise((r) => setTimeout(r, 10));
      return inner(...args);
    });
    const stageEvents: StageCompleteEvent[] = [];
    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: providerRegistryOf(provider),
        toolRegistry: createMockToolRegistry() as unknown as EngineConfig['toolRegistry'],
      },
      { onStageComplete: (e) => stageEvents.push(e) },
    );

    const result = await engine.run({ pipeline: 'simple', input: 'retry then succeed' });

    const stage = result.stages[0];
    expect(stage.llm_turns).toBe(2); // one model call per attempt
    expect(stage.llm_ms).toBeGreaterThanOrEqual(18);
    expect(stage.tool_ms).toBe(0);
    expect(stageEvents[0]).toMatchObject({ llm_turns: 2, llm_ms: stage.llm_ms, tool_ms: 0 });
  });

  it('reports the run total on pipeline_complete, cache split included', async () => {
    const pipelineEvents: PipelineCompleteEvent[] = [];
    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: providerRegistryOf(createRetryingProvider()),
        toolRegistry: createMockToolRegistry() as unknown as EngineConfig['toolRegistry'],
      },
      { onPipelineComplete: (e) => pipelineEvents.push(e) },
    );

    await engine.run({ pipeline: 'simple', input: 'retry then succeed' });

    expect(pipelineEvents[0].total_tokens).toBe(330);
    expect(pipelineEvents[0].token_usage).toEqual(
      expect.objectContaining({ total_tokens: 330, cached_input_tokens: 10 }),
    );
  });

  it('leaves usage absent when the provider reported none', async () => {
    const silentProvider = {
      name: 'anthropic',
      call: vi.fn().mockResolvedValue({ content: VALID_OUTPUT, tool_calls: [], finish_reason: 'stop' }),
    };
    const pipelineEvents: PipelineCompleteEvent[] = [];
    const engine = new PipelineEngine(
      {
        configsDir: PROJECT_DIR,
        providerRegistry: providerRegistryOf(silentProvider),
        toolRegistry: createMockToolRegistry() as unknown as EngineConfig['toolRegistry'],
      },
      { onPipelineComplete: (e) => pipelineEvents.push(e) },
    );

    const result = await engine.run({ pipeline: 'simple', input: 'no usage' });

    expect(result.stages[0].token_usage).toBeUndefined();
    expect(pipelineEvents[0].token_usage).toBeUndefined();
  });
});
