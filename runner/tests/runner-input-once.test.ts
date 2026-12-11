import { describe, it, expect } from 'vitest';
import { runAgent } from '../src/runner.js';
import type { Provider } from '../src/providers/provider.js';
import type { LLMRequest, LLMResponse } from '@studio-foundation/contracts';
import { ProviderRegistry } from '../src/providers/registry.js';
import { ToolRegistry } from '../src/tools/tool-registry.js';
import type { AgentContext } from '../src/prompt-builder.js';
import type { TaskInput } from '@studio-foundation/contracts';

class MockProvider implements Provider {
  readonly name = 'mock';
  capturedRequests: LLMRequest[] = [];
  async call(req: LLMRequest): Promise<LLMResponse> {
    this.capturedRequests.push(req);
    return { content: '{"result":"ok"}', tool_calls: [], finish_reason: 'stop',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
  }
}

async function userMessage(task: TaskInput, context: AgentContext): Promise<string> {
  const provider = new MockProvider();
  const providers = new ProviderRegistry();
  providers.register(provider);
  await runAgent({
    agent: { name: 'test', provider: 'mock', model: 'x' },
    task,
    context,
    toolRegistry: new ToolRegistry(),
    providerRegistry: providers,
  });
  return provider.capturedRequests[0].messages
    .filter(m => m.role === 'user')
    .map(m => m.content)
    .join('\n');
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('runAgent renders the stage input once (STU-2245)', () => {
  it('a record input appears once without anonymization', async () => {
    const input = { title: 'Quarterly harbour report', body: 'Tides rose along the east pier.' };
    const prompt = await userMessage(
      { description: '', fields: { ...input } },
      { input, additional_context: `title: ${input.title}\nbody: ${input.body}\n` },
    );
    expect(occurrences(prompt, input.title)).toBe(1);
    expect(occurrences(prompt, input.body)).toBe(1);
    expect(prompt).not.toContain('## Additional Context');
  });

  it('a string input appears once without anonymization', async () => {
    const input = 'Draft a note about the lighthouse keeper';
    const prompt = await userMessage(
      { description: input },
      { input, additional_context: input },
    );
    expect(occurrences(prompt, input)).toBe(1);
  });

  it('keeps additional_context when the context carries no input', async () => {
    const prompt = await userMessage(
      { description: 'Summarize' },
      { additional_context: 'Background only the context holds' },
    );
    expect(prompt).toContain('## Additional Context');
    expect(occurrences(prompt, 'Background only the context holds')).toBe(1);
  });
});
