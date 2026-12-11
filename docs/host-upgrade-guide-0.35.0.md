<!-- doc-version: 0.35.0 -->
# Host upgrade guide: 0.35.0
> Chinese version: [host-upgrade-guide-0.35.0_cn.md](host-upgrade-guide-0.35.0_cn.md).

> Scope: the 0.35.0 version cut. **This is a breaking release of the public surface, not of the
> engine.** Eight names are no longer exported from the package root (`.`); the modules they lived
> in stay exactly where they were, and `bin/` keeps importing them by module path, so the CLI is
> unaffected by those drops. The three names that carry the "get a slot definition → build a connection"
> chain are kept and are the supported replacement. An already-running process is not migrated in place.
> The same cut also retires the **content-search tool trio** and adds `glob` / `sqlite_query` — see §3,
> and deletes the file tools' `allowRead` / `allowWrite` boundary predicates — see §4.

## 1. Read this first

The package `exports` map only exposes `.`, `./tools` and `./contract-tests`, so dropping a name
from `.` makes it unreachable from outside the package. This release drops the **config-indirection
layer** (five names) and keeps the **connection chain** (three names):

| Kept (the connection chain) | Source module |
|---|---|
| `createOpenAIProvider` | `src/providers/openai.js` |
| `loadModelSlot` | `src/config/slot-provider.js` |
| `createProviderForSlot` | `src/config/slot-provider.js` |

| Dropped from the entry (was the config indirection) | Module (still in place) |
|---|---|
| `CONFIG_LEAF_BINDING` | `src/loop/config-namespace.js` |
| `createStaticModelConfigProvider` | `src/config/static.js` |
| `createModelConfigResolver` | `src/config/static.js` |
| `createJsonFileModelConfigProvider` | `src/config/json-file.js` |
| `resolveApiKey` | `src/config/api-key.js` |

The reason: `createOpenAIProvider` is the only door from outside the package to the wire. Dropping
it (or the whole config layer with it) would force every host to re-implement the transport. The
config layer, by contrast, only re-reads `{ "slots": { … } }` and resolves an api key — a host can
do those two things itself, or use `loadModelSlot` / `createProviderForSlot`.

## 2. Replacement per dropped name

The recipe is the same for all five: **read the config yourself, assemble `endpoint` / key / model,
and hand them to `createOpenAIProvider`** (directly, or through `createProviderForSlot`).

### 2.1 `createJsonFileModelConfigProvider` and `createModelConfigResolver`

Both were "give me an object with `async resolve(slot)`". Build that object yourself — read the
same `{ "slots": { "<name>": { … } } }` file and return the selected slot:

```js
import { readFile } from "node:fs/promises";

const modelConfig = {
  async resolve(name) {
    const { slots } = JSON.parse(await readFile(configPath, "utf8"));
    const entry = slots[name ?? "default"];
    return entry?.apiKey === undefined && entry?.apiKeyEnv !== undefined
      ? { ...entry, apiKey: process.env[entry.apiKeyEnv] }
      : entry;
  },
};
```

Feed `modelConfig` to `runToolLoop` exactly as before (it still wants the resolver-shaped object),
and build the provider from the resolved slot with `createProviderForSlot` (§2.3) or
`createOpenAIProvider` directly.

### 2.2 `createStaticModelConfigProvider`

It took the same `{ "slots": { … } }` shape held in memory. Same replacement as §2.1, minus the
file read: keep the object and return `slots[name ?? "default"]`.

### 2.3 `loadModelSlot` → `createProviderForSlot` (the short path)

If you only need the `default` slot, the kept pair does the whole job:

```js
import { loadModelSlot, createProviderForSlot } from "erix-agent";

const { slot } = await loadModelSlot({ configPath });   // validates endpoint / model / apiKey
const provider = createProviderForSlot(slot);           // flattens the slot into createOpenAIProvider
```

### 2.4 `resolveApiKey`

Inline the three-step lookup — `apiKey`, then `apiKeyEnv` (an environment variable), then
`apiKeyFile` (a file whose contents are the key):

