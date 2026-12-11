import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import yaml from 'js-yaml';
import chalk from 'chalk';
import type { PipelineDefinition, OutputContract } from '@studio-foundation/contracts';
import type { EngineEvents, EventContext, MapItemCompleteEvent } from '@studio-foundation/engine';
import { PipelineEngine, loadPipelineByName, DirectEngineSpawner, validateSchema } from '@studio-foundation/engine';
import { createDefaultRegistry, ToolRegistry, loadProjectTools, loadPlugins, MCPClient, resolveRepoPath } from '@studio-foundation/runner';
import { loadConfig } from '../config.js';
import { applyRunRetention } from '../runs-retention.js';
import type { StudioConfig } from '../config.js';
import {
  SUPPRESS_HINT,
  missingContractWarnings,
  missingContractWarningsEnabled,
} from '../contract-warnings.js';
import { checkConfig, formatConfigCheckError } from '../config-validation.js';
import { checkBinaries, formatBinaryPreflightError } from '../binary-preflight.js';
import type { BinaryRequirement } from '../binary-preflight.js';
import { checkStudioVersion } from '../version-guard.js';
import { ProgressDisplay } from '../output/progress.js';
import { createRunLogger } from '../run-logger.js';
import { FileChangeCollector, formatFileChanges } from '../output/file-changes.js';
import { formatResult } from '../output/formatter.js';
import { validateInputSchema, collectStructuredInput } from '../utils/input-wizard.js';
import { buildStageOutputTargets, writeStageOutputs } from '../stage-output.js';
import { createRunStore } from '../run-store-factory.js';
import type { AnyRunStore } from '@studio-foundation/engine';

interface RunOptions {
  input?: string;
  inputFile?: string;
  repo?: string;
  repoUrl?: string;
  config?: string;
  json?: boolean;
  verbose?: boolean;
  live?: boolean;
  provider?: string;
  model?: string;
  anonymize?: boolean;
  includeCleartext?: boolean;
  streamItems?: boolean;
  outputFile?: string;
  stageOutput?: string[];
}

/**
 * Tag prefixing each --stream-items NDJSON line on stderr. A parent process
 * (the wiki-creator fan-out scripts) tails stderr, keeps lines with this tag,
 * and renders each map item's output in its own vocabulary as it lands —
 * stdout stays reserved for the --json aggregate.
 */
export const MAP_ITEM_STREAM_TAG = '@@studio:map_item@@';

/** One tagged NDJSON line for a settled map item (no trailing newline). */
export function formatMapItemStreamLine(e: MapItemCompleteEvent): string {
  return (
    MAP_ITEM_STREAM_TAG +
    ' ' +
    JSON.stringify({
      map: e.map_name,
      index: e.index,
      total: e.total_items,
      label: e.label,
      status: e.status,
      cached: e.cached ?? false,
      output: e.output,
    })
  );
}

