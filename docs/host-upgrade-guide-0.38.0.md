<!-- doc-version: 0.38.0 -->
# Host upgrade guide: 0.38.0
> Chinese version: [host-upgrade-guide-0.38.0_cn.md](host-upgrade-guide-0.38.0_cn.md).

> Scope: the 0.38.0 version cut. **Three things break** (§2): the deferred-loading tool is renamed and
> re-keyed, `exposure: "auto"` is judged by schema tokens instead of tool count, and a skill scene id
> that collides with a built-in scene now fails assembly instead of being skipped. Everything else is
> additive: scenes, a store, a surface, a catalog section, and a per-round tool surface. A host that
> mounts no deferred tool and registers no skill scene is unaffected by §2.1–§2.3 and can read §3.

## 1. Read this first

| If you … | then in 0.38.0 |
|---|---|
| mounted the `tool_search` tool | it is now `scene_tools({ scene })` and takes scene ids, not a query (§2.1) |
| relied on "more than 3 tools ⇒ deferred" | the rule is `> 2,000 schema tokens`; small skills are now declared directly (§2.2) |
| have a skill whose directory name (or `skill.id`) equals `cli` / `notes` / `mcp` / `scene_tools` | assembly throws and names it; rename the skill (§2.3) |
| pass `tools` as an array | unchanged; passing a **function** is new and makes the surface per-round (§3.1) |
| want an agent to see only a few skills | `buildSkillTools({ perSkillScenes: true })` returns one scene per skill (§3.2) |
| mount nothing at all | unchanged: `runToolLoop` still starts with `tools = []` |

## 2. What breaks

### 2.1 `tool_search` → `scene_tools` (#1099)

The old tool ranked tool metadata by keyword. On a real run the model asked for
`mean standard deviation statistics` in English while the tool description said `总体标准差` in Chinese:
**one of five tools matched**, and the run spent an extra round re-searching in Chinese. The scene
catalog already carries the ids and the summaries, so the tool now takes an id:

```js
// before
tool_search({ query: "standard deviation", limit: 8 })
// after
scene_tools({ scene: "stats" })          // or scene: ["stats", "strings"]
```

Exports: `createToolSearchTool` → `createSceneToolsTool`, `TOOL_SEARCH_DEFINITION` →
`SCENE_TOOLS_DEFINITION`, `searchDeferred` → **removed** (`compactSignature` stays). A miss lists the
loadable ids instead of returning an empty list; a single scene larger than 40 tools is refused with
"split this scene".

Measured on the same task: 4 load calls → 1, 7 rounds → 4, 47,101 → 23,372 input tokens.

### 2.2 `exposure: "auto"` is judged by schema tokens (#1103)

One round costs ≈6,000 input tokens (the whole context is re-sent), so deferring a scene only pays when
it is big or never used. The threshold moved from "more than 3 tools" to
`estimateToolDefinitionTokens(tools) > 2,000`:

| scene | tools | tokens | before | after |
|---|---|---|---|---|
| `getTime` | 1 | 49 | direct | direct |
| `todo` | 4 | 254 | **deferred** | **direct** |
| `notes` | 4 | 940 | deferred | direct |
| `file tools` | 6 | 2,860 | deferred | deferred |

**Consequence:** with today's skills, `auto` no longer defers anything. A skill that wants lazy loading
must say so: `exposure: "deferred"` on each tool in its manifest (that override has always existed and
still wins over the policy). Explicit `"direct"` / `"deferred"` are untouched.

### 2.3 A colliding skill scene id fails assembly (#1105)

A skill whose scene id equals `cli`, `notes`, `mcp`, `scene_tools` or another skill's id used to be
skipped with a warning. That produced a REPL `/skills` listing tools that were never registered, and a
process running with a silently incomplete surface. It now throws during assembly:

```
技能场景 id 与内置场景冲突：mcp（改掉那个技能目录名或 skill.id，内置 id 保留）
```

A **tool-name** collision (a skill tool named `readFile`) is a different thing and still skips the whole
skill with a warning (#65) — that one is about which implementation wins on one surface, not about two
entries with the same id in a registry.

## 3. What this release adds

### 3.1 Scenes, a store, a surface, a catalog (#1091, #1093, #1095)

```js
const store = createSceneStore();
store.register(createScene({ id: "fs", summary: "读写文件与目录", tools: [...] }));
const surface = createSceneSurface({ store, selected: ["fs", "todo"], loadState });
runToolLoop({
  tools: () => surface.tools(),              // a function ⇒ recomputed every round
  systemCatalog: () => surface.catalog(),    // appended after the fixed system prompt
  executeTool,
});
```

- `createScene({ id, summary, tools })` — the only name-dispatch point; `execute` is required (missing
  it throws), ids and names are validated, `exposure` / `replay` are checked.
- `createSceneStore()` — `register` / `list` / `get` / `resolve`; **no** load state, **no** persistence,
  no knowledge of where a scene came from. Duplicate id ⇒ `TypeError`.
- `createSceneSurface({ store, selected, loadState })` — resolves `store` on **every call**, so a scene
  registered after construction is visible; a `selected` id that is not registered throws at construction.
- `renderSceneCatalog(scenes)` — only scenes that still have unloaded deferred tools, 4,096-character
  budget, whole lines dropped (never a partial line), `undefined` when there is nothing to list.

### 3.2 One scene per skill (#1097)

`buildSkillTools({ perSkillScenes: true, exposure: "auto" })` returns `{ scenes, errors }`, one scene per
skill with `id` = the skill id. Not passing `perSkillScenes` keeps the single `skills` scene byte for
byte, so existing hosts are unaffected.

## 4. What does not change

- `runToolLoop` still mounts **nothing**: `tools` defaults to `[]`.
- The tool-part contract `{ definitions, executeTool(name, input, context) }` and the single assembly
  point `assembleToolSurface({ parts, loaded })` are unchanged; `parts` may now also carry `id` /
  `summary` to appear in `scenes`.
- No npm dependencies, pure ESM, Node ≥ 22.5 (unchanged).
- The CLI's default tool set is unchanged in name and order (`cli-golden.json` is byte-identical through
  §2.2 and §2.3; §2.1's rename shows up only where `tool_search` was mounted).

## 5. Verify on your side

1. `npm test` in this repository: 4,150 tests, 4,137 pass, 0 fail, 13 skipped.
2. If you mount deferred tools: one real run with a scene that has > 2,000 tokens of schema, and assert
   the model calls `scene_tools` once and the next round declares the whole scene.
3. `npm run soak:lazy -- --yes` in this repository runs exactly that against the configured provider
   (≈30k input tokens; `--yes` is required, without it the script only prints the plan).
