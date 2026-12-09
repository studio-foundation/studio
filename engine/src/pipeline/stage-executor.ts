// StageExecutor — extracted from PipelineEngine.executeStage()
// Handles the execution of a single pipeline stage: ralph loop, validation, hooks, observability.

import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import type {
  StageDefinition,
  StageRun,
  TaskRun,
  AgentRun,
  OutputContract,
  ResolvedAgentConfig,
  TokenUsage,
  ToolCall,
} from '@studio-foundation/contracts';
import { accumulateTokenUsage, emptyTokenUsage } from '@studio-foundation/contracts';
import {
  ralph,
  validateSchema,
  validateToolCalls,
  validateRequiredTools,
  validateCountedTools,
  validateToolGroups,
  validatePerToolCalls,
  compose,
  exponentialBackoff,
  fixedDelay,
  noDelay,
  type ExecutionContext as RalphExecutionContext,
  type Validator,
  type ToolCallRequirements,
} from '@studio-foundation/ralph';
import {
  runAgent,
  runScript,
  type AgentRunResult,
  type ToolRegistry,
  type ProviderRegistry,
  type TaskInput,
  AnonymizationMiddleware,
} from '@studio-foundation/runner';
import { buildTaskInput } from './task-input.js';
import { loadAgentProfile } from './agent-loader.js';
import { loadContract } from './contract-loader.js';
import { loadSkillFiles, type SkillContent } from './skill-loader.js';
import { runPreToolHooks, runStageHook, runToolHook } from './hook-executor.js';
import {
  getContextForStage,
  buildContextKeys,
  buildContextContent,
  type PipelineContext,
} from './context-propagation.js';
import { evaluateCondition } from './condition-evaluator.js';
import { deriveStageStatus } from '../state/status-derivation.js';
import { transition } from '../state/state-machine.js';
import { postValidate, type PostValidationResult } from './post-validator.js';
import { runExternalValidators } from './external-validator.js';
import { checkExpectedOutputs } from './output-checker.js';
import { loadContextPacks } from './context-pack-loader.js';
import type { EngineEvents, StageContextEvent } from '../events.js';
import { PipelineEventEmitter } from '../events.js';
import { resolveProjectRoot, type ProjectPaths, type StageResult } from './types.js';

const TIMING_KEYS = ['llm_turns', 'llm_ms', 'tool_ms'] as const;

// Module-level helpers — verbatim from engine.ts lines 73-95

function summarizeOutput(output: unknown): string {
  if (!output || typeof output !== 'object') return 'no structured output';
  const o = output as Record<string, unknown>;
  const keys = Object.keys(o);
  return `${keys.length} fields: ${keys.slice(0, 3).join(', ')}${keys.length > 3 ? '...' : ''}`;
}


/**
 * The distinct tool failures a run produced, as a stable string, or undefined
 * when no tool failed. Deduplicated and sorted: how many times an agent retried
 * a call within one attempt is its own stochasticity, whereas *which* calls
 * failed is what lies outside it.
 */
export function toolErrorFingerprint(result: { tool_calls?: ToolCall[] }): string | undefined {
  const errors = (result.tool_calls ?? [])
    .filter((tc) => tc.error)
    .map((tc) => `${tc.name}:${tc.error}`);
  if (errors.length === 0) return undefined;
  return [...new Set(errors)].sort().join('\n');
}

export interface StageExecutorConfig {
  events?: EngineEvents;
  emitter: PipelineEventEmitter;
  providerRegistry: ProviderRegistry;
  repoPath?: string;
  configsDir: string;
  pluginSkills?: Record<string, string[]>;
  providerOverride?: string;
  defaultProvider?: string;
  defaultModel?: string;
  runtimes?: Record<string, string>;
  askHuman?: (question: string) => Promise<boolean>;
  reviewStageOutput?: (stageName: string, output: unknown, contract: OutputContract | null) => Promise<{ decision: 'approved' | 'edited'; output: unknown }>;
}

export class StageExecutor {
  constructor(private config: StageExecutorConfig) {}

