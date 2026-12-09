# CLAUDE.md — Studio

Studio is a declarative YAML runtime for AI agents. It orchestrates multi-stage agent workflows with structured output validation and automatic retry. The engine is domain-agnostic — it knows nothing about code, files, or QA. All domain comes from YAML configs.

## Architecture — 6 packages, 1 monorepo

```
Studio/
├── contracts/    # @studio-foundation/contracts — shared types, interfaces (ZERO deps)
├── anonymizer/   # @studio-foundation/anonymizer — PII anonymization before LLM calls
├── ralph/        # @studio-foundation/ralph — retry loop + validation
├── runner/       # @studio-foundation/runner — tool plugin runtime, LLM providers
├── engine/       # @studio-foundation/engine — pipeline orchestration, state machine
└── cli/          # @studio-foundation/cli — terminal interface
```

Project templates are registry packages, not files in this repo — see [TEMPLATES.md](TEMPLATES.md).

```
cli ──→ engine ──→ ralph ──────→ contracts
 │        │                        ▲  ▲
 │        └──────→ runner ─────────┘  │
 └────────────────────────┴─→ anonymizer (co-leaf, zero internal deps)
```

**Strict dependencies:** contracts is a leaf. anonymizer is a co-leaf — it depends on `@redactpii/node` and nothing internal. ralph depends on contracts. runner depends on contracts + anonymizer. **engine depends on contracts + ralph + runner — not anonymizer**, which is instantiated in runner where the LLM call it wraps happens. cli depends on contracts + engine + runner. The `→ runner` edge from cli is a documented composition-root exception ([INVARIANTS.md](INVARIANTS.md) INV-10), not drift.

**No inverted dependencies.** ralph doesn't know runner. runner doesn't know engine. If you find yourself importing "upward", it's an architecture error.

**pnpm workspaces:** Internal deps use `workspace:*`. Single `pnpm install` at root, single `pnpm build`.

## Key Concepts

**Pipeline** — Sequence of stages defined in YAML. The engine loads and executes it.

**Stage** — A step in a pipeline. Each stage has an agent, an output contract, and RALPH settings. The engine doesn't know the "kind" of a stage — it's a free string.

**RALPH loop** — Execute → validate against contract → retry with enriched feedback if fail → repeat until success or max attempts. "Recursive Automated Loop for Persistent Handling."