```js
function resolveApiKey(config, env = process.env) {
  if (config.apiKey != null) return config.apiKey;
  if (config.apiKeyEnv !== undefined && env[config.apiKeyEnv] !== undefined) return env[config.apiKeyEnv];
  if (config.apiKeyFile !== undefined) return readFileSync(config.apiKeyFile, "utf8").trim();
  return undefined;
}
```

### 2.5 `CONFIG_LEAF_BINDING`

It was re-exported so a host could compute "which key belongs to initialization vs. each call". That
binding is now internal to `src/loop/config-namespace.js` (the engine reconciles it there against
`CONFIG_NAMESPACE_SCHEMA`). A host that needs the split should read the contract's config-plane
section rather than import the table.

## 2.4 The three Anthropic protocol helpers are gone (issue #926)

0.35.0 also lands the retirement of the **built-in Anthropic wire adapter**, and with it three names
that used to be exported from the package root. They were dropped in the same cut as the config layer,
for the same reason: they were a *conversion* layer, and this package now speaks exactly **one** wire
protocol (OpenAI-compatible).

| Dropped from the entry | What it did | Where the code was |
|---|---|---|
| `canonicalToAnthropicRequest` | canonical messages/tools → Anthropic request body | `src/messages/anthropic.js` |
| `anthropicResponseToCanonical` | Anthropic response JSON → canonical response | `src/messages/anthropic.js` |
| `createAnthropicStreamAssembler` | Anthropic SSE → streamed canonical deltas | `src/messages/anthropic.js` |

**Replacement.** There is no one-to-one substitute inside the package, and there will not be one:
the engine no longer carries a second wire dialect. Concretely:

- **OpenAI-compatible endpoints** — nothing to do. `createOpenAIProvider` is unchanged and is the only
  door from outside the package to the wire.
- **Anthropic endpoints** — the *host* supplies the provider. `runToolLoop` takes any object of the shape
  `{ protocol, model, chat, chatStream }`; build that object yourself, implementing request encoding,
  response mapping and stream assembly against the Anthropic API you target. The canonical shapes you
  must produce/consume are the ones documented in `docs/host-consumer-contract.md` (messages, tool calls,
  usage, `stopReason`).
- **Compaction summaries** — unaffected. `summaryRole: "system"` still means "front the summary as a
  system message"; when the host owns the wire, merging that into the provider's own `system` field is
  the host's job (that merge used to live in the retired adapter).

If you were calling the three helpers directly to talk to Anthropic, the migration is: keep your HTTP
code, drop the imports, and read the canonical shapes from the contract document instead of from the
retired converters.

## 3. Content search tools retired (issue #261202-07)

The same cut removes the **content-search trio**: `searchText`, `rg` and `grep` are no longer
registered tools — not in `createFileTools().definitions`, not in the CLI's tool list, not on the
model's tool surface. Reading file **contents** is no longer a library capability at all: it goes
through `exec` with the `grep` / `rg` the host provides. Two new tools land in the same place.

