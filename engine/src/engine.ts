// Main pipeline engine — the orchestrator
// Connects ralph (retry loop) + runner (agent execution) + contracts (validation)

import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type {
  PipelineEntry,
  PipelineRun,
  PipelineDefinition,
  RunSpawner,
  StageRun,
  TokenUsage,
  ToolCall,
  OutputContract,
} from '@studio-foundation/contracts';
import { isStageGroup, isMapStage, isCallStage, accumulateTokenUsage, emptyTokenUsage } from '@studio-foundation/contracts';
import {
  type ToolRegistry,
  type ProviderRegistry,
  AnonymizationMiddleware,
  createStudioRunTool,
  STUDIO_RUN_PROMPT_SNIPPET,
} from '@studio-foundation/runner';
import { loadPipelineByName } from './pipeline/loader.js';
import { executeStartupCommands } from './pipeline/startup-executor.js';
import { buildTaskInput } from './pipeline/task-input.js';
import { loadInvariantsFile } from './pipeline/invariants-loader.js';
import {
  createInitialContext,
  addStageOutput,
  addStageToolResults,
  clearGroupFeedback,
} from './pipeline/context-propagation.js';
import type { AnyRunStore } from './state/run-store.js';
import type { EngineEvents } from './events.js';
import { PipelineEventEmitter } from './events.js';
import { resolveProjectPaths, resolveProjectRoot } from './pipeline/types.js';
import { StageExecutor } from './pipeline/stage-executor.js';
import { GroupOrchestrator } from './pipeline/group-orchestrator.js';
import { MapOrchestrator } from './pipeline/map-orchestrator.js';
import { FileSystemMapItemCache } from './pipeline/map-item-cache.js';
import { assertOverrideHasModel } from './pipeline/model-override.js';
import { CallOrchestrator } from './pipeline/call-orchestrator.js';
import { join } from 'node:path';
import { KEYMAP_TTL_MS, keymapDir, purgeKeymaps } from './keymap-store.js';

export { KEYMAP_TTL_MS };

export interface EngineConfig {
  configsDir: string;
  repoPath?: string;
  providerRegistry: ProviderRegistry;
  toolRegistry?: ToolRegistry;  // optional — not needed for script-only pipelines
  db?: AnyRunStore;
  providerOverride?: string;
  modelOverride?: string;
  /**
   * Skills content from active plugins, keyed by plugin name.
   * Each entry is an array of formatted markdown strings to inject
   * into the system prompt of agents that declare the plugin.
   */
  pluginSkills?: Record<string, string[]>;
  spawner?: RunSpawner;  // if set, studio-run tool is available to agents
  maxDepth?: number;     // max nesting depth for spawned runs, default 3
  defaultProvider?: string;  // fallback when agent YAML omits provider
  defaultModel?: string;     // fallback when agent YAML omits model
  runtimes?: Record<string, string>;  // script-stage interpreters, keyed by runtime
  askHuman?: (question: string) => Promise<boolean>;  // answers `on_failure: ask` hooks; absent = non-interactive, ask means reject
  // Answers a stage's `approval` pause. Absent = non-interactive, resolved per the
  // stage's `approval.on_unavailable` ('fail' by default, never hangs).
  reviewStageOutput?: (stageName: string, output: unknown, contract: OutputContract | null) => Promise<{ decision: 'approved' | 'edited'; output: unknown }>;
}

export interface RunInput {
  id?: string;          // ← pre-generated run ID (e.g. from the API)
  pipeline?: string;    // pipeline name (loads from YAML file)
  pipelineDef?: PipelineDefinition; // inline pipeline definition (skips YAML loading — for tests/programmatic use)
  input?: string | Record<string, unknown>;
  userInput?: string | Record<string, unknown>; // alias for input (used in tests and programmatic API)
  meta?: Record<string, unknown>;
  anonymize?: boolean;
  // Opaque field names to anonymize when `anonymize` is on. Undefined → every
  // field (fail-safe). The engine never interprets these names (INV-04).
  anonymizeFields?: string[];
  // Receives a redactor once the run's anonymization is live: it maps any text to
  // the same text with keymapped PII replaced by tokens. For sinks Studio does not own.
  onRedactor?: (redact: (text: string) => string) => void;
  // In-process only: an existing run's middleware, adopted instead of creating one.
  // A `map` stage with `anonymize: { keymap: shared }` hands its own to each child.
  anonymizationMiddleware?: AnonymizationMiddleware;
  signal?: AbortSignal;
  depth?: number;        // nesting depth (0 = top-level)
  parentRunId?: string;  // parent run ID if spawned by another pipeline
  // Resume fields — used by `studio replay --restart`
  resumeFromStage?: string;
  priorStageOutputs?: Map<string, unknown>;
  priorStageToolResults?: Map<string, ToolCall[]>;
  originalRunId?: string;
}

