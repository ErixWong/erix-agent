<!-- doc-version: 0.40.0 -->
# Host upgrade guide: 0.40.0
> Chinese version: [host-upgrade-guide-0.40.0_cn.md](host-upgrade-guide-0.40.0_cn.md).

> Scope: the 0.40.0 cut (issues #1219, #1221; PRs #1220, #1222, #1223, #1224). **No library export is
> removed or renamed.** Two changes: judge-owned round extension — the default `maxExtensions` is
> derived from `maxRoundsCap`, a run that can no longer extend spends its full budget instead of
> stopping at 80%, and the terminal result gains two additive numbers `extensionCount` /
> `maxExtensions` (#1219); and `delegate`'s `background` choice is now handed to the host's
> `runChild` request (#1221).

## 1. Read this first

| If you … | then in 0.40.0 |
|---|---|
| rely on the default `reflection.maxExtensions` being `2` | the default is derived from `maxRoundsCap`: `max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))` when `maxRoundsCap > maxRounds`, else `1` (defaults `extensionStep` = `max(8, floor(maxRounds / 2))`, `maxRoundsCap` = `max(maxRounds, 256)`). Set `reflection.maxExtensions` explicitly to pin a number (`0` still disables extension) |
| observe runs that used to stop with `max_rounds_cap` at ~80% of the budget | a run that cannot extend any more (quota spent, or `effectiveMaxRounds` already at `maxRoundsCap`) now spends the full `effectiveMaxRounds` and only then ends `max_rounds_cap` / `truncated: true`; `decideRoundAction` governance (stall / no tool / repeated error) still applies during those rounds. Expect more rounds and provider calls when the judge never answers `extend` |
| attribute `termination.reason === "max_rounds_cap"` | read the new `result.extensionCount` and `result.maxExtensions` (top-level numbers, present only while reflection is in effect): `extensionCount >= maxExtensions` = the extension quota ran out; `extensionCount < maxExtensions` = something else stopped it (judge never answered `extend`, `timeGuarded`, the budget gate, …) |
| read `result.extensionCount` / `result.maxExtensions` when reflection is off | both keys are absent (never `false` / `null`). Off means `reflection: false`, `reflection` unset with `maxRounds < 16`, or `reflection` unset with `ERIX_NO_REFLECTION=1` — that env var only gates the auto-enable path, an explicit `reflection: true` still turns reflection on |
| inject `runChild(request)` for `delegate` | the request now carries `background: true` for a background run and **omits the key** for a foreground one — decide with `request.background === true`. Whether a background child is cancelled when the parent aborts is yours to decide; the library only states the fact. The roster does not record the field |
| use the `examples/pi-extension` host | its reported `maxExtensions` default follows the same derivation (`deriveEngineDefaultMaxExtensions`); it still does not send the value to the engine |

## 2. What changes

### 2.1 Judge-owned round extension (#1219)

**Terminal fields (PR #1220).** Every non-throwing `finish()` path — `end_turn` and `max_rounds_cap` /
`final_guard_unverified` / `no_tool` / `stall` alike — now carries `result.extensionCount` (how many
mid-run extensions actually landed this run; the same counter the governor consumes) and
`result.maxExtensions` (the ceiling configured for this run). Both keys are absent when reflection is
not in effect. Neither key changes any terminal semantics: `termination.reason`, `rounds`, `usage`
and `verification` are byte-identical to before.

**Default `maxExtensions` (PR #1222).** When the host does not set `reflection.maxExtensions`, the
default is no longer the fixed `2`; it is the number of extensions `maxRoundsCap` can actually hold:

- `max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))` when `maxRoundsCap > maxRounds`, else `1`;
- defaults: `extensionStep` = `max(8, floor(maxRounds / 2))`, `maxRoundsCap` = `max(maxRounds, 256)`.

An explicit `reflection.maxExtensions` keeps its value (including `0`). The `examples/pi-extension`
host reports the same derived default (`deriveEngineDefaultMaxExtensions`) without sending it.

**No early `cap` stop (PR #1224).** `decideWithEvaluation` (`src/reflection/governor.js`) no longer
stops early with `cap` at `nearLimit` (0.8) when extension is not allowed (`extensionCount >=
maxExtensions`, or `effectiveMaxRounds` already at `maxRoundsCap`). It defers to `decideRoundAction`
(so stall / no-tool / repeated-error governance still applies), the loop spends the rest of
`effectiveMaxRounds`, and the run ends `max_rounds_cap` / `truncated: true`. `extensionAllowed` is
unchanged and remains the single admission criterion for an extension; `maxRoundsCap` is the only
round hard cap.

### 2.2 `delegate`: `background` reaches the host's `runChild` (#1221)

The `delegate` tool's `run` action already let the model ask for `background: true`, and the library
already used it (immediate return, roster terminal state, `notifyParent`). What was missing is the
fact on the host side: the request passed to the injected `runChild` now carries `background: true`
for a background run and **omits the key** for a foreground one. A host decides with
`request.background === true`.

The boundary is deliberate: **whether a background child is cancelled when the parent aborts is the
host's decision** — the library only states the fact. The roster does not record this field (it is a
property of this call on the parent side, not a lifecycle fact about the child run). The in-tree CLI
host ignores the field; no existing behaviour changed.

## 3. What does not need to change

No `src/` export, option name, store signature or dependency was removed or renamed; both changes
are additive on the input/result surface. Hosts that always set `reflection.maxExtensions`
explicitly see no default change. Hosts that do not inject `runChild` (or that ignore the extra key)
need no edit for #1221. `docs/host-consumer-contract.md` (+`_cn`) carries the updated
`max_rounds_cap` row, the `extensionCount` / `maxExtensions` result keys and the `runChild`
`background` bullet.