| Change | What happened | What a host must do |
|---|---|---|
| **Breaking** | The three names are gone, and the engine's read-only pass-through set `READONLY_INTERCEPT_TOOLS` loses `rg` and `searchText` with them — it is now `readFile` / `tree` / `glob` / `note_read` / `note_list`. | Update prompts, tool allow-lists and any side-effect (journaling / permission / TUI badge) table that names one of the three; they now point at tools that do not exist. |
| **New** | `glob(pattern, path?, exclude?)` — a thin wrapper over the Node 22 `fs.globSync`. It matches **names / paths, never content**; the built-in exclusion table (`node_modules` / `dist` / `build` / `target` / `vendor`, `.git`, and dot-directories) always applies first and a user `exclude` array **appends after** it; results cap at **1000** entries, a capped result carries one truncation line with the total count, and every result ends with a **scope echo** naming what was searched and what was hidden. | Use it for file discovery. It is a pure-Node subset — `.gitignore` is **not** consulted — so never present it to a model or a user as a shell `find`. |
| **New** | `sqlite_query(path, sql)` — one SQL statement against a SQLite file through the Node built-in `node:sqlite` (`DatabaseSync`). It registers by runtime version (`process.getBuiltinModule` present **and** Node ≥ 22.5), and the module is fetched **on first call**, never at assembly time (importing it prints an `ExperimentalWarning` on Node 22, once per startup). It is **writable** — `CREATE TABLE` / `INSERT` work — so it is deliberately **not** in `READONLY_INTERCEPT_TOOLS`; rows cap at **200** with a truncation note. | Classify it as a **write**. Registration is version-gated, so a registered tool does **not** guarantee the module imports: a Node ≥ 22.5 runtime built without SQLite still lists the tool and returns an explicit error text on **first call** — handle that text. To remove it regardless of runtime, pass `createFileTools({ sqlite: null })`. |
| **Non-breaking** | `exec` gained two **tail hints**. Command not found (exit `127`, or stderr matching `command not found` / `: not found`) appends one line — a concrete install suggestion for the known names (`grep` / `rg` / `find` / `sed` / `awk` / `sqlite3`), generic wording otherwise, always closing with `；或由宿主提供该命令。`. And the 4096-character head+tail output cap now names the way back to the omitted middle: `（被省略的是中段，头尾已保留）；要看中段请重跑原命令并限行，例如末尾接 `| sed -n 'A,Bp'` 或 `| tail -n +N``. The result body, the exit-code semantics and the engine-level `[中间省略…]` marker are byte-for-byte unchanged. | Nothing. Both are appended text on calls that had already failed or had already been capped. |

**Migration, item by item.**

- `searchText { pattern, mode, name_pattern }` → an `exec` command:
  `mode: "regex"` → `grep -rnE '<pattern>' <path>` or `rg '<pattern>' <path>`;
  `mode: "literal"` → `grep -rnF …` or `rg --fixed-strings …`;
  `name_pattern` (matched the file name only and never crossed `/`) → the command's own flag,
  `grep --include='*.test.js'` / `rg -g '*.test.js'`. The regex flavor is now the command's
  (`grep -E` is ERE, `rg` ships its own engine), not JavaScript's.
 - The old `searchText`'s `include_vendor` / `include_hidden` booleans are gone too — the tool skipped
   `node_modules` / `dist` / `build` / `target` / `vendor` and dot-directories by default, and there is
   **no** tool-side switch for that any more. Move it to the command's own flags: with `rg`, `--hidden`
   re-includes dot files and `--no-ignore` stops `.gitignore`-based skipping (omit them to keep skipping;
   add `--glob '!vendor/'` / `--glob '!*/'` to exclude instead), and with `grep` — which already walks
   vendor and hidden files — use `--exclude-dir=node_modules` (repeat it per directory). The new `glob`
   tool has **no** equivalent toggle: its built-in exclusion table always applies and a user `exclude`
   can only append to it.
- The `rg` / `grep` aliases (including the `is_regex=false` escape hatch, `glob`, and
  `max_results` / `maxResults`) → the same two commands. The old result caps become shell-side:
  `| head -n N` for the hit cap, and there is **no** per-line cut any more — the real commands
  print long lines whole.
- Anything that continued a capped search through `metadata.searchNextOffset` → re-run the command
  inside `exec` and page it with `| sed -n 'A,Bp'` (or `| tail -n +N`). When it is `exec`'s own
  output cap that bit you, its new tail hint names exactly those coordinates.
- Code that branched on `classifyFileToolResult().kind === "content-metadata"` still type-checks —
  the kind stays in the union — but no built-in produces it: the retired tools'
  `{ content, metadata }` result shape and the `metadataOf` reader are both gone.
- `GREP_MAX_RESULTS_HARD_CAP` (**200**) stays exported. The three search tools are gone, but a host
  that ships its own grep-like tool can still use this constant as the shared hit cap (ADR-023).

## 4. `allowRead` / `allowWrite` deleted (issue #1051)

The file tools' host-injected boundary predicates are **gone**. `createFileTools`
no longer accepts `allowRead` / `allowWrite`, and passing either one now throws a
`TypeError` (fail-loud — silently ignoring a predicate that a host believes is
enforcing a security boundary is worse than a hard error).