/**
 * Collect all leaf stage names in pipeline order (group containers are transparent).
 */
function collectLeafStageNames(entries: PipelineEntry[]): string[] {
  const names: string[] = [];
  for (const entry of entries) {
    if (isStageGroup(entry)) {
      for (const stage of entry.stages) names.push(stage.name);
    } else if (isMapStage(entry)) {
      names.push(entry.map);
    } else if (isCallStage(entry)) {
      names.push(entry.call);
    } else {
      names.push(entry.name);
    }
  }
  return names;
}

/**
 * Returns the set of stage names that should be skipped (all leaf stages before resumeFromStage).
 * Throws if resumeFromStage is not found in the pipeline.
 */
function buildSkipSet(entries: PipelineEntry[], resumeFromStage: string): Set<string> {
  const leafNames = collectLeafStageNames(entries);
  const targetIndex = leafNames.indexOf(resumeFromStage);
  if (targetIndex < 0) {
    throw new Error(`Stage "${resumeFromStage}" not found in pipeline`);
  }
  return new Set(leafNames.slice(0, targetIndex));
}

function countTotalStages(entries: PipelineEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (isStageGroup(entry)) {
      count += entry.stages.length;
    } else {
      // Simple stage or map (fan-out) stage — one entry each.
      count++;
    }
  }
  return count;
}

/**
 * Create a StageRun for a skipped stage (used during resume operations).
 * Uses randomUUID() to ensure unique IDs across multiple resume runs.
 */
function makeSkippedStageRun(stageName: string, reason: string): StageRun {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    stage_name: stageName,
    status: 'skipped',
    started_at: now,
    completed_at: now,
    tasks: [],
    skipped_reason: reason,
  };
}

export class PipelineEngine {
  private emitter: PipelineEventEmitter;
  private pipelineTotals = { tokens: 0, toolCalls: 0 };
  // Full accounting for the run — the cache split and per-model breakdown that
  // `total_tokens` alone cannot carry. Undefined until a provider reports one.
  private pipelineUsage: TokenUsage = emptyTokenUsage();
  private pipelineUsageReported = false;
  private stageExecutor: StageExecutor;
  private groupOrchestrator: GroupOrchestrator;
  private mapOrchestrator: MapOrchestrator;
  private callOrchestrator: CallOrchestrator;

  /** Fold one stage's (or one child run's) usage into the run total. */
  private addPipelineUsage(usage: TokenUsage | undefined): void {
    if (!usage) return;
    accumulateTokenUsage(this.pipelineUsage, usage);
    this.pipelineUsageReported = true;
  }

  constructor(
    private config: EngineConfig,
    private events?: EngineEvents,
  ) {
    this.emitter = new PipelineEventEmitter();
    this.stageExecutor = new StageExecutor({
      events,
      emitter: this.emitter,
      providerRegistry: config.providerRegistry,
      repoPath: config.repoPath,
      configsDir: config.configsDir,
      pluginSkills: config.pluginSkills,
      providerOverride: config.providerOverride,
      modelOverride: config.modelOverride,
      defaultProvider: config.defaultProvider,
      defaultModel: config.defaultModel,
      runtimes: config.runtimes,
      askHuman: config.askHuman,
      reviewStageOutput: config.reviewStageOutput,
    });
    this.groupOrchestrator = new GroupOrchestrator({
      events,
      emitter: this.emitter,
      stageExecutor: this.stageExecutor,
    });
    this.mapOrchestrator = new MapOrchestrator({
      events,
      emitter: this.emitter,
      spawner: config.spawner,
      maxDepth: config.maxDepth ?? 3,
      // Durable per-item resume store for `map` stages with `resume: true`.
      // Lives alongside the anonymization keymaps under .studio/runs/.
      cache: new FileSystemMapItemCache(join(config.configsDir, 'runs', 'map-cache')),
      // Needed to wrap the child runs' providers when a map stage sets `batch:`.
      providerRegistry: config.providerRegistry,
      configsDir: config.configsDir,
      pluginSkills: config.pluginSkills,
      defaultProvider: config.defaultProvider,
      providerOverride: config.providerOverride,
    });
    this.callOrchestrator = new CallOrchestrator({
      events,
      emitter: this.emitter,
      spawner: config.spawner,
      maxDepth: config.maxDepth ?? 3,
    });
  }