export function mergeEvents(
  progressEvents: EngineEvents,
  logger: ReturnType<typeof createRunLogger>,
  pipeline: string,
  input: string | Record<string, unknown>
): EngineEvents {
  let totalStages = 0;
  // Child runs spawned by `call`/`map` stages emit through this same sink, so
  // every event carries its `depth`: readers of the log (studio status, replay)
  // keep the top-level run apart from the nested ones interleaved in the file.
  const log = (ctx: EventContext | undefined, payload: Record<string, unknown>): void =>
    logger.log(ctx?.depth ? { ...payload, depth: ctx.depth } : payload);
  return {
    onPipelineStart: (e, ctx) => {
      // Only the top-level run opens the file. Restarting the stream on a
      // nested pipeline_start redirected the parent's remaining events into a
      // child file and left the parent log a stub (STU-680).
      if (!ctx?.depth) logger.start(e.run_id, pipeline);
      progressEvents.onPipelineStart?.(e, ctx);
      log(ctx, {
        event: 'pipeline_start',
        run_id: e.run_id,
        pipeline,
        input,
      });
    },
    onPipelineComplete: (e, ctx) => {
      progressEvents.onPipelineComplete?.(e, ctx);
      log(ctx, {
        event: 'pipeline_complete',
        run_id: e.run_id,
        pipeline_name: e.pipeline_name,
        status: e.status,
        duration_ms: e.duration_ms,
        total_tokens: e.total_tokens,
        total_tool_calls: e.total_tool_calls,
        total_stages: totalStages,
        ...(e.token_usage ? { tokens: e.token_usage } : {}),
      });
    },
    onStageStart: (e, ctx) => {
      totalStages = e.total_stages;
      progressEvents.onStageStart?.(e, ctx);
      log(ctx, {
        event: 'stage_start',
        stage: e.stage_name,
        stage_index: e.stage_index,
        total_stages: e.total_stages,
        max_attempts: e.max_attempts,
      });
    },
    onStageContext: (e, ctx) => {
      log(ctx, {
        event: 'stage_context',
        stage: e.stage,
        run_id: e.run_id,
        context_keys: e.context_keys,
        ...(e.context_content !== undefined ? { context_content: e.context_content } : {}),
        ...(e.system_prompt !== undefined ? { system_prompt: e.system_prompt } : {}),
      });
    },
    onStageComplete: (e, ctx) => {
      progressEvents.onStageComplete?.(e, ctx);
      log(ctx, {
        event: 'stage_complete',
        stage: e.stage_name,
        status: e.status,
        attempts: e.attempts,
        duration_ms: e.duration_ms,
        // Full accounting, not just the three headline numbers: cache reads and
        // writes are billed at their own rates, and `by_model` is what makes a
        // per-model cost breakdown a jq one-liner over this file (STU-750).
        tokens: e.token_usage,
        ...(e.llm_turns !== undefined ? { llm_turns: e.llm_turns } : {}),
        ...(e.llm_ms !== undefined ? { llm_ms: e.llm_ms } : {}),
        ...(e.tool_ms !== undefined ? { tool_ms: e.tool_ms } : {}),
        tool_calls: e.tool_calls,
        output: e.output,
        ...(e.rejection_reason ? { rejection_reason: e.rejection_reason } : {}),
        ...(e.rejection_details?.length ? { rejection_details: e.rejection_details } : {}),
        ...(e.skipped_reason ? { skipped_reason: e.skipped_reason } : {}),
      });
    },
    onTaskRetry: (e, ctx) => {
      progressEvents.onTaskRetry?.(e, ctx);
      log(ctx, {
        event: 'stage_retry',
        stage: e.stage,
        attempt: e.attempt,
        max_attempts: e.max_attempts,
        failures: e.failures,
        ...(e.agent_output_raw ? { agent_output_raw: e.agent_output_raw } : {}),
        ...(e.tool_calls_count !== undefined ? { tool_calls_count: e.tool_calls_count } : {}),
        // Per-attempt cost — a stage's total minus its attempts is invisible otherwise.
        ...(e.token_usage ? { tokens: e.token_usage } : {}),
      });
    },
    onGroupStart: (e, ctx) => {
      progressEvents.onGroupStart?.(e, ctx);
      log(ctx, {
        event: 'group_start',
        group: e.group_name,
        max_iterations: e.max_iterations,
      });
    },
    onGroupIteration: (e, ctx) => {
      progressEvents.onGroupIteration?.(e, ctx);
      log(ctx, {
        event: 'group_iteration',
        group: e.group_name,
        iteration: e.iteration,
        max_iterations: e.max_iterations,
      });
    },
    onGroupFeedback: (e, ctx) => {
      progressEvents.onGroupFeedback?.(e, ctx);
      log(ctx, {
        event: 'group_feedback',
        group: e.group_name,
        iteration: e.iteration,
        rejection_reason: e.rejection_reason,
        rejection_details: e.rejection_details,
      });
    },
    onGroupComplete: (e, ctx) => {
      progressEvents.onGroupComplete?.(e, ctx);
      log(ctx, {
        event: 'group_complete',
        group: e.group_name,
        iterations: e.iterations,
        status: e.status,
      });
    },
    onMapStart: (e, ctx) => {
      progressEvents.onMapStart?.(e, ctx);
      log(ctx, {
        event: 'map_start',
        map: e.map_name,
        pipeline: e.pipeline,
        total_items: e.total_items,
        concurrency: e.concurrency,
      });
    },
    onMapItemStart: (e, ctx) => {
      progressEvents.onMapItemStart?.(e, ctx);
      log(ctx, {
        event: 'map_item_start',
        map: e.map_name,
        index: e.index,
        total_items: e.total_items,
        label: e.label,
      });
    },
    onMapItemComplete: (e, ctx) => {
      progressEvents.onMapItemComplete?.(e, ctx);
      log(ctx, {
        event: 'map_item_complete',
        map: e.map_name,
        index: e.index,
        total_items: e.total_items,
        status: e.status,
        ...(e.label !== undefined ? { label: e.label } : {}),
        ...(e.run_id ? { run_id: e.run_id } : {}),
        ...(e.error ? { error: e.error } : {}),
        ...(e.token_usage ? { tokens: e.token_usage } : {}),
      });
    },
    onMapComplete: (e, ctx) => {
      progressEvents.onMapComplete?.(e, ctx);
      log(ctx, {
        event: 'map_complete',
        map: e.map_name,
        total: e.total,
        succeeded: e.succeeded,
        failed: e.failed,
        status: e.status,
      });
    },
    onBatchDispatch: (e, ctx) => {
      progressEvents.onBatchDispatch?.(e, ctx);
      log(ctx, {
        event: 'batch_dispatch',
        map: e.map_name,
        provider: e.provider,
        size: e.size,
        round: e.round,
      });
    },
    onBatchComplete: (e, ctx) => {
      progressEvents.onBatchComplete?.(e, ctx);
      log(ctx, {
        event: 'batch_complete',
        map: e.map_name,
        provider: e.provider,
        size: e.size,
        round: e.round,
        succeeded: e.succeeded,
        failed: e.failed,
        duration_ms: e.duration_ms,
      });
    },
    onPipelineCancelled: (e, ctx) => {
      log(ctx, {
        event: 'pipeline_cancelled',
        run_id: e.run_id,
        cancelled_at_stage: e.cancelled_at_stage,
        duration_ms: e.duration_ms,
      });
    },
    onHookAsk: (e, ctx) => {
      progressEvents.onHookAsk?.(e, ctx);
      log(ctx, {
        event: 'hook_ask',
        tool: e.tool,
        question: e.question,
        answer: e.answer,
      });
    },
    onStagePause: (e, ctx) => {
      progressEvents.onStagePause?.(e, ctx);
      log(ctx, {
        event: 'stage_pause',
        stage: e.stage_name,
        original_output: e.original_output,
        resolved_output: e.resolved_output,
        decision: e.decision,
      });
    },
    onToolCallStart: (e, ctx) => {
      progressEvents.onToolCallStart?.(e, ctx);
      log(ctx, {
        event: 'tool_call_start',
        tool: e.tool,
        params: e.params,
      });
    },
    onToolCallComplete: (e, ctx) => {
      progressEvents.onToolCallComplete?.(e, ctx);
      log(ctx, {
        event: 'tool_call_complete',
        tool: e.tool,
        result: e.result,
        ...(e.error ? { error: e.error } : {}),
        duration_ms: e.duration_ms,
      });
    },
    onAgentThinking: (e, ctx) => progressEvents.onAgentThinking?.(e, ctx),
    onAgentProgress: (e, ctx) => progressEvents.onAgentProgress?.(e, ctx),
  };
}

