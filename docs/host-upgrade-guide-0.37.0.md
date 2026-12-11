<!-- doc-version: 0.37.0 -->
# Host upgrade guide: 0.37.0
> Chinese version: [host-upgrade-guide-0.37.0_cn.md](host-upgrade-guide-0.37.0_cn.md).

> Scope: the 0.37.0 version cut. **Nothing is removed, renamed or re-defaulted.** What it adds is one
> missing **disk** surface for facts the engine already computed (#1081), one function the contract
> already required the host to have (#1073), and a documented limit on `KitError`'s options object
> (#1081 review). An already-running process is not migrated in place.

## 1. Read this first

| If you … | then in 0.37.0 |
|---|---|
| attribute a finished run from `<runId>.state.json` | a failed terminal now carries `errorCode` / `rootErrorCode` / `details` under `deterministic.termination` (§2.1) — no more scraping `agent.log` |
| read raw rows through `loadRawRows()` and need the cancellation projection | `projectCancelledRows` is now exported from the package root (§2.2) |
| construct `KitError` and pass `details` in the options object | it has always been **silently dropped**; assign it instead (§2.3) |
| inject your own `summarizer` / strategy and expect your `details` to be persisted | they never are, and 0.37.0 states it explicitly (§2.1) |

## 2. What this release adds

### 2.1 Failure facts on disk (#1081)

`<runId>.state.json`'s `deterministic.termination` used to carry `{reason}` only, so a host that needed
"why did this run die" after the process exited had to parse the log. The failure path now makes a
**second, best-effort write** that adds three keys — each present **only when the fact exists** (never
`null`, never `false` as a stand-in):

| Key | Value |
|---|---|
| `errorCode` | `error.code` — the same value the thrown `termination.errorCode` carries |
| `rootErrorCode` | `error.errorCode`; **absent** unless it is a non-empty string (`"unknown"` is a legal value) |
| `details` | **only the engine's own whitelisted keys** — `kind` / `droppedMessages` / `droppedRounds` / `attempts` / `budgetExhausted` / `budgetMs` / `spentMs` / `timeoutMs` / `perCallTimeoutMs` / `instanceTimeoutMs` / `round` / `seq` / `tokens` / `bytes` / `transactionSize` / `oversized` / `maxChunkBytes` / `maxChunkTokens` / `chunkIndex` / `calls` / `deadlineMs` / `remainingMs`; values must be finite numbers, strings or booleans, everything else is dropped key-by-key |

Four disciplines, all of them load-bearing:

- **Only when `reason === "failed"`.** Success and `aborted` keep the byte-for-byte `{reason}` shape.
- **No fact, no key.** An absent value produces no key at all.
- **Best-effort.** A failed second write is silently dropped: the terminal reason never changes because
  of it (a `failed` run does not become `persistence_failed`).
- **Intermediate state is possible.** A run killed between the early write and the enrichment leaves
  `reason` without `errorCode`; that absence means *"this write did not make it"*, never *"this failure
  had no root cause"*.

Two boundaries worth knowing:

- A **host-authored** `details` is never projected onto disk. The whitelist alone would not be enough —
  the projection also requires the error to be engine-owned (`detailsOwnedByEngine`), so a host error
  that happens to carry whitelisted key names lands nothing.
- After a resume the new snapshot rebuilds `termination` from scratch (`{reason}`), so a previous
  segment's enrichment never leaks into the new run's disk shape.

### 2.2 `projectCancelledRows` from the package root (#1073)

The retraction contract (clause 5) has always required a host that reads raw rows through
`loadRawRows()` to project the cancellation markers itself. Until now the package only handed out
`CANCEL_ROW_KIND`, so a host could recognise a marker row but not project it away — and re-implementing
the marker semantics host-side is a second definition of the same rule.

The export consumes the **effective** `kind: "cancel"` markers (those whose `targetKey` is a non-empty
string; a marker with no usable `targetKey` is left alone), sets `cancelled: true` on the rows they
name, and returns the input **by the same reference** when no effective marker exists.

It is **not** a substitute for `load()`: `load()` also folds message rows into logical messages. A host
that needs a `load()`-equivalent view must run that fold as well; the package ships no combined helper.

### 2.3 `KitError`'s options object: five keys, not six (#1081 review)

`new KitError(code, message, opts)` reads `retryable` / `status` / `phase` / `elapsedMs` / `cause`.
Anything else — `details` in particular — has always been **silently dropped** by the constructor, so a
`details` handed in there never reached `error.details`. 0.37.0 removes the one in-tree call that relied
on it and states the rule in the contract.

Attach extra facts by assignment:

```js
const error = new KitError("my_code", "…", { retryable: false });
error.details = { kind: "…" };          // or Object.assign(error, { details: {…} })
```

The constructor's behaviour is unchanged — this is documentation plus a dead argument removed.

## 3. What does not change

- **Defaults —** untouched: `context.summarizerBudgetMs` stays `30 000`, the summarizer's own default
  stays 30 s, and every other option keeps its key, type and default.
- **Failure semantics —** a failing summarizer is still a **terminal** error (#661): no retry except
  over-window input shrinking, no degrade, no swallowed error; `termination.reason` / `errorCode` keep
  their values.
- **The thrown error object —** unchanged. `termination.errorCode`, `error.errorCode`,
  `details.kind` / `unpersisted` / the budget facts all keep their 0.36.0 meaning; the new keys exist
  only on **disk**.
- **Observer events / final payload —** nothing renamed, nothing removed, no new event, no new payload key.
- **On-disk formats —** `<runId>.jsonl`, `.recovery.jsonl`, `.partial.jsonl`, `.state.json` and
  `.status.json` are written as in 0.36.0, except the three additive keys in §2.1.

## 4. Verify on your side

- Force a summarizer timeout, then read `<runId>.state.json`: `deterministic.termination` should carry
  `errorCode` / `rootErrorCode` / `details.budgetMs`, and `details.timeoutMs` should be ≤
  `details.perCallTimeoutMs`.
- Assert that a **non-timeout** failure (e.g. an upstream 503) also carries `errorCode` while `details`
  may be absent — the three keys are per-fact, not per-failure.
- If you attribute runs from disk, keep reading `termination.reason` as the primary field and treat
  `errorCode` as an enrichment: an intermediate state (killed between writes) legitimately has none.
- There are no gates to run: `npm test` is this repository's only automated criterion (`check:*` scripts
  and the CI workflow were deleted in #961 / #967).
