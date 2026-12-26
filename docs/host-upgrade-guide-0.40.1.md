<!-- doc-version: 0.40.1 -->
# Host upgrade guide: 0.40.1
> Chinese version: [host-upgrade-guide-0.40.1_cn.md](host-upgrade-guide-0.40.1_cn.md).

> Scope: the 0.40.1 cut (issue #1227; PR #1228). **No export, option or behaviour is removed or
> renamed, and nothing changes unless you pass one of the four new ports.** A background child run
> can now outlive the parent process: the host names the owner.

## 1. Read this first

| If you … | then in 0.40.1 |
|---|---|
| dispatch background children from a host whose **parent process exits** while the child keeps running elsewhere (a per-run worker plus a long-lived supervisor) | pass `detachedBackground: true` and report the child's terminal state with `recordChildTerminal` from whichever process sees it. Without this, the roster stays `running` and a later `reconcile` writes `interrupted` |
| call `reconcile` / `acquire` / `sweep` while a child may be alive in another process | pass `isRunAlive({ runId, pid? }) => boolean`; it is **authoritative over `isProcessAlive(pid)`** (the recorded pid is the dispatching parent's) |
| need `cancel` to reach a child this process does not own | pass `cancelChild({ runId })`; a throw becomes `{ ok: false, reason: "cancel_failed", error }` |
| pass none of the four | nothing changes: the background branch still writes the terminal record from the parent's promise, `cancel` still answers `not_owned` for foreign runIds, `reconcile` still uses `isProcessAlive(pid)` |

## 2. What changes

### 2.1 `recordChildTerminal` — the terminal write, callable from any process

Exported from `erix-agent/tools` (`src/tools/delegation/tool.js`):

```js
recordChildTerminal({
  rosterDir, leaseDir?, maxConcurrent?, clock?,
  runId, outcome, notifyParent?, collected?, createIfMissing?,
})
// { ok: true, record, notificationText?, alreadyTerminal? }
// | { ok: false, reason: "not_found", runId }
```

It carries no tool-instance closure, so **any process that sees the same roster and lease directory
can report the child's terminal state**. It is the single terminal write path — `finishRun` delegates
to it. A record that is already terminal returns `alreadyTerminal: true` and touches nothing (no
write, no lease release, no notification). A missing record returns `not_found` unless
`createIfMissing: true` (the in-process `finishRun` passes it: a host that deleted the record
mid-run still gets the old recreate-and-release cleanup). Concurrent reporters are **last-writer-wins,
not a CAS** — `writeRecord` is atomic but not conditional; the write-then-re-read step keeps the
**notification** at most once.

### 2.2 `detachedBackground: true`

With `background: true` the library attaches no terminal handlers (only a swallowed catch, so a
rejecting child promise never becomes an unhandled rejection), keeps the child out of `owned`,
returns `{ ok: true, runId, state: "running", background: true, detached: true }` and leaves the
lease in place for `recordChildTerminal` to release. Foreground calls are unaffected.

### 2.3 `isRunAlive` — the host's own liveness answer

`isRunAlive({ runId, pid? }) => boolean` is threaded into `reconcile` (`true` ⇒ record untouched,
listed in `foreignOwned`; `false` ⇒ `interrupted` without probing the pid; throw or non-boolean ⇒
`unverified`, record untouched) and into `acquire` / `sweep` (`true` ⇒ slot kept; `false` ⇒ reclaimed
with the new reason `"run-dead"`; throw or non-boolean ⇒ kept).

### 2.4 `cancelChild`

`cancel` for a runId this process does not own is forwarded to `cancelChild({ runId })`; a throw
becomes `{ ok: false, reason: "cancel_failed", error }`. Without the port the old `not_owned` stands.

## 3. What does not need to change

Nothing on the existing surface moved. `docs/host-consumer-contract.md` (+`_cn`) carries the updated
Delegation bookkeeping section (seventh contract bullet). The in-tree CLI host passes none of the
four ports and behaves exactly as before.