  async execute(
    stageDef: StageDefinition,
    pipelineContext: PipelineContext,
    previousStageName: string | undefined,
    userInput: string | Record<string, unknown>,
    stageIndex: number,
    totalStages: number,
    paths: ProjectPaths,
    toolRegistry: ToolRegistry | undefined,
    runMiddleware?: AnonymizationMiddleware | null,
    runId?: string,
    signal?: AbortSignal,
  ): Promise<StageResult> {
    const stageRunId = randomUUID();
    const stageStartedAt = new Date().toISOString();

    // Create stage run shell
    const stageRun: StageRun = {
      id: stageRunId,
      stage_name: stageDef.name,
      status: 'running',
      started_at: stageStartedAt,
      tasks: [],
    };

    this.config.events?.onStageStart?.({
      stage_name: stageDef.name,
      stage_index: stageIndex,
      total_stages: totalStages,
      max_attempts: stageDef.ralph?.max_attempts ?? 3,
    });
    this.config.emitter.emit({ type: 'stage_start', stageId: stageRunId, stageName: stageDef.name });

    // Evaluate condition — skip stage if false
    if (stageDef.condition !== undefined) {
      const shouldRun = evaluateCondition(stageDef.condition, {
        input: pipelineContext.input,
        stageOutputs: pipelineContext.stageOutputs,
      });
      if (!shouldRun) {
        stageRun.status = 'skipped';
        stageRun.completed_at = new Date().toISOString();
        stageRun.tasks = [];
        stageRun.attempts = 0;
        this.config.events?.onStageComplete?.({
          stage_name: stageDef.name,
          stage_index: stageIndex,
          total_stages: totalStages,
          status: 'skipped',
          attempts: 0,
          duration_ms: 0,
        });
        this.config.emitter.emit({ type: 'stage_complete', stageId: stageRunId, stageName: stageDef.name });
        return { stageRun, status: 'skipped' };
      }
    }

    // Load agent profile — only for LLM stages (script stages have no agent)
    let agentConfig: Awaited<ReturnType<typeof loadAgentProfile>> | null = null;
    let compactAgentConfig: Awaited<ReturnType<typeof loadAgentProfile>> | null = null;
    let pluginSkills: string[] = [];
    let projectSkills: SkillContent[] = [];
    if (stageDef.agent) {
      agentConfig = await loadAgentProfile(stageDef.agent, paths.agentsDir);
      // Apply defaults from config.yaml when agent YAML omits provider/model
      if (!agentConfig.provider) agentConfig.provider = this.config.defaultProvider;
      if (!agentConfig.model) agentConfig.model = this.config.defaultModel;
      if (this.config.providerOverride) {
        agentConfig.provider = this.config.providerOverride;
      }
      if (!agentConfig.provider) {
        throw new Error(`Agent '${stageDef.agent}' has no provider and no default is configured. Run: studio config set provider <name>`);
      }
      if (!agentConfig.model) {
        throw new Error(`Agent '${stageDef.agent}' has no model and no default is configured. Run: studio config set defaults.model <model>`);
      }
      // Loaded here because these paths are the engine's (INV-09), assembled in
      // the runner's prompt-builder because the prompt is not (INV-06).
      if (agentConfig.plugins?.length && this.config.pluginSkills) {
        pluginSkills = agentConfig.plugins.flatMap((p) => this.config.pluginSkills![p] ?? []);
      }
      if (agentConfig.skills?.length) {
        projectSkills = await loadSkillFiles(agentConfig.skills, paths.skillsDir);
      }
      if (agentConfig.compact) {
        if (!agentConfig.compact.summarizer) {
          throw new Error(`Agent '${stageDef.agent}' sets 'compact.threshold_tokens' but no 'compact.summarizer' in stage '${stageDef.name}' — compaction cannot run without a summarizer agent.`);
        }
        const summarizerName = agentConfig.compact.summarizer;
        compactAgentConfig = await loadAgentProfile(summarizerName, paths.agentsDir);
        if (!compactAgentConfig.provider) compactAgentConfig.provider = this.config.defaultProvider;
        if (!compactAgentConfig.model) compactAgentConfig.model = this.config.defaultModel;
        if (this.config.providerOverride) {
          compactAgentConfig.provider = this.config.providerOverride;
        }
        if (!compactAgentConfig.provider) {
          throw new Error(`Agent '${summarizerName}' (compact.summarizer) has no provider and no default is configured. Run: studio config set provider <name>`);
        }
        if (!compactAgentConfig.model) {
          throw new Error(`Agent '${summarizerName}' (compact.summarizer) has no model and no default is configured. Run: studio config set defaults.model <model>`);
        }
      }
    }

    // Validate: stage must have either agent (LLM) or script (script executor)
    if (!stageDef.agent && !stageDef.script) {
      throw new Error(`Stage '${stageDef.name}' must have either 'agent' (for LLM) or 'script' (for script executor)`);
    }

    const stageHooks = stageDef.hooks;
    const hookCwd = this.config.repoPath ?? this.config.configsDir;
    const projectRoot = resolveProjectRoot(this.config.configsDir);
    const hookEnv = { STUDIO_PROJECT_DIR: projectRoot };

    // Load output contract if specified
    let contract: OutputContract | null = null;
    if (stageDef.contract) {
      const contractName = stageDef.contract.replace('.contract.yaml', '');
      contract = await loadContract(contractName, paths.contractsDir);
    }

    // Build context for this stage
    const agentContext = getContextForStage(pipelineContext, stageDef, previousStageName);

    // Load context packs if stage defines any
    if (stageDef.context?.packs?.length) {
      agentContext.context_packs = await loadContextPacks(
        stageDef.context.packs,
        paths.projectDir,
        pipelineContext.repoPath,
      );
    }

    // Emit context observability event (zero work if no handler registered)
    if (this.config.events?.onStageContext) {
      const debugFlag = process.env.DEBUG ?? '';
      const includeContent = debugFlag.includes('studio:context');
      const includePrompt  = debugFlag.includes('studio:context:verbose');

      const contextEvent: StageContextEvent = {
        stage: stageDef.name,
        run_id: runId ?? '',
        context_keys: buildContextKeys(agentContext, pipelineContext.stageOutputSizes),
        ...(includeContent ? { context_content: buildContextContent(agentContext) } : {}),
        ...(includePrompt && agentConfig ? { system_prompt: agentConfig.system_prompt } : {}),
      };

      this.config.events.onStageContext(contextEvent);
    }

    // Create a single task run (1 stage = 1 task = 1 ralph call)
    const taskRun: TaskRun = {
      id: randomUUID(),
      task_name: stageDef.name,
      status: 'running',
      started_at: stageStartedAt,
      agent_runs: [],
    };

    // Build the validator for ralph using ralph's own validators
    const ralphValidator = this.buildValidator(contract, stageDef);

    // Resolve retry strategy
    const retryStrategy = this.resolveRetryStrategy(stageDef.ralph?.retry_strategy);

    // Create per-stage middleware if agent requests it (and no run-level middleware)
    const stageMiddleware = (!runMiddleware && agentConfig?.anonymize)
      ? new AnonymizationMiddleware(undefined, undefined, pipelineContext.anonymizeFields)
      : null;

    // Run on_stage_start hooks before the ralph loop
    if (stageHooks?.on_stage_start?.length) {
      for (const hook of stageHooks.on_stage_start) {
        const hookResult = await runStageHook(hook, hookCwd, {}, hookEnv);
        if (!hookResult.success) {
          const onFailure = hook.on_failure ?? 'warn';
          if (onFailure === 'fail') {
            stageRun.status = 'failed';
            stageRun.completed_at = new Date().toISOString();
            stageRun.tasks = [];
            this.config.events?.onStageComplete?.({
              stage_name: stageDef.name,
              stage_index: stageIndex,
              total_stages: totalStages,
              status: 'failed',
              attempts: 0,
              duration_ms: Date.now() - new Date(stageStartedAt).getTime(),
            });
            this.config.emitter.emit({ type: 'stage_complete', stageId: stageRunId, stageName: stageDef.name });
            return { stageRun, status: 'failed' };
          } else if (onFailure === 'reject') {
            stageRun.status = 'rejected';
            stageRun.rejection_reason = `on_stage_start hook failed: ${hook.command}`;
            stageRun.completed_at = new Date().toISOString();
            stageRun.tasks = [];
            this.config.events?.onStageComplete?.({
              stage_name: stageDef.name,
              stage_index: stageIndex,
              total_stages: totalStages,
              status: 'rejected',
              attempts: 0,
              duration_ms: Date.now() - new Date(stageStartedAt).getTime(),
            });
            this.config.emitter.emit({ type: 'stage_complete', stageId: stageRunId, stageName: stageDef.name });
            return {
              stageRun,
              status: 'rejected',
              postValidation: {
                accepted: false,
                rejection_reason: `on_stage_start hook failed: ${hook.command}`,
                rejection_details: hookResult.stderr ? [hookResult.stderr] : [],
              },
            };
          } else {
            // warn (default)
            console.warn(`[on_stage_start] hook failed for stage "${stageDef.name}": ${hookResult.stderr}`);
          }
        }
      }
    }

    // Build tool hook callbacks for runAgent
    const onPreToolUse = stageHooks?.pre_tool_use?.length
      ? async (event: { tool: string; params: Record<string, unknown>; timestamp: number }) => {
          const matchingHooks = stageHooks!.pre_tool_use!.filter(h => h.matcher === event.tool);
          return runPreToolHooks(matchingHooks, event, hookCwd, {
            env: hookEnv,
            askHuman: this.config.askHuman,
            onAsk: (ask) => this.config.events?.onHookAsk?.({ tool: event.tool, ...ask }),
          });
        }
      : undefined;

    const onPostToolUse = stageHooks?.post_tool_use?.length
      ? async (event: { tool: string; params: Record<string, unknown>; result: unknown; error?: string; timestamp: number }) => {
          const matchingHooks = stageHooks!.post_tool_use!.filter(h => h.matcher === event.tool);
          for (const hook of matchingHooks) {
            const hookResult = await runToolHook(hook, event.params, hookCwd, hookEnv);
            if (!hookResult.success) {
              const onFailure = hook.on_failure ?? 'warn';
              if (onFailure === 'reject') {
                return { append_message: `Post-hook failed: ${hookResult.stderr || hookResult.stdout}` };
              } else {
                console.warn(`[post_tool_use] hook failed for "${event.tool}" in stage "${stageDef.name}": ${hookResult.stderr}`);
              }
            }
          }
          return {};
        }
      : undefined;

    // Every attempt costs tokens, including the ones that failed validation.
    // Accumulating here (rather than reading the winning attempt's usage) is what
    // makes a stage that retried twice report what it actually spent. ralph stays
    // generic — it never learns what a token is (INV-02).
    const stageUsage: TokenUsage = emptyTokenUsage();
    let stageUsageReported = false;
    // Summed the same way; a field no attempt reported stays unset, never zero.
    const stageTiming: Partial<Record<(typeof TIMING_KEYS)[number], number>> = {};

    // Execute ralph loop — catch unexpected executor throws (network errors, etc.)
    // and convert them to a failed stage rather than crashing the pipeline.
    let ralphResult: Awaited<ReturnType<typeof ralph<AgentRunResult>>>;
    try {
      ralphResult = await ralph<AgentRunResult>({
      executor: async (execContext: RalphExecutionContext) => {
        const agentRunId = randomUUID();
        const agentRunStartedAt = new Date().toISOString();

        const taskInput: TaskInput = buildTaskInput(userInput, contract?.name);

        // Map ralph context to runner context
        const runnerExecContext = {
          attempt: execContext.attempt,
          previous_failures: execContext.previousFailures.map(f => ({
            error: f,
            tool_calls_count: 0,
          })),
        };

        const result = stageDef.agent
          ? await runAgent({
              agent: agentConfig as ResolvedAgentConfig,
              task: taskInput,
              context: agentContext,
              executionContext: runnerExecContext,
              compactAgent: compactAgentConfig as ResolvedAgentConfig | undefined,
              resolvedContext: { input: pipelineContext.input },
              toolRegistry: toolRegistry!,
              providerRegistry: this.config.providerRegistry,
              outputContract: contract ?? undefined,
              pluginSkills,
              skills: projectSkills,
              projectInvariants: pipelineContext.invariantsContent,
              maxToolCalls: stageDef.ralph?.max_tool_calls,
              anonymizationMiddleware: runMiddleware ?? stageMiddleware ?? undefined,
              timeoutMs: stageDef.timeout_ms,
              signal,
              callbacks: {
                ...(this.config.events ? {
                  onToolCallStart: this.config.events.onToolCallStart
                    ? (e) => this.config.events!.onToolCallStart!({ stage: stageDef.name, ...e })
                    : undefined,
                  onToolCallComplete: this.config.events.onToolCallComplete
                    ? (e) => this.config.events!.onToolCallComplete!({ stage: stageDef.name, ...e })
                    : undefined,
                  onAgentThinking: this.config.events.onAgentThinking
                    ? (e) => this.config.events!.onAgentThinking!({ stage: stageDef.name, ...e })
                    : undefined,
                  onAgentProgress: this.config.events.onAgentProgress
                    ? (e) => this.config.events!.onAgentProgress!({ stage: stageDef.name, ...e })
                    : undefined,
                  onAgentToken: this.config.events.onAgentToken
                    ? (e) => this.config.events!.onAgentToken!({ stage: stageDef.name, ...e })
                    : undefined,
                } : {}),
                ...(onPreToolUse ? { onPreToolUse } : {}),
                ...(onPostToolUse ? { onPostToolUse } : {}),
              },
            })
          : await runScript({
              scriptPath: resolve(projectRoot, stageDef.script!),
              runtime: stageDef.runtime ?? 'shell',
              context: agentContext,
              cwd: this.config.repoPath ?? this.config.configsDir,
              env: hookEnv,
              timeoutMs: stageDef.timeout_ms,
              runtimes: this.config.runtimes,
            });

        // Record agent run. A terminal executor error (a crashed script, max
        // tool iterations) must land on the run as status 'failed' + error —
        // otherwise the reason the runner already captured (e.g. a python
        // stage's stderr) never reaches `studio status`, the run JSONL, or the
        // CLI's "Errors:" line, which read the last agent run's error. (STU-568)
        const agentRun: AgentRun = {
          id: agentRunId,
          agent_name: agentConfig?.name ?? `script:${stageDef.script ?? 'unknown'}`,
          attempt: execContext.attempt,
          status: result.error ? 'failed' : 'success',
          tool_calls: result.tool_calls_count,
          started_at: agentRunStartedAt,
          completed_at: new Date().toISOString(),
          output: result.output,
          ...(result.error ? { error: result.error } : {}),
        };
        taskRun.agent_runs.push(agentRun);

        if (result.token_usage) {
          accumulateTokenUsage(stageUsage, result.token_usage);
          stageUsageReported = true;
        }
        for (const key of TIMING_KEYS) {
          if (result[key] !== undefined) stageTiming[key] = (stageTiming[key] ?? 0) + result[key]!;
        }

        return result;
      },
      validator: ralphValidator,
      maxAttempts: stageDef.ralph?.max_attempts ?? 3,
      retryStrategy,
      // A script stage is deterministic: re-running the same command on the
      // same stdin yields the same result, so a process-level error (a startup
      // crash, a non-zero exit, a timeout) will not heal on retry. Fail fast
      // instead of burning every attempt on an identical crash. Agent stages
      // are stochastic and keep their retries. (STU-568)
      isFatal: stageDef.agent ? undefined : (result) => result.error != null,
      // An agent stage is stochastic, so it keeps its retries — unless what
      // failed is a tool, identically, twice running. That is not the model
      // varying; it is the model having no reach over the outcome. Compared on
      // the tool error alone: two attempts whose prose differs but whose tool
      // failure does not are exactly the case this catches. (STU-864)
      failureFingerprint: stageDef.agent ? toolErrorFingerprint : undefined,
      isRetryable: (result) => result.retryable !== false,
      signal,
      onRetry: async (event) => {
        // Extract raw output for diagnostic logging
        const rawOutput = typeof event.result.output === 'string'
          ? event.result.output
          : JSON.stringify(event.result.output, null, 2);

        this.config.events?.onTaskRetry?.({
          stage: stageDef.name,
          attempt: event.attempt,
          max_attempts: stageDef.ralph?.max_attempts ?? 3,
          failures: event.allFailures,
          agent_output_raw: rawOutput,
          tool_calls_count: event.result.tool_calls_count,
          // What this discarded attempt cost — the part of a stage's bill that
          // is invisible from the stage total alone.
          token_usage: event.result.token_usage,
        });
        this.config.emitter.emit({
          type: 'task_retry',
          stageName: stageDef.name,
          attempt: event.attempt,
          failures: event.allFailures,
          rawOutput,
        });
      },
      // The last attempt's rejection reasons would otherwise vanish: the agent
      // ran fine (status 'success', no `error`) and only failed contract
      // validation, so without this a parent `map` stage reads "no error
      // recorded" instead of naming what the contract rejected (STU-1483).
      onExhausted: (_result, allFailures) => {
        const lastAgentRun = taskRun.agent_runs[taskRun.agent_runs.length - 1];
        if (lastAgentRun && !lastAgentRun.error && allFailures.length > 0) {
          lastAgentRun.error = allFailures.join('; ');
        }
      },
      });
    } catch (err) {
      // AbortError from signal propagation is handled inside ralph (returns 'cancelled').
      // Any other throw is a technical failure (network, timeout, etc.) — mark stage failed.
      // Record it as a failed agent run: the executor throws before it can push one, so
      // without this every reader (`studio status`, `logs`, the run JSONL, the CLI's own
      // "Errors:" line) reports a stage that failed for no stated reason (STU-561).
      taskRun.agent_runs.push({
        id: randomUUID(),
        agent_name: agentConfig?.name ?? `script:${stageDef.script ?? 'unknown'}`,
        attempt: 1,
        status: 'failed',
        tool_calls: 0,
        started_at: stageStartedAt,
        completed_at: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      });
      taskRun.status = 'failed';
      taskRun.completed_at = new Date().toISOString();
      stageRun.status = transition('running', 'fail');
      stageRun.completed_at = new Date().toISOString();
      stageRun.tasks = [taskRun];
      this.config.events?.onStageComplete?.({
        stage_name: stageDef.name,
        stage_index: stageIndex,
        total_stages: totalStages,
        status: 'failed',
        attempts: 1,
        duration_ms: Date.now() - new Date(stageStartedAt).getTime(),
      });
      this.config.emitter.emit({ type: 'stage_complete', stageId: stageRunId, stageName: stageDef.name });
      return { stageRun, status: 'failed' };
    }

    // Persist stage-level keymap if we created a stage middleware
    if (stageMiddleware) {
      await this.persistKeymap(runId ?? stageRunId, stageMiddleware.getKeymap());
    }

    // Derive stage status from ralph result
    let stageStatus = deriveStageStatus(ralphResult);

    // Cancelled — skip post-validation and hooks
    if (stageStatus === 'cancelled') {
      stageRun.status = transition('running', 'cancel');
      stageRun.completed_at = new Date().toISOString();
      taskRun.status = 'failed'; // closest existing TaskRun status
      taskRun.completed_at = new Date().toISOString();
      stageRun.tasks = [taskRun];
      this.config.events?.onStageComplete?.({
        stage_name: stageDef.name,
        stage_index: stageIndex,
        total_stages: totalStages,
        status: 'cancelled',
        attempts: ralphResult.attempts,
        duration_ms: Date.now() - new Date(stageStartedAt).getTime(),
      });
      this.config.emitter.emit({ type: 'stage_complete', stageId: stageRunId, stageName: stageDef.name });
      return { stageRun, status: 'cancelled' };
    }

    // Post-validation: check if a successful output is semantically rejected
    // (valid JSON, but a field the contract watches carries a rejecting value)
    let postResult: PostValidationResult | undefined;
    if (stageStatus === 'success' && contract?.post_validation?.rejection_detection) {
      const agentOutput = ralphResult.status === 'success' ? ralphResult.result?.output : undefined;
      postResult = postValidate(agentOutput, contract);

      if (!postResult.accepted) {
        stageStatus = 'rejected';
      }
    }

    // Run on_stage_complete hooks — only when stage succeeded (including post-validation)
    if (stageStatus === 'success' && stageHooks?.on_stage_complete?.length) {
      const stageOutput = ralphResult.status === 'success'
        ? (ralphResult.result?.output as Record<string, unknown> ?? {})
        : {};
      for (const hook of stageHooks.on_stage_complete) {
        const hookResult = await runStageHook(hook, hookCwd, stageOutput, hookEnv);
        if (!hookResult.success) {
          const onFailure = hook.on_failure ?? 'warn';
          if (onFailure === 'reject') {
            stageStatus = 'rejected';
            postResult = {
              accepted: false,
              rejection_reason: `on_stage_complete hook failed: ${hook.command}`,
              rejection_details: hookResult.stderr ? [hookResult.stderr] : [],
            };
            break;
          } else if (onFailure === 'fail') {
            stageStatus = 'failed';
            postResult = {
              accepted: false,
              rejection_reason: `on_stage_complete hook failed: ${hook.command}`,
              rejection_details: hookResult.stderr ? [hookResult.stderr] : [],
            };
            break;
          } else {
            // warn (default)
            console.warn(`[on_stage_complete] hook failed for stage "${stageDef.name}": ${hookResult.stderr}`);
          }
        }
      }
    }

    // Modeled on `on_failure: ask` — the engine only knows a human may change
    // the output, never what it means.
    if (stageStatus === 'success' && stageDef.approval) {
      const originalOutput = ralphResult.status === 'success' ? ralphResult.result?.output : undefined;
      const emitPause = (decision: 'approved' | 'edited' | 'auto_approved' | 'failed', resolvedOutput: unknown) =>
        this.config.events?.onStagePause?.({
          stage_name: stageDef.name,
          original_output: originalOutput,
          resolved_output: resolvedOutput,
          decision,
        });
      if (this.config.reviewStageOutput) {
        // A rejection here (Ctrl+C, a crashed $EDITOR) must still finalize the
        // stage — every phase before this one runs inside ralph()'s own
        // try/catch, but this phase runs after it exits, unprotected.
        try {
          const review = await this.config.reviewStageOutput(stageDef.name, originalOutput, contract);
          emitPause(review.decision, review.output);
          if (ralphResult.status === 'success' && ralphResult.result) {
            ralphResult.result.output = review.output;
          }
        } catch {
          stageStatus = 'failed';
          emitPause('failed', undefined);
        }
      } else if (stageDef.approval.on_unavailable === 'auto-approve') {
        emitPause('auto_approved', originalOutput);
      } else {
        // 'fail' (default) — nobody to ask, never hang.
        stageStatus = 'failed';
        emitPause('failed', undefined);
      }
    }

    // Finalize task run
    taskRun.status = stageStatus === 'success' ? 'success' : 'failed';
    taskRun.completed_at = new Date().toISOString();

    stageRun.tasks = [taskRun];
    stageRun.status = stageStatus;
    stageRun.completed_at = new Date().toISOString();
    stageRun.attempts = ralphResult.attempts;

    // Extract result data for observability
    const lastResult = ralphResult.status === 'success' ? ralphResult.result : undefined;

    // Populate stage output for observability and context propagation
    if (lastResult?.output !== undefined) {
      stageRun.output = lastResult.output;
    }
    if (stageUsageReported) {
      stageRun.token_usage = stageUsage;
    }
    if (stageStatus === 'rejected' && postResult?.rejection_reason) {
      stageRun.rejection_reason = postResult.rejection_reason;
    }
    Object.assign(stageRun, stageTiming);
    const stageDurationMs = stageRun.completed_at && stageRun.started_at
      ? new Date(stageRun.completed_at).getTime() - new Date(stageRun.started_at).getTime()
      : 0;

    this.config.events?.onStageComplete?.({
      stage_name: stageDef.name,
      stage_index: stageIndex,
      total_stages: totalStages,
      status: stageStatus,
      attempts: ralphResult.attempts,
      duration_ms: stageDurationMs,
      output_summary: stageStatus === 'rejected'
        ? `REJECTED: ${postResult!.rejection_reason}`
        : lastResult ? summarizeOutput(lastResult.output) : undefined,
      output: lastResult?.output,
      tool_calls: lastResult ? lastResult.tool_calls : undefined,
      token_usage: stageUsageReported ? stageUsage : undefined,
      ...stageTiming,
      rejection_reason: postResult?.rejection_reason,
      rejection_details: postResult?.rejection_details,
    });
    this.config.emitter.emit({ type: 'stage_complete', stageId: stageRunId, stageName: stageDef.name });

    return {
      stageRun: stageRun,
      status: stageStatus,
      postValidation: postResult,
      lastAgentOutput: lastResult?.output,
      toolCalls: lastResult?.tool_calls,
      tokenUsage: stageUsageReported ? stageUsage : undefined,
      tokensDelta: stageUsage.total_tokens,
      toolCallsDelta: lastResult?.tool_calls_count ?? 0,
    };
  }

