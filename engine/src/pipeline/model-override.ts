import type { PipelineEntry } from '@studio-foundation/contracts';
import { isCallStage, isMapStage, isStageGroup } from '@studio-foundation/contracts';
import { loadAgentProfile } from './agent-loader.js';
import { collectSubPipelineAgents } from './map-resume-key.js';
import type { ProjectPaths } from './types.js';

export interface ModelOverrideConfig {
  providerOverride?: string;
  modelOverride?: string;
  defaultProvider?: string;
  defaultModel?: string;
}

/**
 * `defaults.model` belongs to `defaults.provider`. Overriding the provider alone
 * would send that model name to a provider that does not have it, so refuse when
 * an agent this run can reach has no model of its own.
 *
 * A file that cannot be read is skipped: the stage that needs it reports it. With
 * no default provider there is nothing to compare the override against.
 */
export async function assertOverrideHasModel(
  entries: PipelineEntry[],
  skipped: Set<string>,
  paths: ProjectPaths,
  config: ModelOverrideConfig,
): Promise<void> {
  const { providerOverride, modelOverride, defaultProvider, defaultModel } = config;
  if (!providerOverride || providerOverride === 'mock' || modelOverride) return;
  if (!defaultProvider || !defaultModel || providerOverride === defaultProvider) return;

  const names = new Set<string>();
  for (const entry of entries) {
    if (isMapStage(entry) || isCallStage(entry)) {
      const name = isMapStage(entry) ? entry.map : entry.call;
      if (skipped.has(name)) continue;
      const subPipeline = entry.pipeline ?? name;
      const agents = await collectSubPipelineAgents(subPipeline, paths.pipelinesDir).catch(() => []);
      for (const agent of agents) names.add(agent);
    } else {
      for (const stage of isStageGroup(entry) ? entry.stages : [entry]) {
        if (stage.agent && !skipped.has(stage.name)) names.add(stage.agent);
      }
    }
  }

  // A Set iterates over what is added during the loop, so summarizers are checked too.
  const load = (name: string) => loadAgentProfile(name, paths.agentsDir).catch(() => null);
  const stageAgents = new Set(names);
  for (const name of names) {
    const agent = await load(name);
    if (!agent) continue;
    if (!agent.model) {
      throw new Error(
        `Provider '${providerOverride}' would run agent '${name}' with model '${defaultModel}', the default model of provider '${defaultProvider}'. Pass --model <name> to choose a model for '${providerOverride}'.`
      );
    }
    if (stageAgents.has(name) && agent.compact?.summarizer) names.add(agent.compact.summarizer);
  }
}
