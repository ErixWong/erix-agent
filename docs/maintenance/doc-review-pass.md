# The periodic documentation pass (agent-run, no gate)

> Chinese version: [doc-review-pass_cn.md](doc-review-pass_cn.md).

**Decision (261109, user ruling).** Documentation review is **not** a CI gate and **not** a release-preflight
step. A script can only judge wording — "this sentence must exist", "both languages must have the same number of
occurrences" — and that class of judgement produced a 25% red rate on PRs while catching almost no real defects
(measured: 138 pass / 49 fail / 13 cancelled over 200 runs; 9 of 12 sampled failures were committed-table drift,
the real suite reddened once). The two classes that *do* matter — **reference integrity** (a document pointing at
a file that no longer exists) and **derived-value copies** (a document quoting a version or a count that the
source no longer says) — are found by **an agent reading the documents on a schedule**, because judging
"is this sentence still true" is judgement, not a regex.

**Status today: there is no tooling to run.** The documentation gates and the scripts behind them (`check:docs`,
`check:docs:strict`, `docs-drift-check.mjs`, the anchor ratchet, the pack-link checker) were deleted with the rest
of the gates (issues #961 / #967 / #968). `npm test` is the only automated criterion in this repository, and it
judges code, not prose. Everything below is therefore a **manual** checklist: nothing goes red when it is
skipped, which is exactly why it is written down.

## When to run it

- On a schedule the operator picks (weekly is the shape that was agreed), and
- before a release **if** the operator wants a second pair of eyes (the release itself no longer blocks on it).

## What the agent must judge by hand (this is the actual pass)

1. **Defaults** — every `default X` / `默认 X` sentence in both READMEs, both `AGENTS*.md` and both contract
   documents, read against the source constant or the CLI help text. #614 flipped the CLI slot default and every
   machine gate stayed green; that class only falls to a reader.
2. **Numbers** — step counts, item counts, table sizes, `N of them` claims. Compare with the command the document
   itself names, and run that command.
3. **Name sets** — strategy names, tool names, flag names, option keys. A renamed knob that survives in prose is
   the most expensive kind of stale sentence.
4. **Version claims** — "current version" / "published line" / "never published" sentences against
   `package.json`, `npm view <pkg> dist-tags.latest` and `git tag`.
5. **Reference integrity** — every `path/to/file` and every `#anchor` in the living documents: does it resolve?
   A path into another repository must carry the `<repo>:<path>` prefix, and a path without that prefix must
   resolve inside this repository.
6. **Retired semantics** — anything the code stopped doing but the documents still promise. Read the CHANGELOG's
   Breaking sections of the last two versions and confirm each one is reflected where a host would look.
7. **CHANGELOG entry pairs** — an entry that disappeared from **both** language faces at once. No count is
   registered any more (`CHANGELOG_PAIR_FLOOR` was deleted in PR #826 because it went stale at every release
   window), so "a pair was removed" is this pass's judgement, not a machine's. Compare the section against the
   merges it is supposed to name.

## How to report

- One finding per line: `file:line — what the document says — what is true — the command that proves it`.
- No finding without the command that produced it; "this looks stale" is not a finding.
- Findings are **proposals**: the agent does not rewrite the documents on its own unless the operator asks for the
  fix in the same breath.
- If the pass finds nothing, say so explicitly and name what was read (a silent "all good" is indistinguishable
  from "I read nothing").