**Why they could not stay.** They could not install a path boundary:

- **`exec` bypasses them.** `exec` lives in the CLI assembly layer (`bin/tools.js`),
  outside the library (ADR-005 keeps "a tool that executes" out of the library), so a
  model reads and writes whatever `exec` reaches and neither predicate is consulted.
- **A symlink bypasses them too.** The library resolves paths with
  `path.resolve(root, value)` and does **not** `realpath`, so a predicate receives the
  symlink's own path, not its target: one symlink in the cwd pointing outside still
  reads an external file even when the predicate returns `true` for the link itself.

The library never enforced the boundary it appeared to expose. Per ADR-009 the cage
is the host's job, so the boundary moves to the host's runtime environment.

**What a host does instead.** There are **two separate boundaries**, each with its own
mechanism — they do **not** substitute for one another:

1. **Path boundary** (what `allowRead` / `allowWrite` used to pretend to be): constrain it
   only with the **runtime environment's filesystem view** — run the process in a
   **container** (or chroot / read-only mount / restricted cwd) whose filesystem view *is*
   the allowed set, or route file access through **your own file service** that does the
   containment in place of the direct file tools. **Merely not exposing `exec`, or adding an
   `exec` policy, does *not* restrict the paths the file tools read and write** — those tools
   still use `path.resolve(root, value)` (absolute paths, `..` and symlinks are all
   unaffected), so the path boundary is enforced *only* by the filesystem view above.
2. **Command-execution boundary:** not exposing `exec`, or gating it behind your own exec
   policy, closes the "model can execute arbitrary commands" bypass. This is a *different*
   concern from the path boundary: an exec policy stops command execution, not file-tool path
   escapes, and it cannot stand in for the filesystem view.

**Migration, item by item.**

- Delete `allowRead` / `allowWrite` from every `createFileTools({ … })` call —
  passing them now throws `TypeError`.
- Where a predicate used to return `false` to block a path, enforce that path with the
  **runtime environment's filesystem view** (container mount / read-only mount / restricted
  cwd / your own file service) — **not** with an `exec` policy, which governs command
  execution and does nothing to the file tools' paths. The tools no longer return a "denied →
  error result" for a blocked path — they simply never reject one — and a traversal no longer
  prints the "被宿主边界拒绝" exclusion-account line.

## 5. What does not change

- **Options —** no `runToolLoop` option, its key, type or default changes in this release; only the
  package-entry export list loses the five names above.
- **Defaults —** unchanged **except one**: `context.recallProtocol` now defaults to `"subagent"`
  (see §6); `maxRounds`, `stallDetection`, `finalGuardTimeoutMs` and the summarizer knobs are
  untouched.
- **Observer events —** no event renamed, removed or added.
- **Diagnostic fields —** unchanged.
- **On-disk formats —** unchanged; nothing new is written and nothing old is dropped.
- **Final payload —** unchanged.
- **CLI —** unaffected by the export drops: `bin/config.js` imports `../src/config/json-file.js` by
  module path, not through the package entry, so it keeps using `createJsonFileModelConfigProvider`
  regardless. Its **tool list** does change — see §3.

## 6. Verify on your side

- Grep your host for the five dropped names; each hit becomes either a `loadModelSlot` /
  `createProviderForSlot` call or a local read like §2.1–§2.4.
- If you import the package entry (`import { … } from "erix-agent"`), the five names are now
  `undefined` there — a runtime check like `typeof index.resolveApiKey === "function"` is the
  fastest way to see whether any call site still expects them.
- Grep your host for the retired tool names `searchText` / `rg` / `grep` — prompts, tool
  allow-lists, side-effect tables, and any local copy of `READONLY_INTERCEPT_TOOLS` — and migrate
  each hit per §3.

## 6. `recall_ask` switched to a sub-agent and became the default (issue #261202)

`recall_ask` (the tool that reads **folded** history out of the ledger) no longer sends the whole
requested round range in one request. It runs a **sub-agent** with two native tools — `grep`
(primary) and `slice` (fallback) — which greps the archived bodies, reads only what it hits, and
returns an answer plus `evidenceRefs`. The engine re-verifies every ref against the ledger
(sha256); the archive text never enters the main context.

