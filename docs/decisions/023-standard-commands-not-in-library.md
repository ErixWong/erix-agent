# ADR-023: Standard commands are not reimplemented in the library

- Status: Decided (2026-12-03, issues #1050 / #1051)
- Supersedes: nothing. Narrows ADR-005 Layer Two (what the reference tool set may contain) and
  stays consistent with ADR-009 (the cage belongs to the host).

## Background: three measurements, not an argument

**1. A tool whose name borrows a command's priors loses to the real command anyway.** Over 142 local
transcripts: the `searchText` tool was called **0** times, the `rg` tool **84** times (10 runs), the
`grep` tool **4** times (1 run) — while the same corpus contains **405** `exec` segments that shell
out to `grep` / `rg`. The model does not need the library to construct commands.

**2. A subset is silently wrong, and silence is the whole problem.** Measured on this machine
(`rg 15.2.0` vs the JS regex the tools used):

| Pattern | real `rg` | JS regex | Result |
|---|---|---|---|
| `[[:space:]]` | matches `a b` | `false` (with `u`: throws) | **zero hits, no error** |
| `(a)\1` | parse error (Rust regex has no backrefs) | matches `aa` | opposite direction |
| `a(?= b)` | parse error without `-P` | matches | opposite direction |
| `(?i)ABC` | matches | throws `Invalid group` | loud |

And files over 1 MiB were **skipped with only a count** in the tail — a real `grep` streams them.
Loud failures cost a turn; silent ones cost a wrong answer.

**3. Boundary predicates could not install a boundary either.** `allowRead` / `allowWrite` were
bypassed by `exec` (which lives in the CLI, ADR-005) and even by a symlink in the cwd (`path.resolve`
does no `realpath`) — deleted in #1051. Anything the library appears to enforce has to be enforced by
the host's runtime environment.

## Decision

**The library does not ship tools that reimplement a standard command.** A proposal has to pass all
four criteria:

1. **Does the host have to install something for it?** Yes ⇒ not the library's job. The library ships
   no dependency, and it must not paper over a missing binary.
2. **Is the command's semantics deep?** Regex dialect, ignore-file rules, flag families (`-i`, `-A/-B/-C`,
   `--include`, `-o`, `-c`, `-l`) — a JS reimplementation is a subset by construction.
3. **When the subset lacks a capability, does it fail loudly or silently?** Silent (zero hits, skipped
   files, degraded matches) ⇒ never ship it. This criterion alone kills `grep`-shaped tools.
4. **Does the name borrow a command's priors?** If yes, the description must state every divergence, or
   the name must not be that command's name. A name that is half-true ("defaults to regex, same as
   `rg`") is worse than a wrong one, because it is not checkable by reading the sentence.

### The three allowed landing places

| Place | When | Example |
|---|---|---|
| **A Node built-in exposed as a tool** | the capability exists in the runtime, so the host installs nothing and no dialect is invented | `glob` (`fs.globSync`), `sqlite_query` (`node:sqlite`, registered only on Node ≥ 22.5) |
| **Thin semantics + self-contained output shape** | the command's semantics are shallow, the missing pieces fail loudly, and the output cannot be mistaken for the command's | `tree` — indented names, not `├──`; `depth` defaults to 3; 500-entry cap with a remainder count; measured: 36 calls, 0 invalid parameters, 0/36 hit a cap |
| **The host, or a skill** | the host wants the real thing | a skill tool via `buildSkillTools` (a name colliding with a built-in is reported and the skill is skipped), or install the command and go through `exec` — the 127/`command not found` install hint landed in #1050 |

## Prior art (why this is not a local preference)

- **ShellJS** reimplements `cat` / `cp` / `mv` / `rm` / `sed` / `grep` / `find` / `tail` in JS. It is
  alive (0.10.0, 2025-05; 14.4k stars) and its recent commits are exactly the edge divergences from
  criterion 3 — `grep -L` inverted matches, `sed` newline joining, `head` / `tail` zero line counts,
  `sort` numeric prefixes. A subset is a permanent maintenance bill paid in "the real command differs
  here" fixes.
- **busybox-wasm** takes the other road: compile the real C BusyBox to WASM. Real semantics, at the
  cost of size and a build chain — incompatible with this repository's zero-dependency line.
- **tree-node-cli** reimplements `tree` and says "**similar to** the Linux tree command" — the honest
  spelling of criterion 4.
- **fast-glob / globby** expose the *pattern language* rather than a command, which is why naming the
  new tool `glob` (a syntax name, not a binary name) is defensible.

## Consequences

- `searchText` / `rg` / `grep` are gone (#1050); `READONLY_INTERCEPT_TOOLS` lost both search entries and
  gained `glob`; `engines.node` moved to `>= 22.5` because `node:sqlite` requires it.
- The reference tool set is now `readFile` / `tree` / `edit` / `writeFile` / `glob` / `sqlite_query`.
- A future "let's just add a small `find`/`sed`/`awk` tool" proposal is answered by criteria 1–3, not by
  a new debate.
- This is **not** a statement that tools may not touch the filesystem (they do), and **not** a security
  boundary (ADR-009: the host's runtime environment owns that).

## Alternatives rejected

- **Rename `searchText` to `grep`** (the original #1050 plan): renaming changes which prior the model
  brings; it does not remove the subset. The failure mode moves from "the model does not know what this
  does" to "the model thinks it is `grep` and gets a wrong answer".
- **Keep the tools and add the missing flags** (`ignore_case`, `context_lines`): the corpus shows the
  demand for the added flags was the *lowest* of the observed set (`-i` 24, `-A` 5) while the flags
  never added (`-c` 41, `-v` 25, `-o` 14) were the highest. Completing the subset is unbounded work.
- **Depend on ShellJS**: breaks the zero-dependency line, ships its own dependencies (`execa`,
  `fast-glob`), and hands the model in-process `rm`/`mv`/`chmod` APIs that bypass any `exec` policy.
