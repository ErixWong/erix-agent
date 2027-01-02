# ADR-005: Three Layers of the Tool System—Contract in the Library, Execution in the Caller, Reference Implementations via a Subpath

> **Status (2026-10-29) — retired spelling in the body.** This document records a decision **as it was
> made**. It was written in the flat-spelling era (≤ 0.27 — and **0.27 was never released**), so the
> option names in its body are the flat spellings the name gate now rejects (`timeoutMs`,
> `toolResultTtl`, `initialMessages`, …). The spelling in force today is the `config.*` path for the
> same knob; the authoritative table is in `docs/host-consumer-contract.md`. The body below is left
> **verbatim on purpose** — rewriting a decision record into today's spelling would forge history.

> Chinese version: [005-tool-system_cn.md](005-tool-system_cn.md)

- Status: Decided (2026-08-29)
- Background: The most difficult issue. Two constraints pull in opposite directions:
  - app_container's red line: "The LLM only sends tool-call requests; trusted code validates the whitelist and forwards them,
    and the LLM has no direct execution surface"—**the library must never include tools that execute things**.
  - But having no built-ins means every project rewrites readFile/rg/tree and the path jail—and this
    **logic itself** is generic.

## Decision: Three-layer separation

### Layer One: Tool contract (core package, zero tools)

- Specify `ToolSchema` (JSON Schema inputs); **protocol serialization is handled by the adapter**
  (OpenAI `tools[].function` ⇄ Anthropic `tools[].input_schema`; callers write it only once).
- The `executeTool({ id, name, input, context, signal })` callback is the
  loop's only execution entry point; the implementation always belongs to the
  caller.