**Why it had to change:** the old single-shot path put every round of the range into one request,
so any archive larger than the model window failed outright — on a 337k-token fixture the relay
answered `context_window_exceeded` with `at least 253953 input tokens`. That is a hard failure, not
a slow path.

**What changes for a host that already calls `recall_ask`:**

| | Before | After |
|---|---|---|
| provider requests per call | 1 | up to `maxToolCalls + 4` (default `6 + 4`) |
| `recallTimeoutMs` applies to | the single request | **each** request, not the whole recall |
| main-context tokens | the returned answer | the returned answer (unchanged) |
| archive larger than the window | `context_window_exceeded` | works, bounded by the tool budget |

Budget knobs (host-only, `config.folding.context`): `recallSubagentMaxToolCalls` (default `6`),
`recallSubagentBudgetTokens` (default `32000`, cumulative input), `recallSliceTokens`
(default `15000` per slice). `recallProtocol` is a closed enum —
`"subagent"` (default) or `"pointers"`; any other value (including the retired `"rolling"`) throws
at assembly instead of silently falling back.

**If you need the old behaviour**, set `config.folding.context.recallProtocol: "pointers"`. It is
kept byte-for-byte, but it still fails on archives larger than the model window — the new default
exists because that path is the broken one.

## 7. Tool part contract unified; assembly collapsed to one point (issue #1060)

Every tool factory now returns the **one** part shape, and assembling parts into an executable
surface happens in exactly **one** place.

The unified part contract:

```ts
type ToolPart = {
  definitions: ToolSchema[];
  executeTool(name, input, context): Promise<unknown>;   // positional arguments
};
```

A part that already accepted structured calls (`runToolLoop`'s `executeTool({ id, name, input,
context, signal })`) may keep doing so, but **the positional form must work** — that is the only
form the assembler uses.

**Breaking return-shape changes:**

| Factory | Before | After (0.35.0) |
|---|---|---|
| `buildSkillTools` | `{ tools, executeTool, errors }` | `{ definitions, executeTool, errors }` — `tools` renamed to `definitions`, no alias left |
| `createDelegateTool` | `{ definition, execute }` | `{ definitions, executeTool }` — `execute(input, context)` survives internally; `executeTool(name, input, context)` validates the name then forwards |

`createBuiltinRecallTools` and `createRecallAskTool` keep their structured entry **and** gained a
positional entry, so they are now valid parts too. `createFileTools` and `createBuiltinNotesTools`
were unchanged (they already accepted both forms). `createCliTools` additionally gained a
`definitions` field (identical to its existing `tools`) so the whole CLI surface is itself a part.

**New, and the only assembly point:** `assembleToolSurface({ parts })` (exported from
`erix-agent/tools` and re-exported from `bin/tools.js`). It collects `definitions` from each part,
lets the **first writer win** on a duplicate name (recording a `{ name, error }` entry rather than
silently overwriting), builds `executors` that call `part.executeTool(name, input, context)`, and
returns `{ definitions, executeTool, executors, errors }` with `executeTool` built on
`createToolRegistry` — so input validation and the `Unknown tool: <name>` text match what the library
did before. Empty `parts` returns an empty surface (it does not throw). A part whose `executeTool` is
missing or not a function contributes **no** definitions (one `errors` entry for the whole part), and
a definition whose `name` is not a non-empty string is skipped with an entry of its own — the surface
never shows the model a tool it cannot run. Hosts that kept the old **throwing** behavior for an
unregistered name (`未知工具：${name}`, the CLI and REPL) get `createCliExecuteTool(surface)` from
`bin/tools.js` and reuse it; the library surface itself still returns the `Unknown tool:` text.

If you assembled tools by hand before (the CLI's `combineTools`, the REPL's `buildExecuteTool`, or
`examples/pi-extension`'s `createInnerTools`), replace that hand-merge with one
`assembleToolSurface({ parts: [...] })` call. **Factories stay multiple** — they take different
constructor arguments — only the *assembly* is unified.

