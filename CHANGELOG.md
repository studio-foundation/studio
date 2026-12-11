# Changelog

All notable changes to Studio. The root and all 6 packages share one version
([unified versioning](CLAUDE.md#versioning--releases)) — an entry here covers every package.

Since 1.0.0, a breaking change earns a MAJOR bump (before it, a MINOR). Breaking entries are marked.

Full notes for each version live on its [GitHub release](https://github.com/studio-foundation/studio/releases).

## [1.1.0] — 2026-12-11

### CLI

- `studio run` and `studio replay --restart` take `--model <name>`, which replaces the model of every stage, over the agent YAML and `config.yaml`. (#394, STU-2257)
- `--provider` naming a provider other than `defaults.provider` now stops the run before its first stage when an agent has no `model:` of its own and no `--model` is given, instead of sending that provider another provider's model name. `--provider mock` is exempt. (#394, STU-2257)

### Runner

- A stage that includes `input` sends it to the model once, under `## Task`, instead of a second time under `## Additional Context`. This shortens the prompt of any agent stage using the default `context.include`. (#393, STU-2245)

### Engine

- Runs started together in one project wait for each other's lock on `runs.db`, for up to 5 seconds, instead of failing with `database is locked`. (#392, STU-2239)

## [1.0.1] — 2026-12-09

The first 1.x release. 1.0.0 was never published: its tag name was already reserved by an earlier release, so the stable line starts here.

### Stability

- The `.studio/` YAML schema (pipelines, contracts, agents, tools, inputs, `config.yaml`), the CLI commands and flags, and the tool-name formats (dash at runtime, dot in contract YAML) are stable. A breaking change to any of them now requires a major version and ships with a migration path. Existing 0.31.0 configs run unchanged.

### Contracts

- `tool_calls.forbidden_tools` on a contract: the first call to a listed tool is not executed, and the stage fails at once without retrying. A provider 401 or 403 stops a stage the same way, since a retry cannot change a refused credential. Both are reported as `failed` with the reason on the stage's error line; no new stage status. (#386, STU-1713)

### Runner

- A call to a tool outside the agent's `tools:` list ends the stage after one attempt instead of retrying, on both the turn-loop and agent-loop provider paths. (#388, STU-2205)

### CLI

- A failed stage's summary prints its attempt count (`✗ FAILED (1 attempt)`, `✗ FAILED (3 attempts)`) instead of claiming every attempt was exhausted. (#387, STU-2206)

## [0.31.0] — 2026-11-19

### Engine

- `${VAR:-default}` resolves in a stage's `timeout_ms` and in a `map:` stage's `concurrency`, and nowhere else in a pipeline, so one deployment can run a fan-out one item at a time against a local model while another keeps its parallelism. The value is resolved at load and must be a positive integer. (#382, STU-2149)

### CLI

- A second Enter while the stage-approval editor is open no longer crashes the run on node 24. (#383, STU-2064)
- `studio upgrade` and the `studio_version` guard point an npm-owned install at the `install.sh` / `install.ps1` one-liner and the `npm uninstall -g` that follows, since npm stopped at 0.29.0. (#379, STU-2139)

### Distribution

- `install.sh` installs `studio-linux-x64-baseline` on an x64 CPU without AVX2, and fails with a message on a musl host without it. (#380, STU-2138)
- The npm publish workflow, the per-platform npm packages and the `cli/bin` launcher are removed; the `cli` package `bin` is `dist/index.js`, for `npm link` from a checkout. (#381, STU-2140)
- The docs describe GitHub Release binaries as the only distribution channel. (#378)

## [0.30.0] — 2026-11-08

### Providers

- **Breaking:** the `claude-code` provider passes `--tools ""` to every agent, so an agent that declares tools reaches only those, through the MCP server, and no longer also gets the CLI's built-ins (Bash, Read, Write, Edit, WebFetch, WebSearch) under `--dangerously-skip-permissions`. A config that relied on a built-in it never declared must declare a tool for it. (#367, STU-2040)
- The `claude-code` provider sends the system messages as an appended system prompt file (`--append-system-prompt-file`) instead of folding them into the user message, so the stable prefix of a prompt can be read back from the CLI's cache by the next session. (#374, STU-2129)

### Engine

- **Breaking:** a `map:` stage with `batch: true` and no `concurrency` defaults to `min(items, max_size)` only when a provider its sub-pipeline's agents resolve to has a batch endpoint. On one without (claude-code, ollama, mock) it now runs one item at a time instead of launching every item at once. (#372, STU-2100)
- A batch-capable provider paired with an explicit `concurrency` below the item count prints one warning naming the map, the cap and the item count: that cap is also the largest batch. (#372)
- A `call:` stage that fails under `on_failure: continue` passes its child's last stage output on to the next stage, and stays `failed`. (#371, STU-1761)
- A child run that ends `rejected` reports the rejecting stage's reason in its error, instead of `no error recorded`. The stage run records it as `rejection_reason`. (#370, STU-1759)

### CLI

- Each stage reports `llm_turns`, `llm_ms` and `tool_ms` (model calls, time in them, time in tool execution, summed over attempts) on `stage_complete` in the run JSONL, in `studio status` and in its `--json`. A provider that owns its loop reports only what it can see; the rest is absent, never zero. (#373, STU-2101)
- A map stage's `--live` progress prints one `K/N done` line per settled item when stdout is not a TTY, instead of one frame that never updates. (#369, STU-2010)

## [0.29.0] — 2026-09-27

### Providers

- `providers.ollama.reasoningEffort` (`none | low | medium | high`) is sent as `reasoning_effort` on every Ollama request. Reasoning models think before every answer unless the request says otherwise, and a Modelfile cannot turn it off; on long prompts the hidden reasoning can outrun a caller's timeout. `none` switches thinking off where a model supports it, and gpt-oss needs `low`. Unset or empty sends nothing. (#364)

## [0.28.0] — 2026-09-24

### Engine

- A stage's relative `script:` path now resolves against the directory holding `.studio/`, not the `--repo` workspace, so a project's script stages run against another repository. The script still runs with the workspace as its cwd. **Breaking:** a project run with `--repo` set to a directory that carried its own copy of the script now uses the project's copy. (STU-1698)
- `STUDIO_PROJECT_DIR`, the directory holding `.studio/`, is in the environment of `on_pipeline_start` commands, lifecycle hooks and script stages, so a command can reach the project's own files from the workspace. (STU-1698)

### CLI

- `studio run` creates its run store after the pipeline loads, so a run that fails on a missing pipeline or input no longer leaves `.studio/runs/` behind in a directory that is not a project. (STU-1699)

## [0.27.0] — 2026-09-23

### Engine

- **Breaking:** agent `compact.threshold_tokens` now requires `compact.summarizer` — a stage that set one without the other used to silently disable compaction, with the stage's context growing unbounded until the provider's own limit rejected the call. It now throws at load time, naming the offending agent and stage. (STU-1672)

### Fixes

- `compactMessages`' summarizer call now includes the system prompt and original task alongside the turns being dropped, so the model has an objective to judge the summary against, and honors the run's abort signal. (STU-1670, STU-1671)
- A human's edit to a paused stage's output is now re-validated against the stage's own contract before the pipeline resumes, instead of being accepted as-is once it parsed as JSON. (STU-1673)

## [0.26.0] — 2026-09-22

### Engine

- Agent `compact: { threshold_tokens, summarizer }` compacts a stage's context once it nears the model's token limit, replacing older turns with one summary turn from a dedicated summarizer agent. (STU-1605)
- Stage-level `approval:` pauses a pipeline after that stage succeeds so a human can approve its output as-is or edit it before the next stage runs, with the (possibly edited) text substituted into pipeline context — the editable-text counterpart to `pre_tool_use`'s `ask`. Non-interactive resolution is `approval.on_unavailable: fail` (default) or `auto-approve`, so a run never hangs. Emits `onStagePause`, logged as a `stage_pause` line in the run JSONL. (STU-1653)

### CLI

- `.studio/config.yaml` gains `interactive: false`, forcing `on_failure: ask` and `approval:` down their non-interactive path project-wide regardless of whether a real TTY is attached — no pipeline YAML can override it. (STU-1675)

### Fixes

- `on_failure: ask` under `--live` no longer has its prompt swallowed by the map renderer's own spinner, and two map items hitting an `ask` hook concurrently no longer race over the same stdin/stdout. (STU-1640)
- `pre_tool_use` hooks honor `on_failure: warn` (including the unset, documented-default case): the call now goes through with a logged warning instead of being blocked, matching `post_tool_use` and `on_stage_complete`.

### Docs

- Corrected the builtin tools table in CLAUDE.md.

## [0.25.0] — 2026-09-21

### Hooks

- `pre_tool_use` hooks accept `on_failure: ask`: a failing hook's message is put to the human as a yes/no question instead of blocking. Yes lets the call through, no blocks it with `denied by the human`. A non-interactive run (`--json`, or stdin/stdout not a TTY) treats `ask` as `reject` without hanging. Each answer is a `hook_ask` line in the run log and an `onHookAsk` engine event. (STU-1604)
- Tool hooks receive each tool argument as a `STUDIO_TOOL_ARG_<name>` environment variable, the channel that never parses an agent-controlled value as shell. `{{tool.arg}}` still works but is documented as safe for trusted values only. (STU-1620)

## [0.24.1] — 2026-09-20

### Fixes

- The Ollama provider no longer sends `response_format: json_object` when tools are offered, which made the model answer in JSON instead of calling them. (STU-1554)
- `studio logs` shows the failure reasons of each `stage_retry` event. (STU-1552)
- `pnpm seed:refresh` reads everything before touching the seed, so a failed fetch no longer leaves it half-written. (STU-1563)

### Distribution

- The bundled seed is refreshed from studio-community `main`. (STU-1561)

### Docs

- `seed:refresh` documents its token requirement and the weekly drift workflow. (STU-1566)
- The `bump-version` skill covers six packages and a lagging registry. (STU-1562)

## [0.24.0] — 2026-09-20

### Removed

- **Breaking: the `@studio-foundation/api` package is gone**, with `studio api start|stop|status`, `studio users` (it only managed API keys for the server) and `studio install` (it only knew the api extension). Nobody used the HTTP API and its intended consumer was cancelled. `@studio-foundation/api` is not published again; 0.23.1 stays on npm. Studio is now 6 packages, and INV-12 ("the API never chooses what to run") is retired. (STU-1556)
- **Breaking: `.studio/triggers/*.trigger.yaml` no longer does anything.** The `trigger` content kind is dropped from the registry (a plugin that only ships a trigger now installs nothing and fails with "delivered no installable content"), and `TriggerDef` leaves `contracts`. Inbound webhooks are the project's job: receive the request, call `studio run`. The `software` template in studio-community ships a minimal receiver. (STU-1557, STU-1558)

### Runner

- `resolveRepoPath` and `cloneRepo` now live in `runner` and are exported from its entry, so `studio run` no longer loads an HTTP package to resolve a workspace. (STU-1555)

### Engine

- The condition evaluator's `roots` option, which only trigger payloads used, is removed. The condition syntax is unchanged.

### Fixes

- `studio registry install` refetches the registry index once when a package is not found in the cached one.

## [0.23.1] — 2026-09-20

### CLI

- **`studio runs prune` and `runs.retention` also delete the pruned runs' `runs.db` rows.** A run whose log was removed no longer shows in `studio status` or `studio list runs`; `--dry-run` reports the row count. Map-cache entries stay with `studio cache clean`. (STU-1539)

### Tests

- **Coverage for `runs.retention` at the end of `studio run` and for `mock.yaml` generation** (empty contract, unloadable contract, every seeded template). (STU-1538, STU-1540)

## [0.23.0] — 2026-09-19

### Engine

- **Breaking: under `--anonymize`, `map` children are anonymized by default, and `call` children always are.** Children share the parent run's keymap, so one value gets one token across the run. Before, a `map` child reached the LLM un-anonymized unless the stage set `anonymize: { keymap: shared }`. A config that relied on that must now set `anonymize: { keymap: per-run }`. (STU-1533)
- **`map` `resume` accepts `key_on: [input, agent, contract]`.** The per-item cache key can be widened to a hash of the parsed agent, skill, invariant and contract documents, so editing one invalidates the cached items. (STU-1526)

### Runner

- **Under anonymization, the prompt no longer echoes the input in clear.** The `## Additional Context` block rendered the run input next to a tokenized `## Task`; it is now omitted when a middleware is active. (STU-1532)

### CLI

- **`studio run` and `studio runs show` take `--output-file` and `--stage-output`.** (STU-1525)
- **`studio init` writes a `mock.yaml` skeleton.** (STU-1529)
- **`studio runs prune` and `runs.retention.max_age_days`.** Delete run logs and keymaps past an age or count.

### CI

- **A workflow opens a PR when the bundled seed drifts from the marketplace.** (STU-1531)

## [0.22.0] — 2026-09-19

### Engine

- **`map` stages accept `anonymize: { keymap: shared }`.** Under `--anonymize`, the child runs of a fan-out tokenize into the parent run's keymap, so one value gets one token across every item and the parent's single keymap file holds them all. The default (`per-run`) is unchanged: children are not handed the middleware. A child that adopts a middleware does not persist its own keymap, and `anonymizeFields` calls on one middleware are now serialized so concurrent children cannot mint colliding tokens. (STU-1527)
- **Breaking: anonymization keymaps older than 7 days are deleted.** Each keymap write purges `.studio/runs/anonymization/*.keymap.json` files past the TTL. The file is a plaintext token to PII table that nothing ever removed; a run's output can no longer be restored from its keymap after a week. (STU-836)
- **An agent with `anonymize: true` honours the run's field scope.** The stage-level middleware was built with no scope and tokenized every field, so the same pipeline anonymized differently depending on which switch turned anonymization on. (STU-835)

### CLI

- **Under `--anonymize`, run logs, `--json` output and the final error line carry tokens, not PII.** Values the keymap holds are replaced by their tokens in `.studio/runs/*.jsonl`, the `--json` payload and `Error:` output; the keymap is seeded from the input at run start so events emitted before the first stage are covered. New flag `--include-cleartext` keeps the original values. Only keymapped values are masked, and a value that JSON-escapes (quotes, backslashes) will not match inside serialized JSON. (STU-1528)
- **`studio template validate` reads the `project/` layout registry templates use.** (STU-696)

### Docs

- **The first run is reachable from the docs and guarded in CI.**

## [0.21.0] — 2026-09-18

### Runner

- **Breaking: `timeout_ms` is now enforced on agent stages, not only script.** The field was already declared on `StageDefinition` and accepted on any stage, but only the script executor read it — an agent stage's `claude --print` process had no abort path but the whole-pipeline signal (Ctrl-C on the entire run), and one wedged child under a `map` stage held its concurrency slot indefinitely. `runAgent()` now aborts via the same `AbortSignal` every provider already honors for pipeline cancellation. A pipeline that already sets `timeout_ms` on an agent stage now gets real enforcement instead of a silently ignored key — the reason this is a MINOR, not a PATCH. A fired timeout returns a normal `AgentRunResult` with `error` set, the same shape script-executor's own timeout already returns, so RALPH retries it as an ordinary failed attempt (agent stages keep their retries) rather than failing the whole stage on attempt 1. (STU-1485)
- **A `claude-code` provider API error is now a retry-eligible failed attempt, not a stage-ending throw.** STU-1484 made the provider recognize an error envelope in `claude --print` output and fail the run — but it did so by rejecting the promise, and RALPH's retry loop only treats a throw as retry-eligible when it matches its own cancellation signal. Any other throw skips every remaining attempt. `AgentLoopResult` gains an optional `error` field for exactly this: a provider-reported failure the runner returns as a normal failed attempt instead of throwing, distinct from a reject (still how a genuinely unrecoverable failure — a crash, a missing binary — is reported). Investigated as part of this: the specific unbalanced `tool_use`/`tool_result` 400 this issue was filed against is not a Studio-assembled conversation — no code in this kernel ever constructs a `tool_use`/`tool_result` content block; it is reconstructed entirely inside the `claude` CLI's own internal tool-calling loop, outside Studio's visibility. (STU-1488)
- **MockProvider's "requires stage_name" error now names the actual requirement.** An agent stage with no `contract:` field, run under `--provider mock`, died with `Error: MockProvider requires stage_name in LLMRequest` — an internal field name, not anything the operator wrote. Both `MockProvider` error paths now say what's missing: add a `contract:` field, and key `mock.yaml` by that contract's name, not the stage's own name. (STU-1486)

### Contracts / Engine

- **`StageRun.attempts` exposes a stage's RALPH attempt count directly, not only via the `onStageComplete` event.** A `studio run <pipeline> --json` caller wanting the number had to re-derive it by walking `tasks[].agent_runs[]` and taking the max `attempt`. The engine already computed it for the event; it just never wrote it onto the record `--json` serializes. Populated on direct stages (`0` for a condition-skipped stage), and on `map`/`call` stages too, which don't retry themselves (always `1`). (STU-1287)

### CLI

- **A `--live` run no longer leaves a frozen "Thinking..." line above a map stage's header.** A stage that turns out to be a `map` fan-out emits `onMapStart` synchronously, in the same tick as `onStageStart` — so the CLI's live renderer had already written the spinner's first frame before it could know the stage was a map, and on a non-TTY stream (CI logs, `studio run > out.txt`) that line can never be erased. The spinner's first render is now deferred to the next tick, so `onMapStart` can cancel it before it reaches the terminal. (STU-1487)

## [0.20.2] — 2026-09-18

### Engine

- **A stage that exhausts RALPH on a contract rejection now records why.** `ralph()` already returned the last attempt's `failures` on the exhausted path, but nothing consumed it — `stage-executor.ts` only registered `onRetry`, so the rejection reasons were computed and discarded every time. A parent `map` stage then read the child's `agent_run.error`, found none (the agent ran fine; only its output failed validation), and reported `Child run <uuid> failed: no error recorded`. Measured on 0.19.0 across 12 fan-out runs (2202 items): 85 of 92 failures surfaced this way. `onExhausted` now sets the last attempt's error to the joined validation failures, so the existing spawner error-reporting path (unchanged) surfaces the real reason. (STU-1483)

### Runner

- **A provider API error is no longer stored as a successful completion.** When the `claude-code` provider's underlying API call returned an error envelope instead of a real completion, Studio stored the envelope as the agent run's output and marked it `success` — the stage then failed on contract validation (a schema complaint, or nothing at all) for what was really a provider outage. The provider now recognizes both observed error shapes — a bare JSON envelope and one wrapped in a markdown `**API Error: <code>` prefix — and fails the run with the provider's own message. (STU-1484)

### Contracts

- **`ChildStageUsage.attempts` is 0 for a stage that ran no agent, as documented.** It never was: a script stage's `AgentRun` carries a real attempt number from the same RALPH loop an agent stage uses, so a script-only stage always reported `attempts: 1`, over-pricing any consumer that summed attempts to estimate LLM calls. `childStageUsage` (shared by both spawners) now excludes `agent_runs` whose synthetic `agent_name` starts with `script:` from the max-attempt calculation. (STU-1245)

### CLI

- **A malformed `mock.yaml` names the file and the missing key instead of a raw `TypeError`.** A `--provider mock` run against a `mock.yaml` with no top-level `stages:` key died with `Error: Cannot convert undefined or null to object` — no file, no key, no stage. `run.ts` and `replay.ts` (which carry the identical duplicated loading code) now validate `stages` is present before reading it. (STU-1257)
- **A fan-out's header names the sub-pipeline it runs per item.** Since STU-861 a run can show several fan-outs at different depths at once, so the map name alone didn't say which pass was which. `MapStartEvent` gains an optional `pipeline` field, populated from the already-present `MapStage.pipeline`, rendered as `↳ classify-verdicts → classify-one — fan-out over 12 items (concurrency 2)`. The run's JSONL carries the field too, including under `--json`. Additive — an event consumer that doesn't care is unaffected. (STU-1260)
- **The `cli` suite no longer goes red under parallel load from a cold module import.** Two tests opened with a cold `await import(...)` of the CLI's module graph, which alone measured 5039–5083 ms on a machine also running a build — over vitest's default 5000 ms `testTimeout`. Raised to 15000 ms; verified with 10 consecutive full-suite runs against concurrent builds, 0 failures. (STU-1243)
- **The nested run console (STU-861) is now proven on a real run, not only synthetic events.** STU-861 shipped on 16 unit tests driving `ProgressDisplay.getEvents()` with synthetic depth-1/depth-2 sequences — they cover routing, not what a terminal does when several live renderers exist at once. A new fixture (`cli/tests/fixtures/nested-console/`) nests a `map` inside a `call`ed pipeline that itself `map`s, so two inner fan-outs render live at the same time under concurrency; a new integration test runs it in default, `--live` and `--json` modes. No rendering defect found. (STU-1261)

## [0.20.1] — 2026-09-02

### Fixes

- **A run whose work happens below the root pipeline shows it.** Six map handlers in the CLI's progress display returned early at depth ≥ 1, so a fan-out reached through a `call` rendered nothing at all — no header, no live counts, no per-item failure lines, in any mode — and nested stage lines needed `--live`, leaving a `call` stage as one spinner hanging for the whole child run. The single renderer field was the reason: one renderer cannot serve several fan-outs, and nesting plus concurrency means several can be live at once, including two at the same depth in different child runs. Renderers are now keyed by child run and held in a stack, where only the innermost draws to the terminal's bottom line and the others keep writing their permanent lines. Stage lines inside a fan-out stay collapsed to its per-item line at every depth, as they already did at depth 0. (STU-861)
- **A child run spawned over the API reports what it cost.** `HttpApiSpawner` returned `{ run_id, status, output }` while holding the child's whole run — it fetches it to read the last stage's output — so a `call` or `map` stage driven by the remote spawner reported zero tokens and the run total silently omitted everything its children spent. Its failure path discarded both the child's real error and its spend, where a dead child's calls were still billed. It now returns the same `SpawnResult` the in-process spawner does and throws `ChildRunError` carrying that record. The two extraction functions moved to `contracts` so the two spawners cannot drift apart again. (STU-1209)

## [0.20.0] — 2026-09-02

### Contracts

- **`tool_calls.per_tool` bounds one named tool**, which the stage-wide numbers cannot. `minimum`/`maximum` count every successful call together, so they say nothing about any individual tool the moment a stage has several — and each tool added forces the ceiling *up*, buying the agent more room to loop on the tool that matters. One contract went 8 → 12 → 16 across three changes for exactly that reason. `per_tool` writes it the other way round — search as often as you like, but write exactly one draft:

  ```yaml
  tool_calls:
    minimum: 1
    maximum: 20              # still a loop guard for the stage as a whole
    per_tool:
      mail_drafts.create_draft: { minimum: 1, maximum: 1 }
      club_web.search_site: { maximum: 6 }
  ```

  Counts successful calls only and matches either spelling of a tool name, like every other tool rule. A typo inside a `per_tool` entry is rejected at load naming the tool it sits under, so the block cannot silently guard nothing. Stage-wide bounds are unchanged, and a contract with no `per_tool` validates identically. (STU-880)

### RALPH

- **A tool failure that repeats identically stops the retry loop.** When a required tool failed deterministically, RALPH spent the whole budget re-asking the model to do something it cannot do: measured on a fan-out where every draft call returned the same API 400, nine LLM calls per item and ninety in total, all ending in that error, still grinding after ~1000 seconds with nothing produced. Two consecutive attempts whose *tool* failure is identical now end the loop — that is not the model varying, it is the model having no reach over the outcome. The comparison is on the tool error alone, so two attempts whose prose differs but whose tool failure does not are caught; a tool error that *changes* between attempts still retries. ralph stays generic — it takes a fingerprint function and knows nothing about tools, as it already did for the script-stage `isFatal` hook. (STU-864)

## [0.19.0] — 2026-09-02

### Skills

- **A declared skill that cannot be read now fails the run.** ⚠️ **Breaking.** It used to warn and skip, so an agent whose `skills:` entry hit a typo, a rename, or a plugin that did not install ran with that section simply absent from its system prompt — then produced a well-formed answer, validated against its contract, and reported `success`. Skills are the input that carries grounding, so the agent most likely to invent facts was exactly the one whose skill had silently vanished. A missing file, an unreadable one, or a directory where a file was expected now aborts the load naming the skill and the path tried, the way a missing agent or contract already did. Path escape stays a hard error. Any project running with a skill it does not have will now fail at load; those runs were already producing ungrounded output. (STU-918)
- **`.skill.md` frontmatter is parsed, not injected.** The `---`, `name:` and `description:` lines reached the model as the skill's opening content — `name` arriving twice, since `prompt-builder` already writes it as the heading, and `description` being a sentence addressed to whoever picks skills, which under static loading is nobody. The body alone now reaches the prompt, `description` becomes a field on `SkillContent`, and a frontmatter `name` that disagrees with the filename is a load error rather than a silent preference — skills resolve by filename, so a divergence means the author believes something false about which file loads. A file with no frontmatter is unchanged. (STU-916)

### Script stages

- **`runtimes:` in `.studio/config.yaml` declares the interpreter a script stage spawns**, keyed by runtime, at the head of the resolution order. The choice was only expressible as `STUDIO_<RUNTIME>_BIN` — the one place Studio cannot inspect — so an interpreter that did not exist surfaced as a spawn failure on the first script stage instead of at preflight, and `config.example.yaml` could say nothing about a value every contributor needs to set. `${VAR}` interpolation keeps the environment as the source of the path; the config only names the key, and an entry that interpolated to nothing falls through rather than resolving to an empty command. `studio doctor` gains a **Script interpreters** check that calls the executor's own `resolveRuntime`, so it cannot drift from what the run does. No block leaves the existing order untouched. (STU-898)

### Removed

- `@studio-foundation/runner` no longer exports `loadSkills`, `loadSkill` or `validateSkillManifest`. They were a second copy of the skill loader that nothing called, and keeping two loaders that disagree on what a missing file means would be worse than the duplication was. Skill loading is the engine's, through `loadSkillFiles`.

### Fixes

- **The release asset check derives its list from the platform table.** Step 5 of the release procedure carried a hand-maintained count that read `7 binaries` after an eighth shipped. It now diffs the release's assets against `scripts/platforms.mjs`, which is what the build reads, so it cannot go stale on the next platform. (STU-979)
- **The SIGINT test waits on the CLI's own output instead of a fixed startup delay.** Its flat 8 s budget was not enough under full-suite parallel load on a busy machine, so `pnpm test` went red on a file unrelated to whatever was being changed — while CI, less loaded, stayed green. (STU-1233)
- **The `git-source` test fixture is hermetic against a signing config.** With `tag.gpgsign true` in a developer's global git config, `git tag` demanded a message the fixture never passed and the whole file aborted — so `pnpm test` went red locally on changes touching nothing in `cli/`, while CI stayed green. (STU-1202)

### CI

- **The workflow files are linted on every PR**, the `workflow_dispatch`-only publish ones included. Nothing read `npm-publish.yml` or `release-binaries.yml` between releases, so a mistake in either surfaced *during* a release — the run least able to absorb one, since a release tag here is immutable and a version number burned mid-publish cannot be reused. (STU-1234)
- Every pinned GitHub action moved to a major targeting a supported runtime. Five actions still targeted Node 20, which GitHub was forcing onto Node 24 with a deprecation annotation on every run. Two of the five are the publish path, exercised only during a release — where a burned tag cannot be reused. (STU-1220)

## [0.18.0] — 2026-09-01

### Script stages

- **A script stage reads the pipeline input as a structure, not as a YAML dump.** `context.include: [input]` only set `additional_context`, the input rendered as YAML for an LLM prompt. A script receives the whole `AgentContext` as JSON on stdin, so it had to parse that YAML back out of a string to recover fields the engine was holding structurally one call earlier — every other include reached it as real JSON. `AgentContext.input` now carries the value unserialized alongside it, so `ctx["input"]["url"]` works. `buildPrompt` still reads `additional_context`, so agent behaviour and every existing prompt are unchanged. This is what makes a script sub-pipeline a workable body for a `map` stage, whose per-item input is assembled structurally. (STU-1196)

### Token usage

- **A spawned child reports its per-stage breakdown across the spawner boundary.** A child that failed reported nothing back: no usage, no stage list, no attempt count. Its calls were billed all the same, so a caller pricing a fan-out had to assume one call per item — measured 2.46x low on a run whose every item died in its RALPH loop. `SpawnResult` gains `stages` (name, status, attempts and usage per child stage), and the failure path throws a `ChildRunError` carrying the same record instead of a bare `Error`. Map results and the `map_item_complete` event carry that breakdown too, on a failed item as well as a successful one, and a `call` stage whose child failed reports what it burned and which run to open. The flat `token_usage` is unchanged; a cache-served item still reports neither, a resumed item costing nothing this run. (STU-1064)

### Fixes

- **The published platform binary is executable.** `download-artifact` drops the exec bit, so the binary reached `dist-npm/` as 644 and npm packed it that way — every global install failed its first spawn with `EACCES` until someone ran `chmod` by hand. It is now packed 755, and `bin/studio.mjs` names the cause and exits 126 instead of surfacing a raw `EACCES` stack when it meets a binary it cannot execute. (STU-975)

## [0.17.1] — 2026-08-30

### Fixes

- **The `claude-code` provider no longer carries the host's own configuration into agent prompts.** It spawned the `claude` CLI with everything that CLI resolves from the machine it runs on — `~/.claude/CLAUDE.md`, the user's hooks, output styles, skills and plugins, the auto-memory index, and the `CLAUDE.md` of the repo Studio happened to be running in. All of it landed in the system prompt of an agent whose behaviour `.studio/` is supposed to define completely, so a stage could fail its contract on prose it was never asked for, and the same pipeline behaved differently on two machines with nothing in the repo explaining why. The spawn now passes `--setting-sources ''` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`; neither `--bare` (which reads no OAuth session) nor `--safe-mode` (which drops the MCP servers carrying every tool) can do this. One call's cache-write dropped from 26,621 to 7,349 tokens on a repo with a large `CLAUDE.md`. (STU-863, STU-1115)

## [0.17.0] — 2026-08-23

### Script stages

- **Breaking: a script stage resolves its interpreter from what the repo controls.** A python stage got the system `python3` unless a venv named exactly `venv/` or `.venv/` sat at the stage's cwd; any other layout — `.venv-3.12`, a container image, a CI cache dir, a uv or poetry path outside the tree — ran an interpreter without the project package, and every stage died on import with nothing naming the cause. Resolution is now, first match wins: `STUDIO_<RUNTIME>_BIN`, an activated `VIRTUAL_ENV` (python), `venv/` then `.venv/` at cwd, the runtime default. An activated virtualenv beats one sniffed at cwd, so a repo that exported `VIRTUAL_ENV` while a different `.venv/` sat at the stage's cwd changes interpreter. (STU-866)

### Distribution

- **A baseline x64 build for CPUs without AVX2.** The `linux-x64` binary is compiled with `bun-linux-x64`, which assumes AVX2; on an older CPU it died on an illegal instruction with no output at all — indistinguishable from a broken install. `linux-x64-baseline` is the same CLI without that assumption, and `bin/studio.mjs` reads `/proc/cpuinfo` to pick between them. npm installs both, `cpu: ["x64"]` being as specific as a package can be about a processor. A musl host without AVX2 has no baseline package and runs the JavaScript build. (STU-974)

## [0.16.0] — 2026-08-19

### Tools

- **`from_context:` on a `.tool.yaml` command parameter** — the parameter is resolved from the current stage's own resolved context (`from_context: input.book_dir`) instead of being supplied by the model. It is omitted from the tool's JSON schema entirely, so the model never sees or sets it. A "pass this value back verbatim" parameter was really only advisory: nothing stopped the model from substituting a different, plausible-looking value on retry, which let a tool call satisfy `tool_calls.minimum` while querying the wrong target. The value is threaded down through `runAgent` -> `ToolExecutor` -> the shell tool's `execute()`, each map/child pipeline run getting its own isolated context so concurrent fan-out items never share one another's values. (STU-762)

### Anonymization

- **`anonymize_fields:` in an input file** — declares which fields an anonymized run tokenizes, reaching the run-level middleware as its default scope. The field scope existed in the middleware since 0.5.2 but nothing fed it, so `--input-file` had no way to say anything and an anonymized run tokenized every field. It is a control key, stripped from the input like `repo_url`. Names stay opaque end to end — no kernel branching on what a field means. (STU-399)

## [0.15.1] — 2026-08-01

### Fixed

- `studio doctor`'s env-var check scanned `config.yaml`'s raw text for `${VAR}` refs, so a variable name only mentioned in a comment (or an invalid one like `STUDIO_SMART_*`) was reported as an unset reference. It now parses the file first and walks only its string values, which also drops the false positive on a var whose only real reference already declares a `${VAR:-default}` fallback. (STU-756)
- A failed/rejected/cancelled child of a `map`/`call` stage surfaced a bare "Child run \<id\> \<status\>", discarding the real error already recorded on the child's failed stage. `DirectEngineSpawner` now pulls that stage's agent-run error into the thrown message, so it reaches `map_item_complete`, the run JSONL, and `studio status` without a manual lookup of the child run. (STU-765)

## [0.15.0] — 2026-07-31

### Cost

- **`batch:` on a fan-out (`map`) stage** — dispatches its items' LLM calls through the provider's batch endpoint instead of one synchronous request each. Anthropic's Message Batches API bills every token (input, output, cache write, cache read) at 50% of the synchronous rate in exchange for up to 24h to finish, and a fan-out has no interactive deadline — measured on a full wiki run, the four `map` stages are 98% of its API-equivalent cost. The child runs are untouched: contracts, RALPH, hooks, post-validation and the `resume` cache all behave identically. Each item parks its call in a shared batch window whose barrier releases one batch as soon as no live item can still add to it; validation stays per item after collection, so a failed item retries into the *next* batch and rounds shrink. `concurrency` defaults to `min(items, max_size)` under `batch:` rather than 1, since items must be in flight together to share a batch. Tuning: `max_size`, `poll_interval_ms`, `max_wait_ms`, `flush_after_ms`. A provider with no batch endpoint (mock, ollama, claude-code) runs the stage exactly as before, warning once and naming the provider. See CONCEPTS.md.
- `AnthropicProvider` implements the new `BatchProvider` capability (`submitBatch`), and the runner exports `BatchWindow` / `BatchingProviderRegistry` for callers that want to coalesce calls themselves.
- `onBatchDispatch` / `onBatchComplete` engine events, rendered by the CLI's fan-out progress (`⇢ batch #1 — 40 requests submitted`) and written to the run JSONL as `batch_dispatch` / `batch_complete`.
- `SpawnConfig.overrides` — per-spawn execution overrides honoured by the in-process spawner and ignored by remote ones. Today it carries the substituted provider registry a batched map stage hands its children.
- **Prompt caching is no longer unconditional.** The Anthropic provider marked system + the last tool with `cache_control` on every call; a cache write bills above the plain input rate and only earns it back when something reads the prefix again, so a call with no successor cost *more* cached than uncached — measured on a real run as 4.5M cache-write tokens against 1.05M reads, +35% on the bill. `LLMRequest.cache_prompt` moves the decision to the caller, absent meaning no, and the runner decides it once per agent run rather than per turn. The `auto` policy caches iff the stage's contract obliges tool calls (`tool_calls.minimum` / `required_tools` / `required_tool_groups`) and the agent has tools — that contract is the one declaration in `.studio/` that predicts a second turn before the first has happened. Agents override with `prompt_cache: on | off`. TTL stays at the 5m default.

### Observability

- **Per-call token usage is recorded end to end.** One shape (`TokenUsage` in `contracts/src/usage.ts`) carries prompt / completion / total plus cached and cache-creation counts and a `by_model` split; the four counts are disjoint because each bills at its own rate. Every provider normalizes to it — claude-code now reads the CLI's `usage`/`modelUsage` block instead of discarding it (`modelUsage` preferred, so a stage that delegated is priced correctly), and OpenAI's cache counts are split back out of its input total. It accumulates upward with nothing dropped: the runner sums turns, the engine sums RALPH attempts (a stage that retried twice reports both), and a `call`/`map` stage carries the roll-up of the child runs it spawned — the fan-out is usually the most expensive stage and used to report zero. ralph never learns what a token is.
- Where it lands: `StageRun.token_usage`, the `stage_complete` / `stage_retry` / `map_item_complete` / `pipeline_complete` events, and the run JSONL under `tokens`. `studio status` aggregates it — run total with the cache split, a count per stage line, a per-model table. Runs recorded before this carry the older `{prompt, completion, total}` shape and still read. A stage whose provider reported nothing has no usage at all rather than a row of zeros: an unmeasured stage must not read as a free one.

### CLI

- `studio registry info <name>` completes the registry discovery verbs: `search` prints a match list and `browse` a popularity list, neither showing the version, license, `studio_version` range, dependencies or `provides` that decide whether an install is safe on this machine. It reads the merged index rather than adding a fetch path, resolves the way `install` does (an ambiguous unqualified name is refused with the qualified forms, never picked by registration order), and falls back to the bundled seed so a fresh install can inspect the default marketplace offline. A `name@version` that was never published is an error, not a silent fall back to the newest. Beyond the index entry it prints the versions the registry carries, whether the running CLI satisfies the declared `studio_version` (a warning — nothing is being installed), and the installed version from `.studio/registry.lock.json`, naming its marketplace when that differs.
- **A stage with no `contract:` is now visible.** It runs with nothing to validate against — no schema check, no `tool_calls` floor, no rejection detection — and said so nowhere; next to a `.studio/contracts/` directory that silence reads as "validation is on", which is how three official templates shipped contracts no stage referenced. `studio run` prints one line per contract-less stage, once at startup, on stderr so `--json` stdout stays clean; `studio doctor` gains a Contracts check reporting the same across every pipeline, naming each as `pipeline 'x', stage 'y'`. Both are warnings and stay warnings — exit codes and stage statuses are untouched. Opt out project-wide with `warnings.missing_contract: false` in `.studio/config.yaml`; doctor then still shows the count, marked suppressed. `map` and `call` entries are never reported: what validates them is the sub-pipeline they run.

### Fixed

- The kernel no longer renders one template's stage names better than everyone else's. `humanReadableStageName` mapped stage names through a lookup table whose first four entries were the `software-full` template's stages, so `brief-analysis` printed as "Analyzing brief" while any other name fell through to title-casing. The table is gone entirely. `✗ rejected by QA` becomes `✗ rejected` — `rejected` is produced by any contract's `post_validation.rejection_detection`, and naming QA sends a user looking for a stage they never wrote.

### Invariants

- INV-13: the CLI names no domain either. `check:invariants` now runs the domain-vocabulary grep over `cli/src/`, minus the two exceptions the CLI has and the API does not (it renders builtin tool names and shells out to `git diff --numstat`, both reporting what the runner did). The name patterns also match the character-class spelling a regex literal uses (`brief[-_]analysis`) — how the stage-name table went unseen while the same check ran green over `api/src/`.

### Contributing

- `.githooks/prepare-commit-msg` appends the `Signed-off-by` trailer on every commit, wired once per clone with `make hooks` — git has no `commit.signoff` config, so a hook is the mechanism. Deriving it from `user.name`/`user.email` also closes a latent trap: `check-dco.sh` compares the trailer against the commit author verbatim, name included, so an author name differing from the signed-off name failed the check on an otherwise valid commit.

## [0.14.0] — 2026-07-28

### Breaking

- `.integration.yaml` and the `studio integrations` command are gone, along with `api/src/integrations/`. Inbound events are now a `.trigger.yaml` in `.studio/triggers/`: an HMAC-verified webhook that matches the payload with stage-condition syntax over `payload.<path>`, maps it into pipeline input, and launches a run. Everything a trigger says back to the external system is an ordinary tool call, and `on_failure` is a shell command receiving its values through the environment (`STUDIO_RUN_ID`, `STUDIO_META`, …), never interpolated into the command string. The kernel names no product — which events count and which field becomes which input are the trigger file's opinions, so a new one is a marketplace package rather than a Studio release. See [ADR 0004](docs/adr/0004-triggers-over-integrations.md).
- `resolveRepoPath`, `cloneRepo` and `RepoResolveOptions` are no longer exported from `@studio-foundation/engine`. Repo resolution shells out to `git clone`, which INV-04 does not allow in the engine; it moved to `api/src/utils/`, reachable as `@studio-foundation/api/repo-resolver`.

### API

- `POST /api/triggers/<name>/webhook`, served by `studio api start`. The seeded `linear` plugin ships a `.trigger.yaml` in place of its integration; the `slack` and `webhook` integration packages are dropped — a generic webhook trigger covers them.

### Invariants

- INV-04/05/06/10/12 are enforced by `scripts/check-invariants.mjs` (`pnpm check:invariants`, blocking in CI). It greps the engine for domain vocabulary, asserts where the tool runtime and prompt builder live, and validates every `package.json` against the dependency DAG — the half ESLint cannot see, since it reads source and not manifests.
- INV-06 is real again: the engine still loads skills and invariants, but hands them to `runAgent` as `pluginSkills`, `skills` and `projectInvariants` instead of concatenating them into `system_prompt`. `buildPrompt` assembles the identity block, preserving the previous ordering.
- INV-07 is rewritten around the three points that decide a status — `deriveStageStatus`, post-validation, `on_stage_complete` hooks. INV-12 is new: the API never chooses what to run.

### Docs

- TEMPLATES.md describes the real registry: templates are packages, not directories in this repo.
- CLAUDE.md and GOVERNANCE.md claimed the engine depends on anonymizer. It does not; runner does.

## [0.13.0] — 2026-07-28

### Breaking

- Paths a config supplies must stay inside the directory they are resolved against — `..`, absolute paths and `~` are refused (INV-09). Applies to skill names, context pack names, and a context pack's `files[].path` entries. A config reaching outside its project this way now fails with an error naming the offending value instead of silently reading the file. The workspace is unaffected: `--repo-path` is chosen by whoever launches the run, not by an installed config.

### Docs

- CONTRIBUTING.md, DCO sign-off on every commit, and ADR 0003 on contribution rights.
- CHANGELOG.md, backfilled to 0.5.0.

## [0.12.0] — 2026-07-28

### Breaking

- `git`, `search`, `web-search` and the integrations are no longer kernel builtins. They moved to the marketplace as ordinary plugins, leaving `repo_manager-*`, `shell-run_command`, `repo_manager-apply_patch` and `studio_run-run_pipeline` as the whole builtin list (INV-11). A config naming `git-commit` or `search-search_codebase` needs the plugin installed — `studio init` and `studio registry install` pull it from the bundled seed cache, so this works with no network.

### Registry

- `studio marketplace add <url>` registers a marketplace in `~/.studio/marketplaces.json` — per machine, never per project, so a checkout cannot redirect its own installs. GitHub marketplaces are read over raw HTTP, anything else is shallow-cloned.
- `git` sources: an index entry can point at another repo. The fetch verifies the pinned `sha` against its `ref`, asserts a LICENSE matching `license`, and asserts `provides` against the payload in both directions.
- A package name is unique per marketplace, not globally. An unqualified name found in several is refused with the qualified forms.
- Range-aware updates: `registry update` targets the highest version the recorded ranges accept (`--latest` overrides), `registry outdated` reports `wanted` and `latest` separately, `registry audit` flags an installed version no recorded range still accepts — offline.
- Installed-graph conflict detection reports both constraints when two dependents disagree.

### CLI

- `studio init` is a dependency resolver. A package declares `dependencies.plugins.{required,recommended}` in `metadata.json`; required entries install transitively and abort init when unresolvable, recommended ones are prompted individually.
- `studio upgrade` self-updates the standalone binary, refusing on an npm-owned install.
- `install.ps1` for Windows (`irm | iex`).
- Map fan-out shows what each item produced on its live line.

### Fixed

- Plugins install by content kind, dispatching each file to its `.studio/` subdirectory by filename suffix; the lockfile records the paths written, so `remove` and `audit` act on what was installed.
- Package payloads resolve through the index `source` field.
- musl is detected positively instead of assumed from the absence of glibc.
- Compiled binaries are smoke-tested before they leave the build.

### Docs

- ADRs for the distribution and packaging models; GOVERNANCE.md refreshed against the current kernel.

## [0.11.1] — 2026-07-27

Re-release of 0.11.0. Releases are immutable here, so `v0.11.0` was published before its
standalone binaries could be attached and carries none — 0.11.1 is the first release cut
with the draft-first procedure, and the first with working `install.sh` assets. The npm
packages are unchanged apart from the version.

### Fixed

- Release binaries are attached to a draft release, so immutability can no longer publish a release without them.

## [0.11.0] — 2026-07-27

### Distribution

- Studio ships as a standalone binary alongside the npm packages. `install.sh` and per-platform npm packages (`@studio-foundation/cli-{linux,darwin,win}-*`) cover linux x64/arm64 (glibc + musl), macOS arm64/x64, and Windows x64 — no Node.js required to run the CLI.

### Preflight

Four startup checks, each opt-in by the presence of the config it reads:

- `studio doctor` — aggregates every check `studio run` performs, plus an env-var check `run` doesn't have: a `${VAR}` with nothing behind it resolves to an empty string, so the key passes the contract while carrying no value.
- Config contract — `.studio/config.example.yaml`, the committed twin of the gitignored `config.yaml`. Every key left uncommented is required.
- `studio_version` — a semver range in `.studio/config.yaml`, checked before any stage and on `studio registry install`.
- `requires_binaries` — declared project-wide and per plugin in `constraints.requires_binaries`; entries may carry a semver range (`"node >=18 <=22"`), probed via `<binary> --version`.

### CLI

- `studio cache clean` clears the map-stage resume cache.
- `studio status` shows per-stage duration and nests child pipelines under their parent stage.
- `studio init` generates an `ONBOARDING.md` for the new project.

### Fixed

- One JSONL log per top-level run, so `studio status` can reconstruct nested runs instead of losing child stages across files.
- `better-sqlite3` replaced with the built-in `node:sqlite` — one less native module to compile at install time.
- Providers are constructed lazily, so an unused provider block with an empty key no longer breaks startup.
- The onboarding template is read from the bundled assets, so it resolves inside the standalone binary.

### Repo

- ESLint across the monorepo, blocking in CI. The import-boundary rule mirrors the dependency DAG, so an upward `@studio-foundation/*` import can no longer land silently.
- Runtime and shared-type invariants of `@studio-foundation/contracts` covered by tests.

## [0.10.0] — 2026-07-26

### Engine

- Env var interpolation in agent YAML (#209). `config.yaml` already interpolated `${VAR}`; `agent.yaml` did not, so retargeting a tier of agents meant editing committed YAML. Both now go through the same interpolation.
- `${VAR:-default}` syntax — an unset *or empty* var falls back to the default. `${VAR}` without a default keeps its prior empty-string behavior.
- `resolveEnvVars` moved to `engine/src/pipeline/env-vars.ts`, re-exported from `cli/config.ts`.

Backward compatible: agent YAML with no `${...}` is byte-identical after interpolation.

## [0.9.0] — 2026-07-22

### Engine

- Map-item completion events carry the child run's `output` (fresh spawn and cache-served alike), so a fan-out's discoveries can be rendered live instead of only signalling which items settled (STU-626).

### CLI

- `--stream-items` emits one tagged NDJSON line per map item to stderr as it lands (`{map,index,total,label,status,cached,output}`), while stdout stays reserved for the `--json` aggregate (STU-626).

### Docs

- README gains npm version, downloads, and license badges.

## [0.8.5] — 2026-07-22

### Fixed

- Ctrl-C cancels a run while a spinner is on screen (#204). ora put stdin in raw mode, which disabled the terminal's Ctrl-C→SIGINT translation. Every run-progress spinner now keeps stdin cooked (`discardStdin: false`).

## [0.8.4] — 2026-07-22

### Fixed

- `replay` and `restart` match the full run id (STU-619).

## [0.8.3] — 2026-07-21

### Fixed

- Killed runs no longer stay `running` forever (STU-625). A run whose process died without writing a terminal status stayed at `status: running` in `runs.db` permanently. The store stamps the owning pid + hostname at creation and, on read, reconciles an orphaned `running` row (same host, dead process) to the new terminal status `interrupted`.

### Engine

- Runs carry owner identity (`pid`, `hostname`) and reconcile orphaned `running` rows across all three stores (SQLite, Postgres, in-memory).

### Contracts

- New `interrupted` run status; optional `pid` / `hostname` fields on `PipelineRun`.

### CLI

- `studio status` renders `cancelled`, `interrupted` and `running` distinctly instead of lumping them into "✗ failed".

### Docs

- 0.x version bumps are classified by reachable surface, not by lines added.

## [0.8.2] — 2026-07-21

### Fixed

- A nested spinner no longer swallows Ctrl-C (STU-620).

## [0.8.1] — 2026-07-21

### Fixed

- A live thinking spinner stays on the innermost child stage (STU-620).

## [0.8.0] — 2026-07-21

### CLI

- Nested `call`/child stage progress rendered under `--live` (STU-620).

### Fixed

- The spawner is handed down to spawned child engines (STU-615).
- `condition`-skipped call stages render as skipped, not failed (STU-608).

## [0.7.0] — 2026-07-21

### Engine

- Call stage failure tolerance — `on_failure: 'fail' | 'continue'` on `call` stages (STU-606). Default `'fail'` keeps prior behavior. Under `'continue'` a failed child records its stage as failed but the parent proceeds, propagating no output. A cancelled child still cancels the parent, and a `condition`-skipped call stays `skipped`. The loader rejects unknown `on_failure` values.

## [0.6.0] — 2026-07-20

### Engine

- Per-item resume for fan-out (`map`) stages — a `resume` key (default `false`). On re-run it skips items that already completed, keyed on the item **input** rather than its index, so a reordered or extended list still reuses prior work. Failures are never cached; the cache lives at `.studio/runs/map-cache/`. The stage output gains a `resumed` count.

### Tooling & Docs

- `bump-version` skill — classifies the next semver level from the commits since the last published npm version, then drives the bump PR, the dispatched publish, and the release.
- npm publish runs on `workflow_dispatch` only, not on `release: created` — a failed publish no longer burns a version number under this repo's immutable releases.
- Release procedure and the 1.0 criteria documented in `CLAUDE.md`.

## [0.5.2] — 2026-07-20

First stable line since `0.4.0-beta`. Unified version across the root and all 7 packages.

### Engine

- Fan-out (`map`) stages — run a sub-pipeline once per item of a list and collect the structured outputs, with `concurrency` and `on_item_failure` (`fail-fast` / `collect-all`) (STU-454).
- `call` stage — invoke a named pipeline once and use its last-stage output inline (STU-599).
- `expected_outputs.files` — a stage declares the artifacts it must leave on disk; a miss enriches the RALPH retry feedback instead of passing silently (STU-456).
- External validator hook — validate a stage's real output via a shell command.
- Fail loud at load time: unknown config fields and unknown `context.include` directives are rejected instead of silently dropped (STU-408, STU-593).
- Fail loud at runtime: no more silent tool or dependency drops (STU-409).

### Contracts

- Declarative field-level validation — `schema.fields` checks types, `enum` values, and nested object/array shape natively in the RALPH loop (STU-432).

### Anonymizer

- Field-scoped anonymization — an app declares an opaque scope and only those fields are anonymized before prompt assembly (STU-398, STU-399).
- `DetectionProvider` interface + `RegexDetector` (STU-397).
- NER recall bake-off harness for evaluating detectors (STU-401).

### Providers

- `claude-code` provider — run Studio pipelines on a Claude Code subscription (STU-429, STU-561).

### CLI

- Fan-out (`map`) stage progress rendered under `--live` (STU-598).
- `--json` output survives a stalled pipe reader — stdout is drained before exit (STU-594).

### Fixed

- Per-agent tool whitelist from YAML is enforced.
- A dead script stage surfaces its stderr instead of crashing on `EPIPE` (STU-568).
- Anonymizer salutation/name matching no longer captures lowercase person spans (STU-400).

### Docs

- `GOVERNANCE.md` charter, unified versioning & release policy, repositioned README, template authoring spec.

`0.5.0` and `0.5.1` were tagged but never published — the version ships as `0.5.2`.

## 0.4.1

Never published. The version was bumped in the repo but no release was cut; the work it
carried shipped in `0.5.2`.

## 0.4.0-beta and earlier

`0.4.0-beta` (2026-05-10) and the `0.3.0-beta.x` line (2026-04-14) predate the release
procedure and were published by hand. No notes were recorded; see the git history and the
[tags](https://github.com/studio-foundation/studio/tags) for what landed.

[0.12.0]: https://github.com/studio-foundation/studio/releases/tag/v0.12.0
[0.11.1]: https://github.com/studio-foundation/studio/releases/tag/v0.11.1
[0.11.0]: https://github.com/studio-foundation/studio/releases/tag/v0.11.0
[0.10.0]: https://github.com/studio-foundation/studio/releases/tag/v0.10.0
[0.9.0]: https://github.com/studio-foundation/studio/releases/tag/v0.9.0
[0.8.5]: https://github.com/studio-foundation/studio/releases/tag/v0.8.5
[0.8.4]: https://github.com/studio-foundation/studio/compare/v0.8.3...v0.8.5
[0.8.3]: https://github.com/studio-foundation/studio/releases/tag/v0.8.3
[0.8.2]: https://github.com/studio-foundation/studio/compare/v0.7.0...v0.8.3
[0.8.1]: https://github.com/studio-foundation/studio/compare/v0.7.0...v0.8.3
[0.8.0]: https://github.com/studio-foundation/studio/compare/v0.7.0...v0.8.3
[0.7.0]: https://github.com/studio-foundation/studio/releases/tag/v0.7.0
[0.6.0]: https://github.com/studio-foundation/studio/releases/tag/v0.6.0
[0.5.2]: https://github.com/studio-foundation/studio/releases/tag/v0.5.2