**Output contract** — JSON schema + constraints defining what a stage MUST produce. Validation is binary: pass or fail. `contract:` is optional, and a stage without one validates nothing — no schema, no `tool_calls` floor, no rejection detection. That silence read as "validation is on" (it's how templates shipped contracts no stage referenced), so `studio run` prints one line per contract-less stage at startup and `studio doctor` reports the same across every pipeline. Warning only — exit code and stage status unchanged — and suppressible project-wide with `warnings.missing_contract: false` in `.studio/config.yaml`. Detection is a pure function in the engine ([contract-coverage.ts](engine/src/pipeline/contract-coverage.ts)); printing is the CLI's ([contract-warnings.ts](cli/src/contract-warnings.ts)).

**Anti-theatre** — If a contract requires `tool_calls.minimum: 1` and the agent made 0 tool calls, it fails regardless of what the agent claims in its output. Real tool calls are tracked by the runner.

**Post-validation rejection** — The engine can detect that a stage responded correctly (format OK) but the verdict is negative (e.g., QA rejects). Status = `rejected`, not `failed`. Configured via contract YAML, not hardcoded.

**Groups** — Multi-stage feedback loops. A group contains stages that execute in iterations. If the last stage rejects (via `post_validation.rejection_detection`), the group restarts from the beginning with accumulated feedback. Max iterations configured via `max_iterations`.

**Fan-out (map) stages** — A `map:` entry runs a sub-pipeline once per item of a list and collects the structured outputs. It replaces the "shell `studio run` per item + scrape the run log" glue: child runs are spawned in-process via the run spawner, each returning its last-stage output directly. Config: `over` (context path to the list), `pipeline` (sub-pipeline per item), `input`/`as` (per-item input), `concurrency` (default 1), `on_item_failure` (`fail-fast` default, or `collect-all`), `resume` (default false — per-item resume: skip items already completed in a prior run, keyed on the item **input** not its index, optionally widened with `resume: { key_on: [input, agent, contract] }` (parsed-document hash of agents, skills, invariants, contracts; comments and key order ignored); failures are never cached; cache lives at `.studio/runs/map-cache/`), `batch` (default false — see below). Output is `{ total, succeeded, failed, resumed, outputs, results }`. See CONCEPTS.md.

**Batched fan-out (`batch:` on a map stage)** — Dispatches the items' LLM calls through the provider's batch endpoint instead of one synchronous request each. Anthropic's Message Batches API bills every token at 50%, in exchange for up to 24h; a fan-out has no interactive deadline, so it is the shape that pays for it. The child runs are untouched — contracts, RALPH, hooks, `resume` all behave identically. What changes is that each item parks its call in a shared **batch window** (`runner/src/providers/batch-window.ts`) whose barrier releases one batch as soon as no live item can still add to it. Validation stays per item after collection, so a failed item retries into the *next* batch and rounds shrink. `concurrency` defaults to `min(items, max_size)` here, not 1, when a provider can batch — items must be in flight together to share a batch. A provider with no batch endpoint (mock, ollama, claude-code) runs the stage exactly as before, with a warning. Tuning: `max_size`, `poll_interval_ms`, `max_wait_ms`, `flush_after_ms`. See CONCEPTS.md.

**Token usage** — Every provider reports what a call spent (`TokenUsage` in [contracts/src/usage.ts](contracts/src/usage.ts)): `prompt_tokens`, `completion_tokens`, `total_tokens`, plus `cached_input_tokens` / `cache_creation_tokens` and a `by_model` split. The four count fields are disjoint because each is billed at its own rate; providers normalize to that definition (Anthropic excludes cache counts from its input total, OpenAI includes them). The runner sums it across the turns of one agent run, the engine across the attempts of a RALPH loop — a retried stage reports the retries too — and a `call`/`map` stage carries the roll-up of the child runs it spawned. It lands on the stage, on the run, and on each event in `.studio/runs/<run>.jsonl`, so pricing a run is a `jq` pass rather than a correlation of provider session files against stage timestamps. A spawned child also reports its per-stage breakdown across the spawner boundary (`SpawnResult.stages`, and `ChildRunError` when it failed), so a `map` item says how many attempts bought its number instead of pricing as one call. `studio status` aggregates it per stage and per model. See CLI.md.

**Prompt caching (`prompt_cache`)** — A prompt cache write is billed above the plain input rate and only earns that back when a later call reads the same prefix, so a call with no successor costs *more* cached than uncached (a measured run: 4.5M cache-write tokens against 1.05M reads, +35% on the bill). The provider therefore never caches speculatively — it marks the prefix only when the caller asks, and the caller is the runner, which is the only party that knows whether a second turn is coming ([prompt-cache.ts](runner/src/prompt-cache.ts)). Agents set `prompt_cache: auto | on | off`; `auto` caches iff the stage's *contract* obliges it to call tools (`tool_calls.minimum`/`required_tools`/`required_tool_groups`) — that is what predicts a multi-turn loop, whereas tools merely being available is the single-shot case that was overpaying. Decided once per agent run and held for every turn. 5m TTL only: the 1h TTL doubles the write premium and needs three reads, not two, to break even. See CONCEPTS.md.

**Context propagation** — Each stage configures exactly what context it receives via `context.include: [...]`. Options: `input`, `previous_stage_output`, `all_stage_outputs`, `group_feedback`, `repo_files`.

**on_pipeline_start** — Shell commands executed at pipeline startup before any stage. Their stdout is injected into stage context.

**Lifecycle hooks** — Configurable shell commands in YAML that execute at deterministic lifecycle points: `on_stage_start`, `on_stage_complete`, `pre_tool_use`, `post_tool_use`. Each has `on_failure`: `warn` (default), `reject`, or `fail`; a `pre_tool_use` hook may also use `ask`, which puts the hook's message to the human as a yes/no question (non-interactive: rejects).

**Stage pause (`approval`)** — A stage-level YAML key, modeled on `pre_tool_use`'s `ask`: pauses a stage after it succeeds so a human can approve its output as-is or edit it before the next stage runs, with the (possibly edited) text substituted into pipeline context in place of the stage's own output. On an interactive run the CLI prints the output and offers an approve/edit prompt; non-interactive resolves per `approval.on_unavailable` (`'fail'`, the default, fails the stage; `'auto-approve'` keeps the original output) — a run never hangs waiting for a human that isn't there. Emits `onStagePause` with both the original and resolved output, logged as a `stage_pause` line in the run JSONL. Implemented inside `StageExecutor.execute()` ([stage-executor.ts](engine/src/pipeline/stage-executor.ts)) rather than `engine.ts`, so it covers simple stages, group stages, and map/call child-pipeline stages from one insertion point.

**Disabling interactive prompts (`interactive: false`)** — `ask` and `approval:` both activate purely on TTY detection, which any pipeline YAML can trigger with no project-level consent. `interactive: false` in `.studio/config.yaml` forces both down their existing non-interactive path regardless of whether a real TTY is attached — same gate `cli/src/commands/run.ts` already applies (`process.stdin.isTTY && process.stdout.isTTY`), with `config.interactive !== false` added to the same condition. No pipeline YAML can override it: the key lives outside any pipeline file. Default `true`.

**Skills (.skill.md)** — Markdown files in `.studio/skills/` describing procedural context. Auto-injected into agent system prompts via `skills: [name]` in agent YAML.

**Project Invariants (.studio/invariants.md)** — Optional markdown file documenting project domain invariants. Auto-injected into every agent's system prompt at runtime.

**PII Anonymization** — Transparent middleware replacing sensitive data with tokens before LLM calls. Enabled via `--anonymize` or `anonymize: true` in agent YAML.

**Tool plugin** — A `.tool.yaml` file defining commands available to agents. Creating a tool = just YAML, no code.

**Packaging types** — A marketplace publishes exactly two: `template` (starts a project — `studio init --template X`) and `plugin` (adds to one — `studio plugin add X`). Tools, agents, skills, pipelines, contracts and inputs are content kinds *inside* a plugin, declared in `provides` and dispatched on install to their `.studio/` subdirectory by filename suffix. Filenames are kept as published — the agent and skill loaders resolve by filename. The lockfile records the paths written (`files`), so `remove` and `audit` act on what was installed instead of re-deriving a path from a type; entries without `files` fall back to the pre-migration derivation ([legacy-paths.ts](cli/src/registry/legacy-paths.ts)). See [ADR 0002](docs/adr/0002-packaging-model.md).

**Marketplaces** — A marketplace is a git repo with an `index.json` at its root. `studio-community` is the default and needs no registration; `studio marketplace add <url>` registers another in `~/.studio/marketplaces.json` — per machine, never per project, so a checkout cannot redirect its own installs. GitHub marketplaces are read over raw HTTP, anything else is shallow-cloned, so a self-hosted GitLab works unmodified. An entry's `source` is `local` (the marketplace repo, reviewed as a diff) or `git` (someone else's repo, where review only ever sees the entry — so the fetch checks the pinned `sha` against its `ref`, asserts a LICENSE matching `license`, and asserts `provides` against the payload in both directions; any mismatch fails the install, [verify.ts](cli/src/registry/verify.ts)). A name is unique per marketplace, not globally: an unqualified name found in several is refused with the qualified forms, never resolved by registration order. See [ADR 0001](docs/adr/0001-distribution-model.md), CLI.md.