/** Each declaration source is checked as soon as it is known — the project's
 *  before the input wizard, a tool plugin's once the plugins are loaded. */
function failOnMissingBinaries(requirements: BinaryRequirement[]): void {
  const error = formatBinaryPreflightError(checkBinaries(requirements));
  if (error) {
    console.error(error);
    process.exit(1);
  }
}

/**
 * One line per contract-less stage, on stderr so `--json` stdout stays a clean
 * payload. Warning only: the exit code and every stage status are untouched.
 */
function warnOnMissingContracts(pipeline: PipelineDefinition, config: StudioConfig): void {
  if (!missingContractWarningsEnabled(config)) return;
  const warnings = missingContractWarnings(pipeline);
  if (warnings.length === 0) return;
  for (const line of warnings) {
    console.warn(chalk.yellow(`⚠ ${line}`));
  }
  console.warn(chalk.gray(`  ${SUPPRESS_HINT}`));
}

export async function runCommand(pipelineName: string, options: RunOptions): Promise<void> {
  let redact = (text: string): string => text;
  try {
    const outputTargets = buildStageOutputTargets(options.outputFile, options.stageOutput);
    const config = await loadConfig(options.config);

    const versionError = checkStudioVersion(config.studio_version, 'This project');
    if (versionError) {
      console.error(`Error: ${versionError}`);
      process.exit(1);
    }

    if (config.resolvedStudioDir) {
      const error = formatConfigCheckError(await checkConfig(config.resolvedStudioDir));
      if (error) {
        console.error(error);
        process.exit(1);
      }
    }

    failOnMissingBinaries(
      (config.requires_binaries ?? []).map((entry) => ({ entry, declaredBy: 'this project' }))
    );

    // Resolve configs dir and parse project/pipeline
    const configsDir = config.paths?.configs
      ? resolve(config.paths.configs)
      : config.resolvedStudioDir
        ? resolve(config.resolvedStudioDir)
        : resolve('./configs');
    const pipelinesDir = join(configsDir, 'pipelines');

    // Load pipeline early (needed for input_schema and repo URL)
    const pipelineDef = await loadPipelineByName(pipelineName, pipelinesDir);

    // A stage with no `contract:` runs unvalidated. Legitimate, but say so —
    // once here at startup, never per attempt, and never fatal (STU-703).
    warnOnMissingContracts(pipelineDef, config);

    // Resolve input: --input-file > --input > wizard > error
    let input: string | Record<string, unknown>;
    let inputFileRepoUrl: string | undefined;
    let anonymizeFields: string[] | undefined;

    if (options.inputFile) {
      const inputPath = resolve(options.inputFile);
      let raw: string;
      try {
        raw = await readFile(inputPath, 'utf-8');
      } catch {
        console.error(`Error: Input file not found: ${inputPath}`);
        process.exit(1);
      }
      const parsed = yaml.load(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const parsedObj = parsed as Record<string, unknown>;
        inputFileRepoUrl = typeof parsedObj['repo_url'] === 'string' ? parsedObj['repo_url'] : undefined;
        delete parsedObj['repo_url'];
        // Control key, not a task field: the app declares WHICH fields to
        // anonymize. Names stay opaque here and downstream.
        const scope = parsedObj['anonymize_fields'];
        if (scope !== undefined) {
          if (!Array.isArray(scope) || scope.some(f => typeof f !== 'string')) {
            console.error('Error: anonymize_fields must be a list of field names');
            process.exit(1);
          }
          anonymizeFields = scope as string[];
          delete parsedObj['anonymize_fields'];
        }
        input = parsedObj;
      } else {
        console.error('Error: Input file must contain a YAML object (key-value pairs)');
        process.exit(1);
      }
    } else if (options.input) {
      input = options.input;
    } else if (pipelineDef.input_schema?.type === 'structured') {
      try {
        const schema = validateInputSchema(pipelineDef.input_schema);
        input = await collectStructuredInput(schema);
      } catch (err) {
        console.error(`Error: Invalid input_schema in pipeline: ${(err as Error).message}`);
        process.exit(1);
      }
    } else {
      console.error('Error: --input or --input-file is required');
      process.exit(1);
    }

    if (!options.json) {
      console.log(chalk.green('\n✓ Input collected\n'));
    }

    // Resolve repo path: --repo > --repo-url > pipeline.repo.url > CWD
    const effectiveRepoUrl = options.repo
      ? undefined
      : (options.repoUrl || inputFileRepoUrl || pipelineDef.repo?.url);
    const effectiveBranch = pipelineDef.repo?.branch;

    if (effectiveRepoUrl && !options.json) {
      console.log(`Cloning ${effectiveRepoUrl}...`);
    }

    let repoPath: string;
    try {
      repoPath = await resolveRepoPath({
        repoPathOverride: options.repo,
        repoUrl: effectiveRepoUrl,
        rawProjectsDir: config.paths?.projects_dir || process.env.STUDIO_PROJECTS_DIR,
        pipelineName,
        branch: effectiveBranch,
      });
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }

    if (effectiveRepoUrl && !options.json) {
      console.log(`Cloned to: ${repoPath}\n`);
    }

    const providerRegistry = createDefaultRegistry(
      options.provider === 'mock' ? {} : {
        openai: config.providers?.openai ? { apiKey: config.providers.openai.apiKey } : undefined,
        anthropic: config.providers?.anthropic ? { apiKey: config.providers.anthropic.apiKey } : undefined,
        openaiResponses: config.providers?.openai ? { apiKey: config.providers.openai.apiKey } : undefined,
        ollama: config.providers?.ollama,
        claudeCode: config.providers?.['claude-code'] !== undefined
          ? { model: options.model || config.defaults?.model }
          : undefined,
      }
    );

    // Handle --provider override
    if (options.provider === 'mock') {
      const mockYamlPath = join(configsDir, 'mock.yaml');
      let mockRaw: string;
      try {
        mockRaw = await readFile(mockYamlPath, 'utf-8');
      } catch {
        console.error(`Error: --provider mock requires ${mockYamlPath}`);
        process.exit(1);
      }

      const mockConfig = yaml.load(mockRaw) as {
        stages?: Record<string, {
          output: Record<string, unknown>;
          tool_calls: Array<{ name: string; arguments: Record<string, unknown> }>;
        }>;
      };
      if (!mockConfig || typeof mockConfig.stages !== 'object' || mockConfig.stages === null) {
        console.error(`Error: ${mockYamlPath} is missing the required 'stages' key (expected { stages: { <stage-name>: { output, tool_calls } } })`);
        process.exit(1);
      }
      const stagesMap = new Map(Object.entries(mockConfig.stages));
      const { MockProvider } = await import('@studio-foundation/runner');
      const mockProvider = new MockProvider(stagesMap);
      providerRegistry.register(mockProvider);
    } else if (options.provider && !providerRegistry.has(options.provider)) {
      console.error(`Error: Unknown provider "${options.provider}". Available: ${providerRegistry.list().join(', ')}`);
      process.exit(1);
    }

    const toolsDir = resolve(configsDir, 'tools');
    const loadedPlugins = await loadProjectTools(toolsDir, repoPath);

    failOnMissingBinaries(
      loadedPlugins.flatMap((plugin) =>
        (plugin.requiresBinaries ?? []).map((entry) => ({
          entry,
          declaredBy: `tool plugin '${plugin.name}'`,
        }))
      )
    );

    const toolRegistry = new ToolRegistry();
    for (const plugin of loadedPlugins) {
      toolRegistry.registerPlugin(plugin.name, plugin.tools, plugin.promptSnippet);
    }

    // Load plugins from .studio/plugins/ and start MCP servers
    const pluginsDir = resolve(configsDir, 'plugins');
    const pluginManifests = await loadPlugins(pluginsDir);
    const mcpClients: MCPClient[] = [];
    for (const manifest of pluginManifests) {
      for (const [serverName, serverDef] of Object.entries(manifest.mcpServers)) {
        const client = new MCPClient(manifest.name, serverName, serverDef);
        try {
          await client.start();
          const mcpTools = await client.getTools();
          toolRegistry.registerPlugin(`${manifest.name}-${serverName}`, mcpTools);
          mcpClients.push(client);
        } catch (err) {
          console.warn(chalk.yellow(`⚠ Plugin '${manifest.name}': failed to start MCP server '${serverName}': ${(err as Error).message}`));
        }
      }
    }

    // Build skill map for engine skill injection
    const pluginSkills: Record<string, string[]> = {};
    for (const manifest of pluginManifests) {
      if (manifest.skills.length > 0) {
        pluginSkills[manifest.name] = manifest.skills.map(
          (s) => `## Skill: ${s.name}\n\n${s.content}`
        );
      }
    }

    const progress = new ProgressDisplay(!!options.json, {
      live: !!options.live,
      verbose: !!options.verbose,
    });
    const runLogger = createRunLogger(process.cwd());
    const fileCollector = new FileChangeCollector();
    const baseEvents = mergeEvents(
      progress.getEvents(),
      runLogger,
      pipelineName,
      input
    );
    const events: EngineEvents = {
      ...baseEvents,
      onToolCallComplete: (e, ctx) => {
        fileCollector.onToolCallComplete(e);
        baseEvents.onToolCallComplete?.(e, ctx);
      },
    };

    if (options.streamItems) {
      const inner = events.onMapItemComplete;
      events.onMapItemComplete = (e, ctx) => {
        inner?.(e, ctx);
        // Stream every map item regardless of nesting: a fan-out run as a
        // native `call` stage (e.g. wiki-full → discover-relationships) settles
        // its items at depth ≥1, and each item bubbles to this handler exactly
        // once, so there is nothing to de-duplicate against.
        process.stderr.write(formatMapItemStreamLine(e) + '\n');
      };
    }

    // A `map` stage with concurrency > 1 can have several items hit an `ask`
    // hook at once. Each would otherwise open its own @inquirer/prompts
    // confirm() concurrently, and two prompts racing over the same stdin/stdout
    // garble each other's rendering and reads. Chaining onto `askQueue` runs
    // them one at a time; queuing after a rejection still lets the next asker
    // go instead of wedging the queue on the first hook's failure.
    let askQueue: Promise<void> = Promise.resolve();
    const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
      const turn = askQueue.then(() => progress.withSpinnersPaused(fn));
      askQueue = turn.then(() => undefined, () => undefined);
      return turn;
    };
    // Created this late so a run that dies on a missing pipeline or input leaves no
    // `.studio/runs/` behind in a directory that is not a project.
    // Create run store — fail-silent so a broken SQLite never blocks a run
    let runStore: AnyRunStore | null = null;
    try {
      runStore = await createRunStore(config);
    } catch (err) {
      console.warn(chalk.yellow(`⚠ Run store unavailable: ${err instanceof Error ? err.message : String(err)}. Continuing with JSONL logging only.`));
    }

    const engineConfig = {
      configsDir,
      repoPath,
      providerRegistry,
      toolRegistry,
      pluginSkills,
      db: runStore ?? undefined,
      defaultProvider: config.defaults?.provider,
      defaultModel: config.defaults?.model,
      runtimes: config.runtimes,
      ...(options.provider ? { providerOverride: options.provider } : {}),
      ...(options.model ? { modelOverride: options.model } : {}),
      ...(process.stdin.isTTY && process.stdout.isTTY && !options.json && config.interactive !== false
        ? {
            askHuman: async (question: string) =>
              serialized(async () => {
                const { confirm } = await import('@inquirer/prompts');
                return confirm({ message: question, default: false });
              }),
            reviewStageOutput: async (stageName: string, output: unknown, contract: OutputContract | null) =>
              serialized(async () => {
                const { confirm, input } = await import('@inquirer/prompts');
                const { editAsync } = await import('@inquirer/external-editor');
                const text = JSON.stringify(output, null, 2);
                console.log(`\nStage "${stageName}" output:\n${text}\n`);
                const approved = await confirm({ message: 'Approve as-is?', default: true });
                if (approved) return { decision: 'approved' as const, output };
                // Not @inquirer/prompts' editor(): it keeps listening for Enter
                // while the editor is open, so a second Enter starts a second
                // editor whose late rl.resume() throws ERR_USE_AFTER_CLOSE on
                // node 24 and kills the process (STU-2064). Here no prompt is
                // open while the editor runs.
                let edited = text;
                for (;;) {
                  await input({ message: 'Edit the stage output, then save and close. Press <enter> to launch your preferred editor.' });
                  edited = await editAsync(edited, { postfix: '.txt' });
                  // Reuses the same schema check the stage's own output already
                  // passed — an edit that drops a required field or changes a
                  // type must not reach the next stage's context unvalidated
                  // (STU-1673). The editor re-opens on the rejected text until it passes.
                  if (!contract) break;
                  let candidate: unknown = edited;
                  try {
                    candidate = JSON.parse(edited);
                  } catch {
                    // Not JSON — validateSchema rejects it below if the contract expects an object.
                  }
                  const { valid, errors } = validateSchema(candidate, contract);
                  if (valid) break;
                  console.log(chalk.red(`Edited output doesn't satisfy stage "${stageName}"'s contract:\n${errors.map((e) => `  - ${e}`).join('\n')}`));
                }
                let parsed: unknown = edited;
                try {
                  parsed = JSON.parse(edited);
                } catch {
                  // Not JSON — keep the raw edited text; output is opaque to the engine either way.
                }
                return { decision: 'edited' as const, output: parsed };
              }),
          }
        : {}),
    };

    const spawner = new DirectEngineSpawner(engineConfig, events);

    const engine = new PipelineEngine(
      {
        ...engineConfig,
        spawner,
        maxDepth: 3,
      },
      events
    );

    const controller = new AbortController();
    let forceExitOnNextInterrupt = false;

    const onInterrupt = () => {
      if (forceExitOnNextInterrupt) {
        // Second Ctrl-C: force exit
        process.exit(130);
      }
      forceExitOnNextInterrupt = true;
      controller.abort();
      progress.interrupt();
      process.stderr.write('\n' + chalk.yellow('⚠ Cancelling run...') + '\n');
    };
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onInterrupt);

    let result;
    try {
      result = await engine.run({
        pipeline: pipelineName,
        input,
        anonymize: options.anonymize,
        anonymizeFields,
        onRedactor: options.includeCleartext ? undefined : (fn) => {
          redact = fn;
          runLogger.setRedactor(fn);
        },
        signal: controller.signal,
      });
    } finally {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onInterrupt);
      await runLogger.close();
      if (runStore && result) {
        await runStore.saveLogPath(result.id, runLogger.getLogPath());
      }
      await runStore?.close?.();
      // Stop all MCP servers (even if pipeline failed)
      await Promise.allSettled(mcpClients.map((c) => c.close()));
    }

    for (const stage of await writeStageOutputs(result.stages, outputTargets, redact)) {
      console.error(chalk.yellow(`⚠ No output to write for stage '${stage}'`));
    }

    if (options.json) {
      console.log(redact(JSON.stringify(result, null, 2)));
    } else {
      if (result.status === 'cancelled') {
        const lastStage = result.stages[result.stages.length - 1];
        const stageName = lastStage?.stage_name ?? 'unknown';
        const stageIdx = result.stages.length;
        console.error(chalk.red(`✗ Run cancelled at stage [${stageIdx}] ${stageName}`));
      } else {
        formatResult(result);
        const changes = fileCollector.computeSummary(repoPath);
        if (changes) {
          console.log(formatFileChanges(changes));
        }
      }
      console.log('');
      console.log(chalk.gray(`Run ID: ${progress.runId}`));
      console.log(chalk.gray(`View details: studio status ${progress.runId}`));
    }

    await applyRunRetention(config);
    const exitCode = result.status === 'cancelled' ? 130 : result.status === 'success' ? 0 : 1;
    await exitAfterFlush(exitCode);
  } catch (error) {
    console.error('Error:', redact(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}

/**
 * Exit once stdout and stderr have drained to the OS.
 *
 * Writing to a pipe is asynchronous: Node buffers the write and flushes on a
 * later tick, so `process.exit()` immediately after `console.log` terminates
 * before the flush and cuts stdout at the pipe buffer (~8 KiB). A large
 * `--json` payload then never reaches the caller — the exact-8192-byte
 * truncation of STU-594/STU-533. A zero-length trailing write's callback fires
 * after every queued chunk has been handed to the OS (writes drain FIFO), so it
 * is a reliable "flushed" signal; a TTY drains synchronously and calls back at
 * once.
 */
function exitAfterFlush(code: number): Promise<never> {
  const drain = (stream: NodeJS.WriteStream): Promise<void> =>
    new Promise((res) => stream.write('', () => res()));
  return Promise.all([drain(process.stdout), drain(process.stderr)]).then(() =>
    process.exit(code)
  );
}