- `onToolResult` hook: the post-processing point before results are fed back to the LLM (truncation/redaction/scanning);
  project policies (such as app_container's secret recheck) attach here; the library provides the mounting point, not the rules.

### Layer Two: Optional tool library (`erix-agent/tools` subpath export, v0.2)

It is not part of the main export; it is available only through an explicit `import … from "erix-agent/tools"`. Three parts:

1. **`createJail({ root, writable = [], maskedPaths = [] })`**—path-jail helper.
   **Withdrawn (2026-09; see the ADR-009 revision below):** this reference
   implementation is no longer shipped.
   After resolution the path must still be inside root (an out-of-bounds path throws), writes are limited to writable subtrees, and maskedPaths cannot be read.
   This is pure logic needed by both projects and is worth sharing because it is unrelated to "what to execute".
2. **Reference filesystem tools** (readFile/rg/tree/writeFile/edit)—built on the jail,
   suitable for direct use in scripts/prototypes/low-risk scenarios; production scenarios may copy or replace them.
   **Amended (2026-12-03, issues #1050/#1051): the reference set is now `readFile` / `tree` / `edit` /
   `writeFile` / `glob` / `sqlite_query`.** `rg` and `searchText` are deleted (a subset of `grep`/`rg`
   is silently wrong — ADR-023); `glob` (`fs.globSync`) and `sqlite_query` (`node:sqlite`, Node ≥ 22.5)
   are new. Standard commands are not reimplemented in the library: see ADR-023.
   **Amended (2026-10, issue #184): the jail base is gone.** These tools are back in the library
   (`src/tools/file-tools.js`, exported as `createFileTools` on `erix-agent/tools`) but built on
   **host-injected `allowRead`/`allowWrite` predicates**; the library ships no jail default and no
   boundary error type (see ADR-009 rev. 2026-10). The CLI is itself a consumer of them.
   **Amended (2026-12-03, issue #1051): the `allowRead`/`allowWrite` predicates above are deleted** —
   they could not install a real boundary (`exec` lives in the CLI assembly layer and bypasses the
   library; a symlink in the cwd still reads an external file). The boundary is now the host's runtime
   environment's **filesystem view**'s job (container / chroot / read-only mount; an `exec` policy stops
   command execution only, ADR-009); passing either option to `createFileTools`
   throws a `TypeError`.
   **Amended (2026-10, issue #191): `edit` joins this set** as the **second write tool** —
   `{path, edits}`, byte-exact matching, each `oldText` must match exactly once, every edit matched
   against the **original** content, and 0-hit / multi-hit / out-of-bounds / no-change are error
   results rather than throws. Being a write tool, it also moves the judge's default
   `writeToolNames` to `["writeFile", "edit"]` (single source of truth:
   `DEFAULT_WRITE_TOOL_NAMES` in `src/reflection/judge.js`); hosts that pass `writeToolNames`
   explicitly are unaffected.
3. **`recall` tool** (explicitly requested as built-in)—built on TranscriptStore:

```
recall({ fromRound?, toRound?, pattern? }) → excerpts of original text from folded rounds
```

Summaries uniformly say "the early N rounds have been folded; use recall(fromRound: X, toRound: Y) to retrieve them".
**Folding thereby changes from lossy to nearly lossless**—this is the library's core increment over the two predecessors,
and also why recall must be built in: it and the compaction strategy are two sides of the same coin; separating them breaks the link.

> **(2027-01-02, issue #1333)** This entry's `recall` tool was retired by issue #36; what stands in its place today is **a different mechanism**, not a revival of this one — see the revision note in ADR-016.

### Layer Three: Never part of the library

Whitelist validation policy, container exec, network tools, and business tools (document retrieval/notes/embedding…).
These carry the project's security model and business semantics; sharing them would leak the abstraction.

## Rationale

- "Shared contract, private execution" satisfies both the security red line and the deduplication request:
  touwaka's toolManager and app_container's tools.js only need to convert their schema to the standard format;
  the execution body does not change at all.
- A subpath export makes "use the reference implementation" an explicit choice rather than the default, increasing the cost of misuse.
- recall depends on the store interface rather than a concrete implementation: a memory store can also recall (for an in-process task),
  while a file store is naturally persistent.

## Consequences

- Project-side migration work = schema format conversion + (optionally) switching to `createJail`.
- The reference implementation's quality boundary must be stated in the documentation: "reference-grade, use with caution in production; build your own execution layer for serious scenarios".
- If a third consumer later needs a new protocol (Gemini), only the first-layer adapter changes; layers two and three are unaffected.

## Amendment (issue #1060): Tool part contract and a single assembly point

This amends the layer-two shape described above without changing the three-layer decision itself.

**The tool part contract (one shape, two fields, positional call).** Every factory in layer two
now returns exactly:

```ts
type ToolPart = {
  definitions: ToolSchema[];
  executeTool(name, input, context): Promise<unknown>;   // positional
};
```

A part may keep accepting structured calls, but the **positional** form must work — it is the only
form assembly uses.

**Assembly is one place, factories stay many.** Assembling parts into an executable surface happens
only in `assembleToolSurface({ parts })` (`src/tools/surface.js`, exported from `erix-agent/tools`
and re-exported from `bin/tools.js`). It first-writer-wins on duplicate names (recording an
`errors` entry rather than silently overwriting) and builds `executeTool` on `createToolRegistry`,
so validation and the `Unknown tool:` text are uniform. **A part that cannot execute contributes
nothing**: a part whose `executeTool` is missing or not a function has its definitions skipped whole
(one `errors` entry, `"part 缺少 executeTool，整份跳过"`), and a definition whose `name` is not a
non-empty string is skipped on its own — a tool the model can see but never run is worse than an
absent one. **The factories remain multiple** —
`createFileTools`, `createBuiltinNotesTools`, `createBuiltinRecallTools`, `createRecallAskTool`,
`createDelegateTool`, `buildSkillTools`, `createCliTools` — because each takes different
constructor arguments. What was collapsed from four copies to one is the *assembly*, not the
construction. The former hand-merges (`bin/cli.js`'s `combineTools`, `bin/repl.js`'s
`buildExecuteTool`, `examples/pi-extension`'s `createInnerTools`) are gone.


---

## Revision note (2026-12-13, issue #1095) — reference implementations frozen, scene store as the allocation layer

This note does **not** change the decision recorded above; it logs two consequences that arrived later.

1. The reference tool implementations behind the `erix-agent/tools` subpath are **frozen**: bug fixes only,
   no new tools. A new tool is the host's own `createScene(...)`, registered into the store. This keeps this
   ADR's second layer ("reference implementations via a subpath") from drifting into a second contract the
   library must maintain — the subpath stays optional, and the library's contract surface stays at the
   factory / assembly layer.
2. A **scene store as an allocation layer** (`createSceneStore` / `createSceneSurface`, documented in
   `docs/host-consumer-contract.md`): "which scenes does this agent get" moved out of the CLI's hardcoded
   parts list into a host-owned store. It allocates only — no load state, no persistence, no tool-origin
   knowledge. It sits **one layer above** `assembleToolSurface` (the single assembly point this ADR fixed)
   and reuses it unchanged, so it does not weaken "assembly collapsed to one place". `runToolLoop`'s `tools`
   default stays `[]`.