**Package dependencies** — A registry package declares what it needs in `metadata.json` (`dependencies.plugins.{required,recommended}`); `studio init` and `studio registry install` resolve the graph before the package lands, so `init` is a resolver rather than a file copier. Entries are `[marketplace:]name[@range]`: unqualified names resolve in the package's own marketplace, an unregistered one is refused rather than added silently, and ranges resolve greedily to the highest satisfying version (conflicts report both constraints). Required entries install transitively and abort init when unresolvable; recommended ones are prompted individually. `tools`/`agents`/`skills`/`templates`/`pipelines` are the pre-migration category spelling and still resolve — resolution is by name, never by category. Removal warns about broken references and proceeds. The lockfile records the range each dependent declared (`constraints`), so resolution survives the install: `registry update` targets the highest version those ranges accept (`--latest` overrides, naming what it breaks), `registry outdated` reports `wanted` and `latest` separately, and `registry audit` flags an installed version that no longer satisfies a recorded range — offline, since both sides are in the lockfile. Entries without `constraints` read as unconstrained. See [ADR 0002](docs/adr/0002-packaging-model.md), CONCEPTS.md.

**Run retention (`runs.retention.max_age_days`)** — Deletes `.studio/runs/*.jsonl` logs, their anonymization keymaps and `runs.db` rows older than N days at the end of `studio run`; `studio runs prune [--keep-last N] [--max-age 30d] [--keep-status s] [--dry-run]` is the manual form ([runs-retention.ts](cli/src/runs-retention.ts)). Keymap deletion reuses the engine's `purgeKeymaps`, row deletion `SQLiteRunStore.purgePipelineRuns`; map-cache is left to `studio cache clean`. See CLI.md, CONCEPTS.md.

