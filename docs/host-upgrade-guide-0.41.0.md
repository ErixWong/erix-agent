<!-- doc-version: 0.41.0 -->
# Host upgrade guide: 0.41.0
> Chinese version: [host-upgrade-guide-0.41.0_cn.md](host-upgrade-guide-0.41.0_cn.md).

> Scope: the 0.41.0 cut (issue #1250, store v2 phase 1-b). **Breaking:** one `config.run` leaf, one
> recovery event and one sidecar file are **deleted** — not deprecated, not renamed, not relocated.
> Nothing replaces them. Per `docs/maintenance-policy.md` a 0.x breaking change ships in a minor with
> this guide. An already-running process is not migrated in place.

## 1. Read this first

| If you … | then in 0.41.0 |
|---|---|
| pass `partialPersistence` (flat) or `config.run.partialPersistence` | both spellings are a **startup throw**, never a silent ignore. Flat: `TypeError: unknown runToolLoop option: "partialPersistence"` — the short verdict, with **no** `its canonical home is …` tail (the gate can no longer name a home, because the leaf is gone). Nested: `TypeError: unknown config.run option: "partialPersistence" (accepted: …)` — the unknown-leaf gate, which lists the leaves `run` still accepts. **Delete the option**; there is no replacement key |
| relied on the half-written assistant text surviving a crash | it no longer does. The interrupted round's text is **regenerated** on resume (one extra model round for that round). The crash **site** is still reconstructed from the ledger — unfinished `tool_use` blocks plus `tool-result-unledgered` rows — so **no tool side effect is re-run** |
| read partial text on screen after an abort | nothing changes: `error.finalText` is the text and was already the only guaranteed channel; `termination.partial` is a boolean flag (not text), also unchanged |
| parse `<runId>.recovery.jsonl` yourself | `.partial.jsonl` is **no longer written**: stop tailing it. `listRecoveryRows` now returns one file's lines in **append order** (there is no "event lines first, then the slot line" merge any more) |
| have ledgers written by an older engine | a residual `partial-text` row is handed back like any unknown `recoveryEvent` and **not recognized** — nothing throws, no compatibility shim, no migration. A leftover `<runId>.partial.jsonl` file is simply never read; delete it whenever you like |
| use `runId`s ending in `.partial` | unchanged from 0.40.1: `.partial` is still a reserved sidecar suffix, so such an id still gets the hashed name (`run-h-…`, issue #1232). That reservation stays **because old files exist**, not because the engine writes them |
| asserted the old verdict text in your own tests | drop `partialPersistence requires stream: true` (the verdict is gone: nothing requires `stream` any more) and the home-naming flat verdict for this key |

## 2. What was deleted

**One option leaf.** `config.run.partialPersistence` (`{ intervalMs, minBytes? }`, default `false`)
carried the interval-throttled persistence of streamed assistant text. It is removed from
`CONFIG_NAMESPACE_SCHEMA.run`, from the value rules and from the config binding table — the config
plane is **39 leaves / 7 groups** (was 40).

**One recovery event.** `recoveryEvent: "partial-text"` (`RECOVERY_EVENT_PARTIAL_TEXT`) is gone from
`RECOVERY_EVENTS`, so recovery rows carry exactly two events: `tool-executed` and
`tool-result-unledgered`. Its builder and readers (`buildPartialTextRecoveryRow`,
`readPartialTextRecoveryRounds`, `readPartialTextRecoveryRow`, `partialTextEventDiscriminator`) are
deleted from `src/store/recovery-rows.js`.

**One sidecar file and its slot machinery.** `<runId>.partial.jsonl` (`partialSlotPath` in
`src/store/file.js`) is no longer derived or written, and with it the whole "slot" implementation
that issue #827 needed: the atomic whole-file rewrite, the cross-round pruning, the
"older round must not evict the live one" guard, the `(size, mtimeMs)` re-merge under writer
contention, and the recovery-dedup cache invalidation that rewrite required. `listRecoveryRows`
reads one file, `clearRecoveryRows` removes one file.

**Internal plumbing.** The provider runner no longer calls `ctx.onPartialDelta` /
`ctx.onPartialAttemptEnd`, and the orchestrator no longer schedules the interval timer, the
`minBytes` threshold check or the in-flight write barrier. These were engine-internal context hooks,
not host ports: no host could register them.

**What is deliberately untouched.** `partialRound` (a field of the abort/termination report),
`termination.partial`, the `partial` fields of tool results and `partialArgs` are **different
names for different things** and keep working — they are not part of this channel.

## 3. Semantics that stayed put

- **Dedup on recovery rows is not relaxed.** Same event key + same payload → `appendRecoveryRow`
  returns `false`; same key + different payload → `TranscriptDedupConflictError` (a rejection, not an
  overwrite).
- `tool-executed` / `tool-result-unledgered` rows are still **append-only, never rewritten**, and are
  cleared **only at run start** by `clearRecoveryRows`.
- The three store methods (`appendRecoveryRow` / `listRecoveryRows` / `clearRecoveryRows`) are still
  optional capabilities, and absence vs. failure still mean different things.
- Resume still refuses to re-run a tool that has `tool-executed` positive evidence, and still repairs
  an orphan round's ledger row (`#1237`).

## 4. Migration, in order

1. `grep -rn "partialPersistence" <your host>` and delete every site. Do not translate the key: the
   nearest thing to a replacement is **"nothing"**, because the guarantee it bought (do not
   regenerate that text) is no longer offered.
2. Delete the option from every config / adapter / JSON fixture. Boot once with the option **still
   present** and require the throw: the flat spelling must give
   `unknown runToolLoop option: "partialPersistence"` (short text, no home tail), and
   `config.run.partialPersistence` must give
   `unknown config.run option: "partialPersistence" (accepted: …)`. A silent no-op here would mean your
   config layer swallows unknown leaves before the engine sees them.
3. If you tail or mirror the store's files, drop `.partial.jsonl` from the watcher and drop the
   `recoveryEvent === "partial-text"` branch of your parser. If you relied on the merge order of
   `listRecoveryRows`, re-read it: it is now the file's own append order.
4. If a crashed round's regeneration is expensive for you (long streaming answers, expensive tools
   *without* positive evidence), that cost is now yours to accept or to cover at the host level (for
   example re-queueing with your own cached text) — the engine no longer stores it.

## 5. Why this is safe to delete

The option defaulted to `false`, and the host that asked for it measured its own crash-requeue rate
and left it off. Half-written text was **best effort** by construction (a commit needed a `minBytes`
delta *and* the interval timer; neither an abort nor a dying attempt forced a flush), so a host could
never plan around it; and the guaranteed channel for the same text (`error.finalText`) already
existed. What the ledger does carry — which tools ran, which results never reached the message
ledger — is untouched, which is why deleting the text slot does not re-run side effects.
