<!-- doc-version: 0.36.0 -->
# Host upgrade guide: 0.36.0
> Chinese version: [host-upgrade-guide-0.36.0_cn.md](host-upgrade-guide-0.36.0_cn.md).

> Scope: the 0.36.0 version cut. **Nothing is removed, renamed or re-defaulted in this release.** What it adds
> is the arithmetic behind a summarizer timeout: the engine already computed those numbers, but only a
> sentence carried them, so a host had to scrape `fold summarizer timed out after 12411ms` — a number that is
> the *remaining* fold deadline, not the timeout the host configured. Two hosts read it as their own setting
> in the same hour, retried with `resume`, and burned a run each. An already-running process is not migrated
> in place.

## 1. Read this first

| If you … | then in 0.36.0 |
|---|---|
| parse `error.message` for `timed out after <n>ms` | stop parsing: read `error.details` (§2.1). The number in the sentence is what was left of the fold deadline, not your configured timeout |
| read a `summarizer_failed` timeout as "my timeout setting is wrong" | compare `details.timeoutMs` with `details.perCallTimeoutMs` / `details.budgetMs` (§2.2) — "budget ran out" and "the model was slow" are two different diagnoses |
| look up the root cause through `termination.errorCode` | the terminal field carries the **wrapper** code (`summarizer_failed`); the root cause is `error.errorCode` (§2.3) |
| inject your own `summarizer` through `capabilities.ports.strategy` | `timeoutMs` / `instanceTimeoutMs` are stamped by the built-in summarizer only (§2.4): read them as absent, never as equal to `perCallTimeoutMs` |
| only ever see short folds | the facts are the same on the chunked rolling path, and `spentMs` includes the over-window retry (§2.5) |

## 2. What this release adds

### 2.1 Five budget facts on `summarizer_failed` (#1074)

`error.details` on a terminal `summarizer_failed` now carries the fold's budget accounting. Every key is
**optional and omitted when the fact does not exist** — no key is ever present with a guessed value:

| Key | Meaning | Who produces it |
|---|---|---|
| `budgetMs` | the whole-fold deadline (`context.summarizerBudgetMs` after resolution) | the engine, on **every** `summarizer_failed` that had a deadline |
| `spentMs` | milliseconds from the moment that deadline was established to the failure — **including** time burned by an over-window retry | the engine, same condition |
| `timeoutMs` | the timeout **actually in force for that call**, i.e. after `min(perCall, instance cap)` / `perCall ?? instance default` was resolved | the built-in summarizer stamps it on the error |
| `perCallTimeoutMs` | what the caller handed down from the remaining budget | the built-in summarizer when it stamps; otherwise the engine's own record of what it sent |
| `instanceTimeoutMs` | the instance default (30 s) or the cap the host configured | the built-in summarizer stamps it on the error |

`details.kind` (`timeout`), `error.errorCode` (root-cause code, e.g. `summarizer_timeout`) and
`error.details.unpersisted` keep their existing meanings; the new keys are additive.

### 2.2 Reading the three numbers

The resolution rule has three branches, and the numbers identify which one applied — no enum to keep in sync:

| Shape | What happened | What to do |
|---|---|---|
| `timeoutMs === perCallTimeoutMs` | the call got what was left of the fold deadline | raise `context.summarizerBudgetMs`, or make the fold smaller |
| `timeoutMs < perCallTimeoutMs` | the instance cap clamped it (only possible when the host passed `summarizerTimeoutMs`) | the cap is the binding constraint; raising the budget alone will not help |
| `perCallTimeoutMs` absent | the fold had no deadline and the instance default applied | give the fold a deadline if you expected one |

### 2.3 Wrapper code vs root-cause code

Two fields named `errorCode` exist, and whether they agree depends on whether the error was wrapped.
`termination.errorCode` is `error.code` verbatim: for a compaction failure that is the **wrapper**
(`summarizer_failed`), while for an unwrapped error such as `rate_limited` it **is** the root cause.
`error.errorCode` is always the root cause's own `code` (`summarizer_timeout`,
`summarizer_empty_summary`, `unknown` …). So `termination.errorCode === error.errorCode` is a legal
state, not a duplicate. 0.36.0 states this layering explicitly because a host that looked up its
root-cause classification through the terminal field concluded the classification had been lost.
**No name changed** — renaming `errorCode` would be breaking for every host that branches on
`summarizer_failed`.

### 2.4 A host-injected summarizer stamps nothing

`timeoutMs` and `instanceTimeoutMs` are produced where the effective value is known — inside the built-in
summarizer. When you inject your own `summarizer`, nothing stamps them, so **those two keys are absent**.
`perCallTimeoutMs` is different: the engine always records the value it handed down, so that key survives.
A missing `timeoutMs` therefore means "the effective timeout is unknown" — it never means "it equals
`perCallTimeoutMs`", and the engine never substitutes one for the other.

### 2.5 Both fold paths, and the retry is included

The facts are produced on the non-chunked path and on the chunked rolling path (the default once the folded
payload is over the input bound — the case most likely to time out on a real run). `spentMs` runs from the
fold deadline's start, so a failure on the over-window retry reports the time burned by both attempts, not
just the second one.

## 3. What does not change

- **Defaults —** unchanged: `context.summarizerBudgetMs` stays `30000`, the built-in summarizer's own default
  stays 30 s, and every other option keeps its key, type and default.
- **Failure semantics —** a failing summarizer is still a **terminal** error (#661): no retry for anything
  but over-window input shrinking, no degrade to a mechanical fold, no swallowed error.
  `termination.reason` is still `failed` and `termination.errorCode` is still `summarizer_failed`.
- **Existing diagnostic fields —** `details.kind`, `error.errorCode`, `details.unpersisted`,
  `details.droppedMessages`, `details.droppedRounds`, `details.attempts` and `details.budgetExhausted` keep
  their meanings and their "no value, no key" shape.
- **Observer events / final payload —** nothing renamed, nothing removed, no new event.
- **On-disk formats —** unchanged: `<runId>.jsonl`, `.recovery.jsonl`, `.partial.jsonl`, `.state.json` and
  `.status.json` are written exactly as in 0.35.0.

## 4. Verify on your side

- Force one timeout with a tiny `context.summarizerBudgetMs` and assert `details.budgetMs` equals the value
  you configured and `details.spentMs` is a number — that pair is what tells you "the deadline is the
  problem" instead of "the model is slow".
- Assert that a **non-timeout** `summarizer_failed` (e.g. an upstream 503) also carries `budgetMs` /
  `spentMs`, and that `"timeoutMs" in details === false` for it — those are the fold-level facts, not the
  single-call ones.
- If you inject your own summarizer, assert `"timeoutMs" in details === false` on its failures and keep
  reading `perCallTimeoutMs` only as "what the engine asked for".
- There are no gates to run: `npm test` is this repository's only automated criterion (the `check:*` scripts
  and the CI workflow were deleted in #961 / #967).
