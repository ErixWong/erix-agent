# Upgrade guide: 0.44.0 (breaking) — mechanical fold text is deleted; folds are LLM-only and host strategies must self-report their body

> Version number is a **candidate** pending user confirmation (`package.json` still reads `0.40.1`). Issue #1289 (parent of the mechanical-fold retirement started in #1284 / 261130-02 / 261201-07).

## What changed

Mechanical folding — the engine writing a **stand-in** body (`summarizeFoldedPayload` and its family) when no summariser text was available — is **deleted from the product path**. Folding text is now produced **only** by the LLM summariser (`src/compact/fold-llm.js`) or **self-reported** by a host-supplied strategy. Three engine fallbacks were turned fail-closed:

| was | is (from #1289) |
| --- | --- |
| `fold-llm` emitted a mechanical per-fold **increment** (`mechanicalSummaryText` / `increment` / `incrementOrigin`) on top of the summary | the mechanical increment is gone; a plain fold carries **only** what the summariser wrote (`strategyFoldSummary.text`, `origin: semantic`) and writes **no** `increment` (the cumulative body is never faked as a per-fold one). On a split-round fold the `increment` is that fold's own LLM split body (`origin: semantic`), never the cumulative summary |
| the orchestrator's strategy fallback **computed** a mechanical body in place when a host strategy folded but reported nothing | it now **throws** — a host strategy that folds **must** self-report `foldSummary.text` (or the legacy `foldedSummaryText`), else the run fails closed (`未自报本折正文`) |
| the orchestrator's finalize fallback recomputed a mechanical body (`computeFactsFallbackText`, `source: "strategy"`) | it now **throws** when a fold happened with an empty body (`本折正文为空`) |
| `pipeline.js` `foldStatistical` layer claimed a deterministic statistical fold ran | the id is kept (stable `compactionStats.layers` key) but marked **retired**; nothing runs there at runtime |
| `fold-summary-journal.js` mapped `source: "strategy"` ⇒ `origin: "mechanical"` | `source: "strategy"` now means a **host self-report** ⇒ `origin: "host"` (resolves the contradiction with "never masquerade as an engine product"). `statistical` ⇒ `mechanical` is kept for historical rows |
| `src/index.js` re-exported `buildFoldNavigationRecord` / `mergeFoldNavigationRecords` | **removed from the package entry** (BREAKING). `mergeFoldNavigationRecords` still lives in `src/compact/fold-statistical.js` and is still consumed internally (deep import); it is just no longer reachable from `.` |

## What is guaranteed unchanged

* **Default LLM fold path**: the description text a normal `fold-llm` run produces is byte-identical to before this change.
* **Old ledgers read byte-for-byte**: an old fold row's `foldedFacts.text` reads back verbatim; the mechanical stand-in line in historical rows is still stripped by the read paths. The only read-side label shift is the `origin` of rare `source:"strategy"` historical rows moving `mechanical → host` — the **text** is untouched (read-compat judges text, not origin).
* **Baselines**: the two golden baseline scenarios (`single-run` / `crash-resume`) and `BASELINE_FIXTURE_SHA256` are byte-untouched.

## What a host must do

1. **Custom fold strategies must self-report their fold body.** When your strategy returns `{ compacted: true, foldedRounds > 0 }` it must now also return a **non-empty** `foldSummary: { source, text, … }` (or the legacy top-level `foldedSummaryText`). If it folds but reports no body, the run **throws** instead of silently receiving an engine-computed mechanical stand-in. Strategies that never fold are unaffected.
2. **Navigation-record exports are gone from the package entry.** `import { buildFoldNavigationRecord, mergeFoldNavigationRecords } from "erix-agent"` no longer resolves. The engine no longer emits a navigation record on folds, so most hosts can drop it entirely; if you kept your own copy of that logic, keep it in your own code — `src/compact/fold-statistical.js` is an internal module, **not** a supported public import path, so do not migrate onto it.

## How to verify a host upgraded correctly

* A default run with no strategy still folds via LLM and its fold `description` is unchanged.
* A custom strategy that folds without a self-reported body now **rejects** (run throws naming `#1289` / fail-closed) rather than producing a mechanical stand-in; the same strategy with a self-reported body writes `foldedFacts.text` equal to that body.
* `npm test` 4601 tests / 4586 pass / 0 fail / 15 skipped; `types:build` exit 0; `BASELINE_FIXTURE_SHA256` unchanged.
