# Upgrade guide: 0.45.0 (breaking) — the final guard is deleted; the deliverables criteria become a standalone terminal gate

> Issue #1338 (with #1331 / #1334 / #1335). `package.json` read `0.44.0` before this release.
> Consumer contract: `docs/host-consumer-contract.md` ("Final-answer verification"), Chinese twin
> `docs/host-consumer-contract_cn.md` ("终答核验").

## What changed

The final guard had two halves. **A** was provenance verification: read the captured tool evidence,
compare it against the `findings` the completion envelope declared, and answer `accept` / `skip` /
`revise`. **B** was the machine deliverable criteria. **A is deleted; B stays and no longer hangs off
A** — the criteria are now an engine-side terminal gate of their own, read without any host callback.

| was | is (from #1338) |
| --- | --- |
| `--final-guard` enabled the guard, `--no-final-guard` was a compatibility no-op, `ERIX_FINAL_GUARD=1` turned it on for both CLI modes | **all three are deleted**. There is no guard flag and no guard env var; passing `--no-final-guard` is now an unknown-option usage error, not a no-op |
| `finalGuard` (top level) / `capabilities.hooks.finalGuard` was a host callback receiving `{ finalText, findings, messages, round, rounds, signal, termination }` and answering `accept` / `skip` / `revise` | **deleted on both planes**. The callback is gone, so `capabilities.hooks` is **16 callbacks** (plus the polymorphic `recoveryHint` knob) and the flat option list loses one name (26) |
| `finalGuardMaxRetries` (default `2`) bounded the revise loop | **deleted** — with no verdict there is nothing to revise and nothing to retry |
| `finalGuardExtend` (default `false`) bridged a failing criterion into extra rounds on `max_rounds_cap` / `continuation_exhausted` | **deleted** — the gap round (issue #435 / #436) is engine behaviour that needs no opt-in, and it is granted on the same three-bound rule (one per run, governor gate, budget gate) |
| `config.guard.finalGuardTimeoutMs` was the per-guard-call deadline | **renamed `config.guard.deliverablesTimeoutMs`** (value and default `30000` unchanged; non-positive / non-finite falls back to the default) and it now bounds **each criterion** |
| `config.guard` had three leaves | it has **one**: `deliverablesTimeoutMs` |
| `verification.status` ∈ `skipped` / `verified` / `unverified` / `error` | **three states**: `skipped` / `verified` / `unverified`. `error` has no producer — a criterion that throws, hangs or returns garbage is a **failed criterion** |
| `verification.reason` had ten spellings (`no_final_guard`, `no_capture_evidence`, `no_extractable_candidates`, `machine_only`, `pending`, `non_continuable`, `max_retries`, `guard_error`, `timeout`, `error`) | **two values**: `deliverables_failed` (a criterion did not pass, or the gate timed out) and `no_checks` (no criterion in force); absent when `verified` |
| `termination.reason === "final_guard_unverified"` | **renamed `"deliverables_unverified"`**. `aborted` still outranks it, and a passing run keeps its own reason |
| the `onEvent` fact `type: "final_guard"` carried `action: "accept" \| "skip" \| "revise"` plus the degraded verdicts | **renamed `type: "deliverables"`** and the verdict fields are gone: it records the gate's outcome, not a judgement call |
| `verification.metrics` mixed guard keys (`verified` / `skipped` / `revised` / `unverified` / `guard_error` / `guard_extensions` / `deliverables_machine_only`), fed by the guard's `guardMetrics` bookkeeping | the object is built from the engine's own **`verificationMetrics`** counter: `deliverables_checked` / `deliverables_failed`, plus `deliverable_gap_rounds` **only** when a gap round actually ran |
| the wrap-up envelope carried `findings`, a `label -> exact value` map that the guard compared against archived values | **`findings` is deleted from the envelope.** `selfReport` keeps `{ done, summary, output }`. A value that must hold is now declared as a criterion that reads the engine's facts |
| `--require-deliverable` / `--require-deliverable-content` had to be given **together with** `--final-guard` (same for the `requireDeliverable` / `deliverablePaths` options and a host `deliverables` check) — alone they were a usage error (exit 1) | **standalone**. The gate reads the criteria directly, so a criteria flag alone is enough and the pairing error is gone |
| `createFinalGuard`, the capture/manifest reading, `inspectRun`, the findings comparison and the revise loop were the CLI-side checker (`bin/final-guard.js` + `bin/final-guard-support.js`) | **deleted**: there is no provenance verifier in the product any more. The mechanical factories that backed `files_written_exist` / `files_written_content_not_placeholder` survive as the gate's criteria |
| the `erix_run` host example carried a `finalGuard` switch: `examples/pi-extension/erix-run-final-guard.js` (751 lines), documented in `FINAL-GUARD.md` / `FINAL-GUARD_cn.md`, with `erix-run`'s `finalGuard` parameter and its `FINAL_GUARD_TIMEOUT_MS` / `FINAL_GUARD_WORST_CASE_MS` / `inspectFinalDraft` / `FINAL_DRAFT_SECTIONS` wiring | **deleted**: the example file and both guide documents go, and `erix-run` no longer accepts a `finalGuard` parameter |

## What is guaranteed unchanged

* **The criteria themselves.** `deliverables` is still `{ name, check }[]`, still at most **20**
  entries, names still non-empty and unique, `[]` still means "not declared", and the fail-closed
  outcome table is unchanged (`invalid_result` / `threw` / `timeout` all record `ok: false`).
* **The two shipped mechanical criteria and their wording.** `files_written_exist` (every declared
  path exists, a blind spot counts as "not written") and
  `files_written_content_not_placeholder` (exists, readable, non-empty, not placeholder-only; a body
  that merely *contains* `TBD` passes on purpose).
* **The gap round's shape** (issue #435 / #436): granted only on `judge_done`, `max_rounds_cap`,
  `continuation_exhausted`, **at most one per run** on the ledger-persisted one-shot flag, refused by
  the governor's `extensionAllowed` and the budget gate, never on `stall`, and it does **not** rewrite
  `termination.reason`. A run with no criterion declared is byte-for-byte unchanged.
* **The gate's facts.** `fileWrites`, `fileWritesBlind`, `fileWritesBlindToExec`, `execWriteCount`,
  `execWriteUnresolvedCount`, `cwd` (plus the run-shape fields `filesWritten`, `toolStats`,
  `taskBrief`, `selfReport`, `finalText`, `attempt`, `rounds`) are the same fields the criteria read
  before; `cwd` is still a pure pass-through of `config.run.cwd` and absent when the host passed none.
* **`aborted` outranks everything**, the `deliverable_blind` fact (issue #881) still reports a gate
  that could not decide, and CLI exit codes keep their meaning: `0` verified, `2` unverified, `4`
  skipped, `5` failed terminal state. Exit code `3` loses its producer (`error`) and is a retired
  value.
* **The wrap-up protocol** other than `findings`: the top-level JSON envelope, `wrapup: false` /
  `ERIX_NO_WRAPUP_INSTRUCTION=1`, and the normalizer's transcription rule (issue #406 B2-b: a
  normalized value must appear verbatim in the model's own text or the entry is dropped).

## What a host must do

1. **Remove the flags and the env var.** Drop `--final-guard`, `--no-final-guard` and
   `ERIX_FINAL_GUARD` from scripts, wrappers and CI. Nothing replaces them: the criteria flags are the
   switch now.
2. **Remove the callback.** Delete the `finalGuard` option (flat or `capabilities.hooks.finalGuard`)
   along with `finalGuardMaxRetries` and `finalGuardExtend`. Old flat spellings of the two surviving
   old names are rejected on the spot exactly as before.
3. **Rename the timeout leaf.**
   `config.guard.finalGuardTimeoutMs` → `config.guard.deliverablesTimeoutMs` (same number, same
   default). `config.guard` has no other leaf.
4. **Re-read the verification branch as three states.** Map `verified → 0`, `unverified → 2`,
   `skipped → 4`, and delete the `error` branch: since this release a throwing or hanging criterion is
   reported as `unverified` / `deliverables_failed`. Treat `skipped` as "unchecked", never as a proof.
5. **Rename the reason and the event.** `termination.reason === "final_guard_unverified"` →
   `"deliverables_unverified"`; `onEvent` case `final_guard` → `deliverables`. Read the gate's outcome
   from `verification.status`, not from an `action` field (there is none).
6. **Replace the metrics keys you read.** `guardMetrics` is now `verificationMetrics`, and the guard
   key set is replaced by `deliverables_checked` / `deliverables_failed` (+ `deliverable_gap_rounds`
   only when a gap round ran). A counter is not a verdict: never derive a status from it.
7. **Turn `findings` into a criterion.** Anything you used to prove with a declared
   `label -> exact value` pair must now be checked against the facts:

   ```js
   // before: the envelope declared findings.nonce and the guard looked it up in the archive
   // after:  declare a criterion
   deliverables: [
     { name: "nonce-in-report", check: (facts) =>
         readFileSync(path.join(facts.cwd, "report.md"), "utf8").includes(expectedNonce) },
   ]
   ```

   Keep `selfReport` (`{ done, summary, output }`) for the prose channel — it is unchanged.
8. **Use the criteria flags on their own.** `erix chat --require-deliverable report.md "<prompt>"`
   and `erix chat --require-deliverable-content "<prompt>"` now work without any guard flag, and so do
   `requireDeliverable` / `deliverablePaths` / a `deliverables` check passed to `runToolLoop`.
   `--cwd <dir>` keeps working as the directory the gate's facts carry as `cwd`.
9. **`erix_run` (examples/pi-extension) hosts:** the `finalGuard` parameter is gone from `erix-run`,
   `erix-run-final-guard.js` and `FINAL-GUARD.md` / `FINAL-GUARD_cn.md` no longer exist, so any import
   or doc link pointing at them must be dropped.

## How to verify a host upgraded correctly

* `grep -rn -- "--final-guard\|ERIX_FINAL_GUARD\|finalGuard\|final_guard\|findings" <your host>`
  returns nothing outside comments that explain the upgrade.
* A run with `--require-deliverable report.md` where `report.md` exists exits **0** with
  `verification.status === "verified"`; when the file is missing it exits **2** with
  `unverified:deliverables_failed`. The termination reason only becomes
  `deliverables_unverified` when the stop was a budget stop (`max_rounds_cap` /
  `stall` / `continuation_exhausted`); an `end_turn` / `judge_done` stop keeps its own reason. The same
  pair **without** any guard flag is the expected shape (issue #1338 removes the usage error).
* A run with no criterion exits **4** with `verification = { status: "skipped", reason: "no_checks" }`
  — the old `no_final_guard` / `no_capture_evidence` reasons must not appear anywhere.
* `verification.status` never reads `error`, and `verification.reason` is never one of
  `guard_error` / `machine_only` / `pending` / `non_continuable` / `max_retries`.
* A run that stopped at `judge_done` with a failing criterion shows exactly one
  `verification.metrics.deliverable_gap_rounds` (and a run whose criteria pass shows no such key),
  while `termination.reason` stays `judge_done` — the grant never rewrites the reason.
* The event stream contains `type: "deliverables"` and no `type: "final_guard"`.