**Seed cache** — `cli/templates/seed/` is a pre-fetched snapshot of the official marketplace, bundled through the same `BUNDLED_ASSETS` step as the templates. It mirrors the marketplace layout verbatim (`index.json` plus each package's `source.path` tree), so every lookup is a path lookup and no kernel code names a package. `studio init` and `studio registry install` fall back to it when the network is unreachable, which is what lets `git` and `search` leave the kernel without making a fresh install require connectivity (INV-11). A seeded package is an ordinary package — removable, overridable, superseded by the live registry the moment one answers. The seeded index is deliberately never written to the 24-hour cache, or the next online run would skip its sync. Refresh with `pnpm seed:refresh` ([scripts/refresh-seed.mjs](scripts/refresh-seed.mjs)), which needs `GITHUB_TOKEN` (the contents API rate-limits unauthenticated calls with a 403) or a local checkout as its argument. A weekly workflow, [seed-drift.yml](.github/workflows/seed-drift.yml), runs it with the CI token and opens the PR itself; `gh workflow run seed-drift.yml` triggers it now.

**Runtime version guard (`studio_version`)** — A semver range in `.studio/config.yaml` (`studio_version: ">=0.10.0"`), analogous to `package.json`'s `engines`. `studio run` compares the installed CLI against it and fail-fast before any stage; `studio registry install` applies the same check to a package's `studio_version`. Absent key = no check. See CLI.md.

**Ollama reasoning (`providers.ollama.reasoningEffort`)** — `none | low | medium | high`, sent as `reasoning_effort` on every Ollama request ([ollama.ts](runner/src/providers/ollama.ts)). Reasoning models think before every answer by default and a Modelfile cannot switch it off, so the knob lives in config. Unset or empty sends nothing. See CONCEPTS.md.

**Config contract (.studio/config.example.yaml)** — Committed twin of the gitignored `config.yaml`. Every key left uncommented in the example is required in `config.yaml`; `studio run` checks it first and fails with the missing dotted paths instead of dying mid-run. Presence only — the value may come from `${VAR}`. No example = no contract = never blocked. See CLI.md.

**Required binaries (`requires_binaries`)** — Declared in `.studio/config.yaml` (project-wide) and in `constraints.requires_binaries` of any `.tool.yaml` (per plugin). `studio run` checks every entry against PATH before the first stage and exits with the missing ones. An entry may carry a semver range (`"node >=18 <=22"`), in which case `<binary> --version` is probed too. `studio registry install` warns instead of blocking. See CLI.md.

**Preflight (`studio doctor`)** — One command that aggregates every startup check `studio run` performs separately (Studio version, config contract, required binaries, declared script interpreters) plus two checks `run` doesn't have at that breadth: an env-var check (a `${VAR}` with nothing behind it resolves to an empty string, so the key passes the contract while carrying no value) and contract coverage across every pipeline in `.studio/pipelines/`, not only the one being run. Green/red list, exit 1 on any failure, warnings don't fail. Checks live in `cli/src/preflight.ts`, printing in `cli/src/commands/doctor.ts`. See CLI.md.

**Standalone binary** — `bun build --compile` turns the CLI into a single executable per platform ([scripts/build-binary.mjs](scripts/build-binary.mjs), platform table in [scripts/platforms.mjs](scripts/platforms.mjs)). Two consequences for anything running inside it:

- **Nothing bundled may be read from disk.** There is no `import.meta.dirname` inside the binary, so `cli/templates/` and `runner/templates/` are inlined into `<pkg>/src/generated/bundled-assets.ts` by [scripts/gen-bundled-assets.mjs](scripts/gen-bundled-assets.mjs) (a `prebuild` step, gitignored) and read from `BUNDLED_ASSETS`. Adding a template needs no code change; reading one with `readFile` does — it will pass in dev and fail in the binary. `STUDIO_VERSION` comes from the same module.
- **SQLite is opened through `openDatabase()`** (`engine/src/state/sqlite.ts`). Bun ships `bun:sqlite` and no `node:sqlite`; the two have the same synchronous API under different module names.

Distribution: GitHub Releases only, since 0.30.0 (`install.sh` for `curl | sh`, `install.ps1` for `irm | iex` on Windows). npm stopped at 0.29.0: its token expires every 90 days and the passkey blocks automating a renewal. The npm publish workflow and the per-platform packaging were removed; the `cli` package `bin` is `dist/index.js`, for `npm link` from a checkout. `studio upgrade` (`cli/src/upgrade.ts`) updates the binary channel only — it detects an npm-owned install from `process.execPath` and prints the `install.sh` one-liner plus `npm uninstall -g` instead, since overwriting a file npm tracks breaks the next `npm i -g`. `install.sh` installs `studio-linux-x64-baseline` on an x64 CPU whose `/proc/cpuinfo` lists no `avx2` (`scripts/test-install.sh`). See CLI.md.

## State Machine

The full status list lives in `contracts/src/stage.ts` and is the source this file follows:

```
pending | running | success | failed | skipped | rejected | cancelled | interrupted
```

A stage transitions through the first seven. `interrupted` is stamped on a *run* by `reconcileOrphan` when the owning process died without writing a terminal status — no stage ever derives it.

`deriveStageStatus(ralphResult)` in `engine/src/state/status-derivation.ts` is the critical function, but not the last word: post-validation and `on_stage_complete` hooks can rewrite a `success` into `rejected` or `failed`, per rules the contract and hook YAML declare. See [INVARIANTS.md](INVARIANTS.md) INV-07 for the three decision points in order.

## Non-Negotiable Rules

> The 6 you hit daily. Formal list of all 13: **[INVARIANTS.md](INVARIANTS.md)** — the source.

1. **The engine is domain-agnostic.** No reference to "code", "file", "git", "QA" in the engine — and the kernel at large ships no tool it does not implement (INV-11, `pnpm check:kernel`).
2. **ralph doesn't know runner.** ralph takes a generic `executor: () => Promise<T>`.
3. **runner doesn't validate or retry.** It executes and returns an AgentRun.
4. **contracts is a leaf package.** Zero internal dependencies.
5. **Tools live in runner, not engine.** The engine passes configs to runner.
6. **Prompts live in runner.** `prompt-builder.ts` assembles system prompt + context — the engine loads skills and invariants but hands them over as data, never concatenated.

Most of these are checked by `pnpm check:invariants`, blocking in CI. Loosening a check to make a change pass is the same act as violating the invariant.

## Versioning & Releases

Studio uses **unified (lockstep) versioning**: the root and all 6 packages always share one version. There is no independent per-package versioning — "which version is anonymizer?" is the wrong question; it's always the current Studio version.

- **One version, bumped together.** Never hand-edit a single package's `version`. Run `pnpm version:bump <semver>` ([scripts/bump-version.mjs](scripts/bump-version.mjs)), which rewrites all 7 `package.json` files (root + 6 packages) to the same number. `studio --version` reads it from `cli/package.json`.
- **`workspace:*` for internal deps.** Packages never pin each other's version, so a bump needs no cross-package coordination.
- **Bump at release time, not per PR.** Feature and fix PRs do NOT touch the version. When releasing, a dedicated `chore: bump version to X.Y.Z` commit batches all merged work into one bump.
- **Semver rule (pre-1.0 / 0.x).** Classify by **reachable surface, not by lines added.** The whole rule reduces to one question about a change:

  > **Could an existing `.studio/` config author now write something they couldn't before, or does their current config break?**

  - **No** — the change is a bug fix, internal machinery, or observability, and no `.studio/` surface grew → **PATCH** (`0.8.2 → 0.8.3`).
  - **Yes, a new thing they can reach** — a new YAML key, CLI flag, or documented status/output they author configs against → **MINOR** (`0.8.2 → 0.9.0`).
  - **Their existing config breaks** → **MINOR** in 0.x (post-1.0 this becomes MAJOR).
  - A breaking change does **not** force `1.0.0`. The jump to 1.0 is an explicit product decision, never an automatic consequence of a breaking change.

  **Why classify this way:** the old "any new feature → minor" rule tripped on every fix, because almost every fix adds *some* internal surface (a new enum value, a persisted field, a guard). Minor inflated; PATCH never fired; the number stopped carrying signal. Adding code in service of a bug fix is still a **PATCH** — what moves the minor is new surface a config author can *reach*, not new surface that merely exists.

_Worked examples:_
- _A run gains a new `interrupted` status **emitted by the engine** (not written by users into YAML) plus internal owner fields, to fix a stuck-run bug → **PATCH**. The bug is fixed and no `.studio/` config gains anything to write._
- _A pipeline gains a new `on_stage_start` hook key users can add to their YAML → **MINOR**. New reachable surface, even though it's backward-compatible._

### Release procedure

Use the `bump-version` skill. Two rules it exists to protect, both learned by breaking them:

- **The baseline is the latest published GitHub release, not git tags.** `gh release list --limit 1` names the last version that actually shipped. Tags exist for versions that never published (`v0.5.0`, `v0.5.1`), so diffing from the last tag gives the wrong commit range.
- **Draft the release, attach the binaries, check them, then publish it.** Releases are immutable here: a published release rejects asset uploads and its tag is reserved permanently. So `release-binaries.yml` runs against a draft, the asset list is diffed against `scripts/platforms.mjs`, and only then is the release published. Publishing first leaves `install.sh` broken for that version.

### Recommending a bump

When work merges to `main` and there are unreleased commits, say so and name the level with the commits that justify it — run each through the reachable-surface question above and take the highest it produces. "3 commits since `0.5.2`, all fix bugs with no new `.studio/` surface: patch." A `feat:` commit message does **not** by itself mean minor — a fix implemented as a `feat` (new internal enum/field) is still a patch; only a commit that adds surface a config author can reach earns the minor. Don't wait to be asked; an unreleased `main` is invisible otherwise.

Surface it at a checkpoint — after a merge, at the end of a work session — not in the middle of an unrelated task.

### When Studio goes 1.0

`1.0.0` means one thing: **an existing `.studio/` config will keep working until a major bump.** It's a stability promise, not a quality bar or a maturity verdict. Studio can be good and stay at `0.x` indefinitely; the cost of staying is zero.

Three criteria, all required:

1. **The YAML surface could be frozen.** The keys in `pipeline`/`contract`/`agent` files stop moving. Adding or renaming config keys each cycle means no.
2. **Configs exist that this repo doesn't control.** While every `.studio/` in the world is one of ours, `1.0` buys nothing — breaking changes are free and we know it.
3. **A breaking change has a migration path**, not just a changelog line.

**Tripwire:** three consecutive releases with no config-breaking change, without effort spent avoiding one. That's the signal the surface stabilized on its own — data, not a feeling. Until it fires, the question isn't open, and `MAJOR` is never derived from commits.

## Tools

Tools are YAML plugins (`.tool.yaml`). The runner is a tool plugin runtime.

**Builtins:**

| Tool | Description |
|------|-------------|
| `studio_run-run_pipeline` | Spawn a sub-pipeline |

That is the whole list. A fresh project has no other tool available — an agent listing
`repo_manager-read_file` fails with `Unknown tool or plugin` until its plugin is installed.
`repo-manager` (`repo_manager-read_file`, `repo_manager-write_file`, `repo_manager-list_files`,
`repo_manager-apply_patch`), `shell` (`shell-run_command`), `git`, `search` and `web-search`
are marketplace plugins, not builtins — see INV-11 for the three criteria a tool must meet
to live in the kernel, and the **Seed cache** entry below for how they still install with no
network. Install what a project needs before its first run, e.g.
`studio registry install repo-manager shell`.

**Tool name format:** Dashes (`-`), not dots (`.`). Example: `repo_manager-write_file`.

## YAML Configs — Source of Truth

All paths are relative to a project's `.studio/` directory — they do not exist at the root of this repo.

**Pipelines:** `.studio/pipelines/*.pipeline.yaml`
**Contracts:** `.studio/contracts/*.contract.yaml`
**Agents:** `.studio/agents/*.agent.yaml`
**Tools:** `.studio/tools/*.tool.yaml`
**Inputs:** `.studio/inputs/*.input.yaml`

**Never hardcode in code what can be in YAML.**

## Contract Examples

### Simple (brief-analysis)

```yaml
name: brief-analysis
version: 1
schema:
  required_fields:
    - summary
    - requirements
    - acceptance_criteria
```

### With Field-Level Validation (types, enums, nested)

```yaml
name: wiki-page
version: 1
schema:
  required_fields:
    - pages
  fields:
    pages:
      type: array
      items:
        type: object
        required_fields: [title, importance, entity_type]
        fields:
          importance:
            type: string
            enum: [principal, secondary, figurant]
```

`schema.fields` validates the type, allowed values (`enum`), and nested shape of a
field declaratively — enforced natively in the RALPH loop, so a bad `importance`
enriches the retry feedback instead of needing an ad-hoc gate in a script. Keys:
`type` (string/number/integer/boolean/object/array), `enum`, `required_fields`,
`fields` (nested objects), `items` (array element spec). Checks fire only for
fields that are present; use `required_fields` for presence.

### With Anti-theatre (code-generation)

```yaml
name: code-generation
version: 1
schema:
  required_fields:
    - summary
    - files_changed
tool_calls:
  minimum: 1
  maximum: 15
  required_tools:
    - repo_manager.write_file    # Dot format in contract YAML
  per_tool:
    repo_manager.write_file: { maximum: 5 }   # bound one tool, not the stage
```

`minimum`/`maximum` count every tool together; `per_tool` bounds a named one, which is
what lets a contract say "search as often as you like, but write exactly one draft"
instead of raising the stage ceiling each time a tool is added.

`forbidden_tools` (same block) checks the path, not the result: the first call to a listed
tool is not executed, and the stage fails at once without retrying. The runner marks the
attempt non-retryable (`retryable: false`, also set on a provider 401/403), and RALPH
returns `blocked`, which `deriveStageStatus` maps to `failed`.

**Note:** Contract YAML uses dot format (`repo_manager.write_file`), runtime uses dash format (`repo_manager-write_file`). The engine transforms.

### With Rejection Detection (qa-review)

```yaml
post_validation:
  rejection_detection:
    field: status
    approved_values: [approved, approved_with_notes, success]
    rejected_values: [rejected, failed, implementation_incomplete]
    details_field: issues
    summary_field: summary
```

### With Expected Outputs (post-execution file check)

```yaml
expected_outputs:
  files:
    - wiki_pages.json     # literal path — must exist
    - "batch_*.json"      # glob — must match at least one file
    - "out/**/*.md"       # recursive glob
```

A `success` return code proves the agent *finished*, not that it produced its artifacts. `expected_outputs.files` is a post-execution filesystem check: each entry (a path or glob, relative to the repo workspace) must match ≥1 existing file. It runs inside the RALPH loop, so a miss enriches the retry feedback (`Expected output missing: no file matches '…'`) and only fails the stage once attempts are exhausted. This is the orchestrator responsibility that used to live in callers (e.g. `run_wiki.py`'s `check_outputs`/`required_files`).

## Events System

| Event | When | Data |
|-------|------|------|
| `onPipelineStart` | Pipeline starts | `pipeline_name`, `run_id` |
| `onPipelineComplete` | Pipeline ends | `status`, `duration_ms`, `total_tokens`, `total_tool_calls`, `token_usage` |
| `onStageStart` | Stage starts | `stage_name`, `stage_index`, `total_stages` |
| `onStageComplete` | Stage ends | `status`, `attempts`, `duration_ms`, `output`, `tool_calls`, `token_usage` |
| `onTaskRetry` | Stage retries | `stage`, `attempt`, `failures`, `token_usage` |
| `onGroupStart` | Group starts | `group_name`, `max_iterations` |
| `onGroupIteration` | Group iterates | `iteration`, `max_iterations` |
| `onGroupFeedback` | Group rejects | `rejection_reason`, `rejection_details` |
| `onGroupComplete` | Group ends | `iterations`, `status` |
| `onMapItemComplete` | Fan-out item ends | `map_name`, `index`, `status`, `output`, `token_usage`, `stages` |
| `onHookAsk` | A `pre_tool_use` hook with `on_failure: ask` put its message to the human | `tool`, `question`, `answer` (`yes`/`no`/`unavailable`) |
| `onStagePause` | A stage with `approval:` finished and its output was reviewed | `stage_name`, `original_output`, `resolved_output`, `decision` (`approved`/`edited`/`auto_approved`/`failed`) |
| `onBatchDispatch` | A batched map stage submits a batch | `map_name`, `provider`, `size`, `round` |
| `onBatchComplete` | That batch returns | `succeeded`, `failed`, `duration_ms` |
| `onToolCallStart` | Tool call starts | `tool`, `params` |
| `onToolCallComplete` | Tool call ends | `tool`, `result`, `error` |
| `onAgentThinking` | Agent thinking (streaming) | `stage`, `text` |
| `onAgentToken` | Token streamed | `stage`, `token` |

## Hook Format

```yaml
stages:
  - name: code-generation
    agent: coder
    contract: code-generation
    hooks:
      on_stage_complete:
        - command: "npx tsc --noEmit 2>&1 | head -20"
          on_failure: reject
      pre_tool_use:
        - matcher: repo_manager-write_file
          command: "echo 'Writing: {{tool.path}}'"
          on_failure: warn
```

**Substitutions:** `{{output.field}}` (in on_stage_complete), `{{tool.argName}}` (in pre/post_tool_use, trusted values only). Tool arguments also arrive as `$STUDIO_TOOL_ARG_argName` environment variables, the safe channel for values the agent controls.

## Linting

`pnpm lint` at the root (blocking in CI). Flat config in [eslint.config.mjs](eslint.config.mjs).

The rule that matters: **INV-10 is enforced mechanically.** `ALLOWED_INTERNAL_IMPORTS` in the config mirrors the DAG, and a `no-restricted-imports` block per package rejects any `@studio-foundation/*` import outside it. ESLint reads source, not manifests, so `pnpm check:invariants` covers the other half by validating every `package.json` against the same graph. Adding an internal dependency means editing both maps *and* the package's `package.json` — an upward import can no longer land silently.

`@typescript-eslint/no-explicit-any` is a **warning with a ratchet**: `--max-warnings 225` pins the current count, so the number may only go down. Flip the rule to `error` and drop the flag once it hits zero.

Type-aware rules (`no-floating-promises`, `await-thenable`) run only on `*/src/**` — every package tsconfig excludes `tests/`, so test files get the syntactic rules only.

## Commits

Every commit needs a `Signed-off-by` trailer matching its author — `git commit -s`.
[dco.yml](.github/workflows/dco.yml) checks every commit on a PR to `main` and blocks the
merge on the first one missing it; `git rebase --signoff <base>` fixes a branch after the
fact. Full rationale in [CONTRIBUTING.md](CONTRIBUTING.md).

## Debugging

```bash
DEBUG=studio:* studio run feature-builder --input "..."   # Detailed events
studio run feature-builder --input "..." --live           # Real-time tool calls
studio run feature-builder --provider mock                 # No API keys needed
studio validate software/code-generation output.json       # Validate without LLM
```

## Docs to Keep in Sync

Same PR as the code, not a later cleanup pass:

| Change | Doc to update |
|--------|---------------|
| Package added/removed, dependency edge changed | CLAUDE.md graph, [INVARIANTS.md](INVARIANTS.md) INV-10, [GOVERNANCE.md](GOVERNANCE.md) architecture |
| Invariant added/changed | [INVARIANTS.md](INVARIANTS.md) (source of truth) |
| New CLI command or flag | [CLI.md](CLI.md) |
| New YAML key a config author can write | [CONCEPTS.md](CONCEPTS.md) + CLAUDE.md key concepts |
| Template or distribution change | [TEMPLATES.md](TEMPLATES.md), [GOVERNANCE.md](GOVERNANCE.md) |
| Builtin tool added or removed | [INVARIANTS.md](INVARIANTS.md) INV-11, `BUILTIN_TOOLS` in [check-kernel-domain-free.mjs](scripts/check-kernel-domain-free.mjs), CLAUDE.md builtin table |
| Internal dependency edge added | `DAG` in [check-invariants.mjs](scripts/check-invariants.mjs), `ALLOWED_INTERNAL_IMPORTS` in [eslint.config.mjs](eslint.config.mjs), INV-10 table, CLAUDE.md graph |
| New stage or run status | `StageStatus` in `contracts/src/stage.ts`, INV-07 list, CLAUDE.md state machine |
| What Studio *is* — positioning, cadence, status, licensing | [GOVERNANCE.md](GOVERNANCE.md) |

[GOVERNANCE.md](GOVERNANCE.md) is the doc a contributor reads first and the one nobody opens while coding, so it rots silently — it went a long stretch describing 5 packages and 6 invariants. It duplicates as little as possible on purpose: invariants live in INVARIANTS.md, templates in TEMPLATES.md. Don't reintroduce copies there; link instead.

---

**See also:**
- **[CONCEPTS.md](CONCEPTS.md)** — Core concepts explained
- **[CLI.md](CLI.md)** — CLI reference
- **[TEMPLATES.md](TEMPLATES.md)** — Project templates and what each one ships
- **[INVARIANTS.md](INVARIANTS.md)** — Non-negotiable kernel rules
- **[PHILOSOPHY.md](PHILOSOPHY.md)** — Design principles