  private buildValidator(
    contract: OutputContract | null,
    stageDef: StageDefinition
  ): Validator<AgentRunResult> {
    // Always fail if runner returned a terminal error (e.g. max tool iterations)
    const errorCheck: Validator<AgentRunResult> = (result) =>
      result.error
        ? { valid: false, errors: [result.error], warnings: [] }
        : { valid: true, errors: [], warnings: [] };

    // No contract → only the error check applies
    if (!contract) {
      return errorCheck;
    }

    // Compose ralph's built-in validators
    const validators: Validator<AgentRunResult>[] = [errorCheck];

    // Schema validation (required_fields presence + field-level type/enum/nested)
    if (contract.schema?.required_fields || contract.schema?.fields) {
      validators.push((result) => validateSchema(result.output, contract));
    }

    // Normalize tool call requirements from contract or stage definition
    const toolCallReqs: ToolCallRequirements | undefined = contract.tool_calls
      ?? (stageDef.tools?.required ? { required_tools: stageDef.tools.required } : undefined);

    // Tool calls count validation
    if (toolCallReqs?.minimum !== undefined || toolCallReqs?.maximum !== undefined || toolCallReqs?.required_tools) {
      validators.push((result) => validateToolCalls(result.tool_calls, toolCallReqs));
    }

    // Required tools validation
    if (toolCallReqs?.required_tools?.length) {
      validators.push((result) => validateRequiredTools(result.tool_calls, toolCallReqs));
    }

    // Counted tools validation (OR semantics — any of these count toward minimum)
    if (toolCallReqs?.counted_tools?.length) {
      validators.push((result) => validateCountedTools(result.tool_calls, toolCallReqs));
    }

    // Tool groups validation (OR per group — at least one tool from each group must be called)
    if (toolCallReqs?.required_tool_groups?.length) {
      validators.push((result) => validateToolGroups(result.tool_calls, toolCallReqs));
    }

    // Per-tool bounds — the stage-wide minimum/maximum say nothing about an
    // individual tool once a stage has several.
    if (toolCallReqs?.per_tool && Object.keys(toolCallReqs.per_tool).length > 0) {
      validators.push((result) => validatePerToolCalls(result.tool_calls, toolCallReqs));
    }

    // External validators — run a command against the REAL output (not tool args).
    // Enforces what the declarative schema can't (cross-field rules, computed
    // constraints); field-level types/enums/nesting live in schema.fields.
    if (contract.validators?.length) {
      const cwd = this.config.repoPath ?? this.config.configsDir;
      validators.push((result) => runExternalValidators(result.output, contract.validators, cwd));
    }

    // Expected outputs — check the filesystem for the files the stage must leave
    // on disk. A "success" return code doesn't prove the artifacts exist; this does.
    if (contract.expected_outputs?.files?.length) {
      const cwd = this.config.repoPath ?? this.config.configsDir;
      validators.push(() => checkExpectedOutputs(contract.expected_outputs, cwd));
    }

    if (validators.length === 0) {
      return () => ({ valid: true, errors: [], warnings: [] });
    }

    return compose(...validators);
  }

  private resolveRetryStrategy(strategyName?: string) {
    switch (strategyName) {
      case 'exponential':
        return exponentialBackoff(1000, 30000);
      case 'fixed':
        return fixedDelay(2000);
      case 'none':
      case 'prompt_escalation':
        // Prompt escalation happens in runner via executionContext
        // No delay needed — ralph handles the retry, runner handles the escalation
        return noDelay();
      default:
        return exponentialBackoff(1000, 30000);
    }
  }

  private async persistKeymap(runId: string, keymap: Record<string, string>): Promise<void> {
    if (Object.keys(keymap).length === 0) return;
    try {
      const { mkdir, writeFile } = await import('node:fs/promises');
      // configsDir is .studio/ directly — keymap goes in .studio/runs/anonymization/
      const anonDir = join(this.config.configsDir, 'runs', 'anonymization');
      await mkdir(anonDir, { recursive: true });
      const keymapPath = join(anonDir, `${runId}.keymap.json`);
      await writeFile(keymapPath, JSON.stringify(keymap, null, 2), 'utf-8');
    } catch {
      // Non-fatal — keymap persistence is best-effort
    }
  }
}
