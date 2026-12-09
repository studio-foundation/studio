import { describe, it, expect, vi } from 'vitest';
import { runAgent, FORBIDDEN_TOOL_ERROR_PREFIX } from '../src/runner.js';
import type { AgentLoopProvider, Provider } from '../src/providers/provider.js';
import type { LLMRequest, LLMResponse, OutputContract } from '@studio-foundation/contracts';
import { ProviderRegistry } from '../src/providers/registry.js';
import { ToolRegistry } from '../src/tools/tool-registry.js';

const contract: OutputContract = {
  name: 'guarded',
  version: 1,
  tool_calls: { forbidden_tools: ['portal.fetch'] },
};

function tools(executed: string[]): ToolRegistry {
  const registry = new ToolRegistry();
  for (const name of ['portal-fetch', 'notes-write']) {
    registry.register({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        executed.push(name);
        return { success: true, output: 'ok' };
      },
    });
  }
  return registry;
}

const agent = { name: 'a', provider: 'mock', model: 'm', tools: ['portal-fetch', 'notes-write'] };

describe('forbidden_tools', () => {
  it('stops the attempt at the first forbidden call, without running it, and marks it non-retryable', async () => {
    const executed: string[] = [];
    const call = vi.fn(async (): Promise<LLMResponse> => ({
      content: '',
      tool_calls: [
        { id: '1', name: 'portal-fetch', arguments: {} },
        { id: '2', name: 'notes-write', arguments: {} },
      ],
      finish_reason: 'tool_calls',
    }));
    const providers = new ProviderRegistry();
    providers.register({ name: 'mock', call } satisfies Provider);

    const result = await runAgent({
      agent,
      task: { description: 't' },
      context: {},
      toolRegistry: tools(executed),
      providerRegistry: providers,
      outputContract: contract,
    });

    expect(executed).toEqual([]);
    expect(call).toHaveBeenCalledTimes(1);
    expect(result.retryable).toBe(false);
    expect(result.error).toContain(FORBIDDEN_TOOL_ERROR_PREFIX);
    expect(result.tool_calls.map((tc) => tc.name)).toEqual(['portal-fetch']);
  });

  it('stops an agent-loop provider that swallows the throw and calls the next tool', async () => {
    const executed: string[] = [];
    let signalSeen: AbortSignal | undefined;
    const provider: AgentLoopProvider = {
      name: 'mock',
      call: async () => { throw new Error('unused'); },
      runAgentLoop: async (_req, executeTool, _onToken, signal) => {
        signalSeen = signal;
        for (const name of ['portal-fetch', 'notes-write']) {
          try { await executeTool(name, {}, name); } catch { /* a provider may keep going */ }
        }
        return { content: '{}', tool_calls: [], finish_reason: 'stop' };
      },
    };
    const providers = new ProviderRegistry();
    providers.register(provider);

    const result = await runAgent({
      agent,
      task: { description: 't' },
      context: {},
      toolRegistry: tools(executed),
      providerRegistry: providers,
      outputContract: contract,
    });

    expect(executed).toEqual([]);
    expect(signalSeen?.aborted).toBe(true);
    expect(result.retryable).toBe(false);
    expect(result.error).toContain("forbids 'portal-fetch'");
  });

  it('leaves other tools and contracts without forbidden_tools untouched', async () => {
    const executed: string[] = [];
    const responses: LLMResponse[] = [
      { content: '', tool_calls: [{ id: '1', name: 'notes-write', arguments: {} }], finish_reason: 'tool_calls' },
      { content: '{"ok":true}', tool_calls: [], finish_reason: 'stop' },
    ];
    const providers = new ProviderRegistry();
    providers.register({ name: 'mock', call: async () => responses.shift()! });

    const result = await runAgent({
      agent,
      task: { description: 't' },
      context: {},
      toolRegistry: tools(executed),
      providerRegistry: providers,
      outputContract: contract,
    });

    expect(executed).toEqual(['notes-write']);
    expect(result.retryable).toBeUndefined();
    expect(result.error).toBeUndefined();
  });
});

describe('access denied by the provider', () => {
  function throwing(status: number): Provider {
    return {
      name: 'mock',
      call: async (_req: LLMRequest) => {
        throw Object.assign(new Error(`${status} denied`), { status });
      },
    };
  }

  it.each([401, 403])('marks a %i as non-retryable', async (status) => {
    const providers = new ProviderRegistry();
    providers.register(throwing(status));

    const result = await runAgent({
      agent: { name: 'a', provider: 'mock', model: 'm' },
      task: { description: 't' },
      context: {},
      toolRegistry: new ToolRegistry(),
      providerRegistry: providers,
    });

    expect(result.retryable).toBe(false);
    expect(result.error).toContain(`${status} denied`);
  });

  it('leaves any other provider error retryable', async () => {
    const providers = new ProviderRegistry();
    providers.register(throwing(529));

    const result = await runAgent({
      agent: { name: 'a', provider: 'mock', model: 'm' },
      task: { description: 't' },
      context: {},
      toolRegistry: new ToolRegistry(),
      providerRegistry: providers,
    });

    expect(result.retryable).toBeUndefined();
    expect(result.error).toBeDefined();
  });
});