  async run(input: RunInput): Promise<PipelineRun> {
    const signal = input.signal;

    // Resolve the effective user input (support both 'input' and 'userInput' aliases)
    const userInputValue: string | Record<string, unknown> = input.userInput ?? input.input ?? '';

    if (!input.pipeline && !input.pipelineDef) {
      throw new Error('RunInput must provide either "pipeline" (pipeline name) or "pipelineDef" (inline definition)');
    }

    // 1. Resolve paths — configsDir is now the project root directly
    const projectPaths = resolveProjectPaths(this.config.configsDir);

    // 2. Load the pipeline — either from an inline definition or a YAML file
    const pipeline: PipelineDefinition = input.pipelineDef
      ? input.pipelineDef
      : await loadPipelineByName(input.pipeline!, projectPaths.pipelinesDir);

    const skipSet: Set<string> =
      input.resumeFromStage
        ? buildSkipSet(pipeline.stages, input.resumeFromStage)
        : new Set();

    // Before the run is recorded or anything executes: a later stage's mismatch
    // must not surface after the earlier ones were paid for.
    await assertOverrideHasModel(pipeline.stages, skipSet, projectPaths, this.config);

    // 2. Create the PipelineRun
    const pipelineRun: PipelineRun = {
      id: input.id ?? randomUUID(),
      pipeline_name: pipeline.name,
      status: 'running',
      started_at: new Date().toISOString(),
      stages: [],
      // Owner identity so a reader can detect this row if the process dies
      // without writing a terminal status (STU-625). Children (map/call) run
      // in this same process, so they inherit the same pid and reconcile together.
      pid: process.pid,
      hostname: os.hostname(),
      ...(typeof userInputValue === 'object' && userInputValue !== null
        ? { input: userInputValue as Record<string, unknown> }
        : {}),
      ...(input.parentRunId ? { parent_run_id: input.parentRunId } : {}),
    };

    // Reset totals for this run
    this.pipelineTotals = { tokens: 0, toolCalls: 0 };
    this.pipelineUsage = emptyTokenUsage();
    this.pipelineUsageReported = false;
    const pipelineStartTime = Date.now();

    // Create anonymization middleware for this run if requested via RunInput flag
    const runAnonymize = input.anonymize === true;
    const runMiddleware = input.anonymizationMiddleware
      ?? (runAnonymize ? new AnonymizationMiddleware(undefined, undefined, input.anonymizeFields) : null);
    // An adopted middleware's keymap belongs to the run that created it.
    const ownsMiddleware = !input.anonymizationMiddleware;

    if (runMiddleware) {
      // Seed the keymap from the input now, so events emitted before the first
      // stage tokenizes it are already redactable. Tokens are stable per value.
      if (typeof input.input === 'string' || typeof input.userInput === 'string') {
        runMiddleware.anonymize((input.userInput ?? input.input) as string);
      } else {
        const fields = buildTaskInput((input.userInput ?? input.input ?? {}) as Record<string, unknown>).fields;
        if (fields) await runMiddleware.anonymizeFields(fields);
      }
      input.onRedactor?.((text) => runMiddleware.redact(text));
    }

    // Persist the run immediately so log_path can be written before terminal states
    await this.config.db?.savePipelineRun(pipelineRun);

    // Build per-run tool registry: clone the shared registry and inject studio-run
    // with run-specific context (run ID, depth) if a spawner is configured.
    // For script-only pipelines, toolRegistry may be undefined.
    const runToolRegistry = this.config.spawner && this.config.toolRegistry
      ? (() => {
          const registry = this.config.toolRegistry.clone();
          registry.registerPlugin(
            'studio_run',
            createStudioRunTool({
              spawner: this.config.spawner!,
              currentRunId: pipelineRun.id,
              currentDepth: input.depth ?? 0,
              maxDepth: this.config.maxDepth ?? 3,
            }),
            STUDIO_RUN_PROMPT_SNIPPET
          );
          return registry;
        })()
      : this.config.toolRegistry;

    this.events?.onPipelineStart?.({
      pipeline_name: pipeline.name,
      run_id: pipelineRun.id,
    });
    this.emitter.emit({ type: 'pipeline_start', pipelineId: pipelineRun.id });

    // 3. Initialize context
    const pipelineContext = createInitialContext(userInputValue, this.config.repoPath);

    // Run on_pipeline_start commands to bootstrap dynamic context
    if (pipeline.on_pipeline_start?.length) {
      const cwd = this.config.repoPath ?? this.config.configsDir;
      pipelineContext.startupContext = await executeStartupCommands(
        pipeline.on_pipeline_start,
        cwd,
        { STUDIO_PROJECT_DIR: resolveProjectRoot(this.config.configsDir) }
      );
    }

    // Load .studio/invariants.md if present — injected into every agent's system_prompt
    pipelineContext.invariantsContent = await loadInvariantsFile(projectPaths.projectDir);
    pipelineContext.anonymizeFields = input.anonymizeFields;

    // Pre-populate context from prior run if resuming
    if (input.resumeFromStage) {
      for (const [stageName, output] of input.priorStageOutputs ?? []) {
        addStageOutput(pipelineContext, stageName, output);
      }
      for (const [stageName, toolCalls] of input.priorStageToolResults ?? []) {
        addStageToolResults(pipelineContext, stageName, toolCalls);
      }
    }

    // 4. Execute stages sequentially (handling groups)
    const totalStages = countTotalStages(pipeline.stages);
    let stageCounter = 0;
    let previousStageName: string | undefined;

    for (const entry of pipeline.stages) {
      // Check for cancellation before each pipeline entry
      if (signal?.aborted) {
        pipelineRun.status = 'cancelled';
        pipelineRun.completed_at = new Date().toISOString();
        const lastStage = pipelineRun.stages[pipelineRun.stages.length - 1];
        this.events?.onPipelineCancelled?.({
          run_id: pipelineRun.id,
          cancelled_at_stage: lastStage?.stage_name ?? 'before_first_stage',
          duration_ms: Date.now() - pipelineStartTime,
        });
        await this.config.db?.savePipelineRun(pipelineRun);
        this.events?.onPipelineComplete?.({
          pipeline_name: pipeline.name,
          run_id: pipelineRun.id,
          status: 'cancelled',
          duration_ms: Date.now() - pipelineStartTime,
          total_tokens: this.pipelineTotals.tokens,
          total_tool_calls: this.pipelineTotals.toolCalls,
          ...(this.pipelineUsageReported ? { token_usage: this.pipelineUsage } : {}),
        });
        this.emitter.emit({ type: 'pipeline_complete', pipelineId: pipelineRun.id });
        return pipelineRun;
      }

      if (isStageGroup(entry)) {
        // ========== GROUP ==========

        // Check if all group stages should be skipped
        const allGroupStagesSkipped = entry.stages.every(s => skipSet.has(s.name));

        if (allGroupStagesSkipped) {
          const groupSkipReason = input.originalRunId
            ? `resumed from run ${input.originalRunId}`
            : 'resumed from prior run';
          for (const stage of entry.stages) {
            stageCounter++;
            const skippedRun = makeSkippedStageRun(stage.name, groupSkipReason);
            this.events?.onStageComplete?.({
              stage_name: stage.name,
              stage_index: stageCounter - 1,
              total_stages: totalStages,
              status: 'skipped',
              attempts: 0,
              duration_ms: 0,
              skipped_reason: groupSkipReason,
            });
            pipelineRun.stages.push(skippedRun);
            previousStageName = stage.name;
          }
          clearGroupFeedback(pipelineContext);
          continue;
        }

        const groupResult = await this.groupOrchestrator.run(
          entry,
          pipelineContext,
          stageCounter,
          totalStages,
          userInputValue,
          projectPaths,
          runToolRegistry,
          runMiddleware,
          pipelineRun.id,
          signal,
          skipSet,
          input.originalRunId,
        );
        this.addPipelineUsage(groupResult.totalTokenUsage);
        this.pipelineTotals.tokens += groupResult.totalTokensDelta;
        this.pipelineTotals.toolCalls += groupResult.totalToolCallsDelta;

        pipelineRun.stages.push(...groupResult.stageRuns);
        stageCounter += groupResult.stagesExecuted;
        // Update previousStageName to the last stage in the group
        if (entry.stages.length > 0) {
          previousStageName = entry.stages[entry.stages.length - 1].name;
        }

        // Clear group feedback after group completes
        clearGroupFeedback(pipelineContext);

        if (groupResult.status === 'rejected' || groupResult.status === 'failed' || groupResult.status === 'cancelled') {
          pipelineRun.status = groupResult.status;
          pipelineRun.completed_at = new Date().toISOString();
          if (groupResult.status === 'cancelled') {
            const lastStage = pipelineRun.stages[pipelineRun.stages.length - 1];
            this.events?.onPipelineCancelled?.({
              run_id: pipelineRun.id,
              cancelled_at_stage: lastStage?.stage_name ?? 'unknown',
              duration_ms: Date.now() - pipelineStartTime,
            });
          }
          await this.config.db?.savePipelineRun(pipelineRun);
          if (runMiddleware && ownsMiddleware) {
            await this.persistKeymap(pipelineRun.id, runMiddleware.getKeymap());
          }
          this.events?.onPipelineComplete?.({
            pipeline_name: pipeline.name,
            run_id: pipelineRun.id,
            status: pipelineRun.status,
            duration_ms: Date.now() - pipelineStartTime,
            total_tokens: this.pipelineTotals.tokens,
            total_tool_calls: this.pipelineTotals.toolCalls,
            ...(this.pipelineUsageReported ? { token_usage: this.pipelineUsage } : {}),
          });
          this.emitter.emit({ type: 'pipeline_complete', pipelineId: pipelineRun.id });
          return pipelineRun;
        }
      } else if (isMapStage(entry)) {
        // ========== MAP (FAN-OUT) ==========
        stageCounter++;

        // Skip stage if resuming from a later stage
        if (skipSet.has(entry.map)) {
          const skippedReason = input.originalRunId
            ? `resumed from run ${input.originalRunId}`
            : 'resumed from prior run';
          const skippedRun = makeSkippedStageRun(entry.map, skippedReason);
          this.events?.onStageComplete?.({
            stage_name: entry.map,
            stage_index: stageCounter - 1,
            total_stages: totalStages,
            status: 'skipped',
            attempts: 0,
            duration_ms: 0,
            skipped_reason: skippedReason,
          });
          pipelineRun.stages.push(skippedRun);
          previousStageName = entry.map;
          continue;
        }

        const mapResult = await this.mapOrchestrator.run(
          entry,
          pipelineContext,
          stageCounter - 1,
          totalStages,
          pipelineRun.id,
          input.depth ?? 0,
          pipeline.name,
          signal,
          runMiddleware,
        );

        // A map stage's own cost is the sum of the child runs it spawned.
        this.addPipelineUsage(mapResult.tokenUsage);
        this.pipelineTotals.tokens += mapResult.tokenUsage?.total_tokens ?? 0;

        pipelineRun.stages.push(mapResult.stageRun);

        if (mapResult.status === 'failed' || mapResult.status === 'cancelled') {
          pipelineRun.status = mapResult.status;
          pipelineRun.completed_at = new Date().toISOString();
          if (mapResult.status === 'cancelled') {
            this.events?.onPipelineCancelled?.({
              run_id: pipelineRun.id,
              cancelled_at_stage: mapResult.stageRun.stage_name,
              duration_ms: Date.now() - pipelineStartTime,
            });
          }
          await this.config.db?.savePipelineRun(pipelineRun);
          if (runMiddleware && ownsMiddleware) {
            await this.persistKeymap(pipelineRun.id, runMiddleware.getKeymap());
          }
          this.events?.onPipelineComplete?.({
            pipeline_name: pipeline.name,
            run_id: pipelineRun.id,
            status: pipelineRun.status,
            duration_ms: Date.now() - pipelineStartTime,
            total_tokens: this.pipelineTotals.tokens,
            total_tool_calls: this.pipelineTotals.toolCalls,
            ...(this.pipelineUsageReported ? { token_usage: this.pipelineUsage } : {}),
          });
          this.emitter.emit({ type: 'pipeline_complete', pipelineId: pipelineRun.id });
          return pipelineRun;
        }

        // Propagate the collected fan-out output to downstream stages.
        if (mapResult.output !== undefined) {
          addStageOutput(pipelineContext, entry.map, mapResult.output);
        }
        previousStageName = entry.map;
      } else if (isCallStage(entry)) {
        // ========== CALL (ONE-SHOT SUB-PIPELINE) ==========
        stageCounter++;

        // Skip stage if resuming from a later stage
        if (skipSet.has(entry.call)) {
          const skippedReason = input.originalRunId
            ? `resumed from run ${input.originalRunId}`
            : 'resumed from prior run';
          const skippedRun = makeSkippedStageRun(entry.call, skippedReason);
          this.events?.onStageComplete?.({
            stage_name: entry.call,
            stage_index: stageCounter - 1,
            total_stages: totalStages,
            status: 'skipped',
            attempts: 0,
            duration_ms: 0,
            skipped_reason: skippedReason,
          });
          pipelineRun.stages.push(skippedRun);
          previousStageName = entry.call;
          continue;
        }

        const callResult = await this.callOrchestrator.run(
          entry,
          pipelineContext,
          stageCounter - 1,
          totalStages,
          pipelineRun.id,
          input.depth ?? 0,
          signal,
          runMiddleware,
        );

        this.addPipelineUsage(callResult.tokenUsage);
        this.pipelineTotals.tokens += callResult.tokenUsage?.total_tokens ?? 0;

        pipelineRun.stages.push(callResult.stageRun);

        // A tolerated failure (`on_failure: continue`) is recorded as a failed
        // stage but does not stop the run: whatever the child's last stage
        // emitted is propagated, and a child that emitted nothing leaves this
        // stage name absent from the context so a downstream stage applies its
        // own safe default. Cancellation is never tolerated.
        const failureTolerated =
          callResult.status === 'failed' && entry.on_failure === 'continue';

        if (!failureTolerated && (callResult.status === 'failed' || callResult.status === 'cancelled')) {
          pipelineRun.status = callResult.status;
          pipelineRun.completed_at = new Date().toISOString();
          if (callResult.status === 'cancelled') {
            this.events?.onPipelineCancelled?.({
              run_id: pipelineRun.id,
              cancelled_at_stage: callResult.stageRun.stage_name,
              duration_ms: Date.now() - pipelineStartTime,
            });
          }
          await this.config.db?.savePipelineRun(pipelineRun);
          if (runMiddleware && ownsMiddleware) {
            await this.persistKeymap(pipelineRun.id, runMiddleware.getKeymap());
          }
          this.events?.onPipelineComplete?.({
            pipeline_name: pipeline.name,
            run_id: pipelineRun.id,
            status: pipelineRun.status,
            duration_ms: Date.now() - pipelineStartTime,
            total_tokens: this.pipelineTotals.tokens,
            total_tool_calls: this.pipelineTotals.toolCalls,
            ...(this.pipelineUsageReported ? { token_usage: this.pipelineUsage } : {}),
          });
          this.emitter.emit({ type: 'pipeline_complete', pipelineId: pipelineRun.id });
          return pipelineRun;
        }

        // Propagate the child pipeline's output to downstream stages.
        if (callResult.output !== undefined) {
          addStageOutput(pipelineContext, entry.call, callResult.output);
        }
        previousStageName = entry.call;
      } else {
        // ========== SIMPLE STAGE ==========
        stageCounter++;

        // Skip stage if resuming from a later stage
        if (skipSet.has(entry.name)) {
          const skippedReason = input.originalRunId
            ? `resumed from run ${input.originalRunId}`
            : 'resumed from prior run';
          const skippedRun = makeSkippedStageRun(entry.name, skippedReason);
          this.events?.onStageComplete?.({
            stage_name: entry.name,
            stage_index: stageCounter - 1,
            total_stages: totalStages,
            status: 'skipped',
            attempts: 0,
            duration_ms: 0,
            skipped_reason: skippedReason,
          });
          pipelineRun.stages.push(skippedRun);
          previousStageName = entry.name;
          continue;
        }

        const result = await this.stageExecutor.execute(
          entry,
          pipelineContext,
          previousStageName,
          userInputValue,
          stageCounter - 1,
          totalStages,
          projectPaths,
          runToolRegistry,
          runMiddleware,
          pipelineRun.id,
          signal,
        );
        this.addPipelineUsage(result.tokenUsage);
        this.pipelineTotals.tokens += result.tokensDelta ?? 0;
        this.pipelineTotals.toolCalls += result.toolCallsDelta ?? 0;

        pipelineRun.stages.push(result.stageRun);

        if (result.status === 'failed' || result.status === 'rejected' || result.status === 'cancelled') {
          pipelineRun.status = result.stageRun.status;
          pipelineRun.completed_at = new Date().toISOString();
          if (result.status === 'cancelled') {
            this.events?.onPipelineCancelled?.({
              run_id: pipelineRun.id,
              cancelled_at_stage: result.stageRun.stage_name,
              duration_ms: Date.now() - pipelineStartTime,
            });
          }
          await this.config.db?.savePipelineRun(pipelineRun);
          if (runMiddleware && ownsMiddleware) {
            await this.persistKeymap(pipelineRun.id, runMiddleware.getKeymap());
          }
          this.events?.onPipelineComplete?.({
            pipeline_name: pipeline.name,
            run_id: pipelineRun.id,
            status: pipelineRun.status,
            duration_ms: Date.now() - pipelineStartTime,
            total_tokens: this.pipelineTotals.tokens,
            total_tool_calls: this.pipelineTotals.toolCalls,
            ...(this.pipelineUsageReported ? { token_usage: this.pipelineUsage } : {}),
          });
          this.emitter.emit({ type: 'pipeline_complete', pipelineId: pipelineRun.id });
          return pipelineRun;
        }

        if (result.lastAgentOutput !== undefined) {
          addStageOutput(pipelineContext, entry.name, result.lastAgentOutput);
        }
        if (result.toolCalls && result.toolCalls.length > 0) {
          addStageToolResults(pipelineContext, entry.name, result.toolCalls);
        }

        previousStageName = entry.name;
      }
    }

    // 5. All stages succeeded
    pipelineRun.status = 'success';
    pipelineRun.completed_at = new Date().toISOString();

    // 6. Persist then emit (DB must be updated before SSE fires, so spawnAndWait GET sees final status)
    await this.config.db?.savePipelineRun(pipelineRun);
    if (runMiddleware && ownsMiddleware) {
      await this.persistKeymap(pipelineRun.id, runMiddleware.getKeymap());
    }
    this.events?.onPipelineComplete?.({
      pipeline_name: pipeline.name,
      run_id: pipelineRun.id,
      status: pipelineRun.status,
      duration_ms: Date.now() - pipelineStartTime,
      total_tokens: this.pipelineTotals.tokens,
      total_tool_calls: this.pipelineTotals.toolCalls,
      ...(this.pipelineUsageReported ? { token_usage: this.pipelineUsage } : {}),
    });
    this.emitter.emit({ type: 'pipeline_complete', pipelineId: pipelineRun.id });

    return pipelineRun;
  }

  /** For external listeners via the generic event bus */
  onEvent(listener: (event: import('./events.js').PipelineEvent) => void): void {
    this.emitter.on(listener);
  }

  // -- Private --

  private async persistKeymap(runId: string, keymap: Record<string, string>): Promise<void> {
    if (Object.keys(keymap).length === 0) return;
    try {
      const { mkdir, writeFile } = await import('node:fs/promises');
      const { join } = await import('node:path');
      // configsDir is .studio/ directly — keymap goes in .studio/runs/anonymization/
      const anonDir = keymapDir(this.config.configsDir);
      await mkdir(anonDir, { recursive: true });
      const cutoff = Date.now() - KEYMAP_TTL_MS;
      await purgeKeymaps(anonDir, (_id, mtimeMs) => mtimeMs < cutoff);
      const keymapPath = join(anonDir, `${runId}.keymap.json`);
      await writeFile(keymapPath, JSON.stringify(keymap, null, 2), 'utf-8');
    } catch {
      // Non-fatal — keymap persistence is best-effort
    }
  }
}
