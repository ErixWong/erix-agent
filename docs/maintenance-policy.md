# Maintenance Policy (Internal Decision, Not for Public Distribution)

> Chinese version: [maintenance-policy_cn.md](maintenance-policy_cn.md)

## Documentation Revision Conventions

- **Living docs** (architecture.md, testing.md, charts.md, README, etc.) describe "now" — update them to the latest state when behavior changes.
- **Dated snapshot docs** (docs/design/<date>-*.md, docs/tasks/, docs/research/, meeting/review records) are point-in-time history — never rewrite them; record changes only as appended revision notes in the corresponding ADR (e.g. ADR-007 §issue #55).

## File Placement Decisions

Recorded with the cost each one refuses to pay, so a later session does not relitigate them.

- **Host upgrade guides stay flat in `docs/`.** `README.md` names 72 distinct guide filenames, `README_cn.md` names 71, and `test/host-cwd-wiring.test.js:61` reads `docs/host-upgrade-guide-0.24.0.md` by path. Moving the 78 guide files (42 EN + 36 `_cn`) into a subdirectory pays all three faces and buys nothing but placement, so it is not done.
- **`docs/eval/` stays even though it holds one report.** It holds runtime-behavior evaluations; `docs/harness-comparison/` holds static cross-harness code comparison. Folding the smaller directory into `docs/research/` would erase a distinction a reader needs, so it is not done.
- **A dated measurement table lives in `docs/research/<YYYY-MM-DD>-<name>.md`, next to its `_cn` twin, and needs no inbound link** — a research note is reached by search, not by navigation. Precedent: `docs/research/2026-11-30-config-leaf-value-status.md` (+ `_cn`, issue #586), moved out of the `docs/` root on 2026-12-04 because nothing in the tracked tree referred to it.

## Technical Replacement Trigger Conditions

1. **When a third non-OpenAI-compatible native protocol (Gemini native / Bedrock / Azure) needs to be integrated**, migrate to AI SDK as the foundation.

### Revision (2026-10-10, issue #189) — defining the trigger term in rule 1

Rule 1 above is kept verbatim; this note only defines the term it left ambiguous ("a third non-OpenAI-compatible native protocol") and records one ruling, so a later session does not have to relitigate it.

- **What counts**: the counting unit is *a vendor family outside the OpenAI family whose native protocol needs its own adapter*. The one shipped protocol is OpenAI-compatible `chat/completions` (Anthropic `messages` was withdrawn by issue #926, which moves the counter back to zero); the trigger is the next non-OpenAI-family native protocol, and it must come from a **non-OpenAI vendor** — the examples already named in rule 1 (Gemini native / Bedrock / Azure) are illustrative, not an exhaustive list.
- **What does not count**: another API surface from the OpenAI family itself. **OpenAI Responses (`/v1/responses`) is ruled out of scope and is explicitly not a trigger** (issue #189, maintainer decision 2026-10-10, original wording: "no need to consider the responses API, no real demand"). Read literally, rule 1 would have swallowed it — Responses is not a `chat/completions`-compatible protocol, so it looks like "the third protocol" — but counting it was never the intent, and the literal reading is what this note closes.
- **Why**: carrying `reasoning` items across rounds is multi-turn orchestration owned by the **host**, which sits on the far side of the library boundary (`AGENTS.md` §1: "the boundary ends at a single task lifecycle"), and matches the `docs/requirements.md` §2 non-goal "Do not become a 'mini pi'". This is a scope decision, not a missing capability — the endpoint does reach the API layer on our relay (measured in issue #189: `/v1/responses` returns a gateway 401, while the `/responses` and `/bogus` controls return 200 with the same frontend HTML), and a host that needs cross-round reasoning items for OpenAI reasoning models uses its own relay or adapter.
- **Effect on the counter**: Responses never enters the tally, so the AI SDK migration stays triggered by the first **non-OpenAI-family** native protocol.

The corresponding scope entry lives in `docs/requirements.md` §2 "Non-goals (never do)".

## Upgrade Guide Exemption List (issue #1068)

Every host-facing version **after** the upgrade-guide institution starts ships a `docs/host-upgrade-guide-<version>.md` (paired or not per the next section). Eight older versions ship none and are **exempt — not to be backfilled**, because they predate the institution and backfilling would only forge a second copy of history that can drift:

| Version | Status |
| --- | --- |
| 0.4.0 | exempt — no guide, not backfilled |
| 0.5.0 | exempt — no guide, not backfilled |
| 0.5.1 | exempt — no guide, not backfilled |
| 0.7.0 | exempt — no guide, not backfilled |
| 0.8.0 | exempt — no guide, not backfilled |
| 0.9.0 | exempt — no guide, not backfilled |
| 0.11.0 | exempt — no guide, not backfilled |
| 0.13.0 | exempt — no guide, not backfilled |

Checked against the tree (`ls docs/host-upgrade-guide-*.md`): 42 EN guides are present, spanning `0.3.x`, `0.6.0`, `0.12.0` and `0.14.0`…`0.45.0`; the eight versions above are exactly the gap. The list is **closed, not a precedent** — a new version without a guide is a defect, never an exemption.

## Which Documents Must Be Bilingual (issue #1067)

One question decides whether a document owes an EN/CN pair: **is it a live contract a reader acts on today?** Live contracts pair; dated history does not (it is never rewritten, so a translation would only fossilise a second copy of a snapshot).

| Class | Files | Pair required? |
| --- | --- | --- |
| **Live contract** | `docs/host-consumer-contract.md` (+`_cn`), `README.md` (+`_cn`), `AGENTS.md` (+`_cn`), `docs/maintenance-policy.md` (+`_cn`), a new version's `docs/host-upgrade-guide-<version>.md` | **Yes** — same PR, EN first (issue #164) |
| **Historical record** | `docs/decisions/` (old ADRs), `docs/design/`, `docs/delivery/`, `docs/research/` | **No** — exempt |

Notes:

- `docs/delivery/` is named by `AGENTS.md` as a history location; the directory does not exist in the tree today, and this rule covers it by name the moment it does.
- An old ADR that already has a `_cn` twin (`001`–`013`, `021`) keeps it. The exemption means "no new translation is owed", never "delete the existing twin".
- Guides older than `0.18.0` have no `_cn` twin and owe none: that set is `0.6.0`, `0.12.0`, `0.14.0`–`0.17.0` — six files. `0.3.x` is **not** in it: `docs/host-upgrade-guide-0.3.x_cn.md` exists (a later backfill), so claiming it lacks a twin is wrong. They are a record of what shipped, not a live contract. From `0.18.0` on the guides pair — verified against the tree: every EN guide from `0.18.0` through `0.45.0` has its `_cn` twin — and a new guide follows that.
- `docs/soak.md` (how to run the internal `scripts/soak.mjs` long-run observer) belongs to neither row. Run it through the one question: it is **not** a live contract — no host integration and no engine change obliges a reader to act on it — and the file's own header declares it Chinese-only (「本文件只有中文版，没有英文对照」). It is not a dated snapshot either. Verdict under the table exactly as written: **no pair owed today**; the day it becomes a procedure a host follows it joins the live-contract row and pairs like any other live doc.

## Stability Tiers and the 1.0 Exit Condition (issue #1066)

What a host may lean on, in three tiers. Each row only puts an existing statement from the contract or `AGENTS.md` in one place; it creates no new promise.

| Tier | What it covers | Promise |
| --- | --- | --- |
| **Stable** | Public exports (`src/index.js`, the `./tools` barrel, `./contract-tests` — the three entries of `package.json` `exports`); the options / events / storage shapes named in the contract | Semver: a breaking change only in a major (while 0.x: only in a minor, with a host upgrade guide) |
| **Experimental** | Faces the contract marks Experimental — the marker literals (`[已跳过 …]`, `[另有 N 条未列出 …]`, `[共 N 行…；下一步：…]`, `（无命中）`) under issue #188's three-tier classification | May change in any minor release; branch on the structured result / `metadata`, never on marker text |
| **Internal** | `bin/` (a validator/debugger, not a contract surface — `AGENTS.md` §1), `src/` modules that are not exported (no deep path is mapped in `package.json` `exports`), test fixtures | No promise; may change or disappear in any release |

**1.0 exit condition.** 1.0 is not a calendar event; it is reached when the three tiers stop moving: (1) the Stable surface has taken no breaking change across the 0.x tail (if it still needs one, the version stays 0.x and ships its upgrade guide); (2) nothing on the public export surface is still marked Experimental — or the contract explicitly keeps a marker Experimental at 1.0 under the same "may change in any minor" line; (3) the quarterly stop-loss below has not fired.

## Quarterly Review (Stop-Loss Threshold)

If, for 6-12 consecutive months, `app_container` remains the only consumer and no new headless use case is initiated
→ consolidate into an `app_container`-private package and stop maintaining the public npm package (transfer versioning and contract-tests to app_container).
