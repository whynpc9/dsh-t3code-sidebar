# Changelog

The release workflow uses npm's `latest` dist-tag for `0.1.0`. `0.1.0-preview.0` was the first public version, published under `preview`; earlier versions were internal alphas (R0) and were never published. The primary verified runtime is Linux Web with `@deepseek-ai/dsh` `0.2.2-rc.1` for `0.1.0`, and `0.3.0-rc.1` for the unreleased version. See the [support matrix and known limitations](docs/release.md).

## Unreleased

This version targets DeepSeek Harness 0.3 (`@deepseek-ai/dsh` `0.3.0-rc.1`) and declares no support for 0.2; stay on `0.1.0` for Harness 0.2. The package version is `0.2.0`.

### Changed

- **Harness 0.3 support.** `engines.dsh` is now `>=0.3.0-rc.1 <0.4.0`, with Cordis `~4.2.0` and the `0.3.0-rc.1` storage-domain and typert-protocol peers. The client is built against React 19.3, which Harness 0.3 provides. Session status now comes from Harness 0.3's separate `uiSession.sessionStatus` service, injected as an optional dependency: without it, v0.1.0 failed to start on 0.3 with `cannot get property "uiSession.sessionStatus" without inject`.

### Added

- **Thread groups (beta, optional, off by default).** A port of [T3 Code's Thread Groups](https://github.com/pingdotgg/t3code/blob/main/docs/user/thread-sidebar.md). Turn on **Plugins → dsh-t3code-sidebar → Sidebar → Thread groups (beta)**, then use a session's **… → Add to group…** to create a group or join one; typing a listed group's name joins it instead of making a duplicate. In the status layout, each section lists its groups (oldest first) above its ungrouped sessions, with sessions in the order they joined; a grouped session that is working stays with its group, and pinning one session brings the group's active and working sessions into Pinned. Group headings fold (Snoozed and Settled groups start folded, showing the most urgent status), and their **…** menu offers **New session in group**, pin, snooze, wake, settle or reopen for the whole group, **Rename group** and **Ungroup**. A session joining a group whose open sessions are all snoozed is snoozed with them unless it is waiting on you. Groups are stored on the Host and shared by your windows; a group with no sessions left is removed, and one whose sessions are all settled is no longer offered. The browser-only fallback and older Hosts do not offer groups. Drag and drop, multi-select, fork and subagent auto-join, and agent tools are not ported.

- **Message history search (optional, off by default).** Turn on **Plugins → dsh-t3code-sidebar → Sidebar → Search message history** and the sidebar search also finds the text of your messages and the agent's replies in every stored session, not only session names, with the match highlighted in the result. The Host reads sessions through read-only handles on the first search (never resuming or starting one), keeps the text in memory only, picks up new messages as they are committed, and releases everything 30 minutes after the last search. Matching is literal within one message and ignores case, full-/half-width forms and traditional/simplified Chinese characters (OpenCC character table), so one- and two-character Chinese queries and the oldest sessions are found too; while sessions are still being read the sidebar says so instead of “No matching sessions”. Sessions are read newest first, and the text kept is capped (about 180 MB of Host memory, roughly 250,000 messages of a few hundred characters): beyond it the oldest-created sessions give way to newer ones (a single larger session keeps its newest messages), and the sidebar says older messages were not searched. On a 5,000-session profile the first search after a Host start reads everything in about 70 seconds while showing results as they come; later searches answer in tens of milliseconds. Reasoning, tool calls and results, injected context and compaction summaries are never indexed. Only the Host owner can use it; otherwise, and on older Hosts or the browser-only preview, the built-in search is used. The choice is stored per browser (#13).

## 0.1.0 — 2026-11-18

First stable release. Install with `dsh plugin --profile <profile> add dsh-t3code-sidebar@0.1.0` (or `@latest` for the current stable version).

### Added

- **Snooze until off-peak.** During DeepSeek peak pricing hours (01:00–04:00 and 06:00–10:00 UTC, Monday–Friday, excluding Chinese public holidays), a non-working session's **Snooze** menu starts with **Until off-peak**, which hides it until the half-price hours begin. When the next Off-peak window is under four hours, **Until longer off-peak** targets the first later window of at least four hours. The row reads “Off-peak at …” and returns to Active at the boundary; no prompt is sent, no Automation task is created, and the agent is not paused. Bundled holiday data covers 2026–2027 and falls back to weekdays for other years.
- **Resume at off-peak.** A known-idle session on the Host also offers **Resume at off-peak…**: pick the Off-peak window, edit the non-empty message (default “Continue.” / “继续。”), and create a one-shot **Off-peak resume** task. At that time the Harness sends the message into the session so the agent can continue at half price. The row reads “Resumes at …”, and the task is visible and deletable under the Harness's **Automation tasks**. **Return now and cancel resume**, **Settle**, a message you send, or a new question, approval or failure before then cancels the scheduled message. Only the Host owner can use it; the browser-only fallback and Hosts without the scheduler do not offer it. The message text is never stored in this plugin's records; receipts retain only its SHA-256 digest.
- **Off-peak setting and schedule display.** **Plugins → dsh-t3code-sidebar → Sidebar → Off-peak snooze** controls both actions, is on by default, and is stored per browser. The setting shows the current pricing phase, peak hours in your time zone, the schedule verification date, and a DeepSeek pricing link. Turning it off hides new Off-peak actions but does not cancel an existing resume.

### Changed

- **Optional Working section.** The Working section is now off by default: running sessions stay in Active. Turn it on under **Plugins → dsh-t3code-sidebar → Sidebar → Working section** to fold working sessions into their own section; they still return to Active when they need you. The choice is stored per browser.

### Validation

- PR [#12](https://github.com/whynpc9/dsh-t3code-sidebar/pull/12) covers Off-peak boundaries and holidays, UI and Host constraints, schedule creation, delivery and cancellation, and late delivery after Host downtime.
- macOS Desktop with Harness `0.2.2-rc.3` is partially verified. The candidate passed loading, uninstall and reinstall, keyboard shortcuts, off-peak snooze, and scheduled message creation, cancellation, and delivery after rescheduling. Delivery at the original off-peak boundary and a quit stall observed in testing remain open. See the [Desktop validation record](docs/validation/desktop-v010-2026-11-17.md#2026-11-18--010-候选包复验).

## 0.1.0-preview.0 — 2026-11-16

First public preview (v0.1-preview, Linux Web). Install with `dsh plugin --profile <profile> add dsh-t3code-sidebar@preview`.

### Added

- **Locate current session (U07).** When a search or the archived filter hides the current session, the sidebar offers **Locate current session**. It clears the filter, expands a collapsed workspace and focuses the current row.
- **Task access control (A10).** The Host checks task access on every task, policy and audit call and on the follow stream. A guest without access keeps the native Workspaces sidebar. When access is revoked, the task sidebar and any open menu are withdrawn and the stream ends with `t3Sidebar/access-denied`. Unknown command, action and policy fields are rejected.

### Fixed

- Closing the custom Snooze dialog returns focus to the session's actions button instead of the page root.
- The one list now mounts only the visible sessions and nearby rows as you scroll. Home, End, and Locate current session can reach sessions anywhere in the list.
- Automatic settling: a series of fixes so that keep protections are judged against rebuilt result history, the policy scope is never guessed, workspace membership is revalidated before a settle is committed, and an automatic settle that overlapped a turn ending with a held result is reopened (#7).

### Validation

- Linux Web: scale (100 workspaces / 5000 sessions / 50 concurrent turns) and lifecycle (install, upgrade, rollback, uninstall, reinstall, slot rivalry, Host-off, 20 real Loader restarts) — [Q02/Q03](docs/validation/q02-q03/README.md).
- Web access control with an isolated Gateway fixture — [A10](docs/validation/a10/README.md).
- macOS Desktop keyboard and focus paths, including ⌘K / ⌘O — [U07](docs/validation/u07/README.md). Desktop is not yet a supported platform (v0.1, M6).
- `pnpm run verify`: typecheck, 240 tests, build, pack check.

## 0.1.0-alpha.2 — 2026-11-12

### Added

- **Workspace policy overrides (P01).** Each workspace follows the Host default (inherit), has its own window (custom, 1–90 days), or turns automatic settling off. Grace windows are scoped to the sessions a change governs. A stricter Host default restarts only its followers, and a stricter workspace rule restarts only that workspace's members. A session whose workspace membership changes, and with it its rule, gets its own grace window. In Harness 0.2.2-rc.1 a session belongs to at most one workspace, so no `policyWorkspaceId` choice exists.
- **Result acknowledgement (P04).** New **Keep every new result until it is acknowledged** protection. **Keep failed sessions…** now also covers blocked, max-tokens, interrupted and unknown endings. A held session offers **Acknowledge result** in the session menu, and its hover card shows that it is kept. The acknowledgement is shared across windows, never moves backwards, and is separate from the per-browser read marker. Releasing a keep protection restarts grace.
- **Policy preview.** New `previewPolicy` Remote method. The settings page previews the unsaved draft: sessions due within a minute, the next deadline, skip reasons, and held results, with **Acknowledge all**.
- **Slot diagnostics (S01).** When another plugin renders `sidebar.workspaces`, the settings page names it and explains why this sidebar is not shown.
- Test fixtures: `tests/fixtures/approval-gate` (test-only Host plugin that routes marked bash calls through the real approval flow on hosts without a sandboxing executor), mock-model triggers `#askbash` / `#delaybash`, `tests/e2e/features.mjs`, and the Q02 tools `tests/e2e/scale-seed.mjs` and `tests/e2e/scale.mjs`.

### Fixed

- **⌘K / ⌘O (session search / add workspace) did nothing while this sidebar was active.** The native commands only raise requests for the browser that owns the slot. The sidebar now consumes the same request store from the native registration (through the public `ctx.slots.entries`) and opens search or the add-workspace dialog.
- The settings page no longer discards an edit made before its first effect ran.
- **Settle was never offered on sessions without a plugin record** (every session on a fresh install until it got a record). With a ready Host that reports activity, a session without a view counts as having no background work. The Host now publishes sessions whose activity it could not read, so those stay unknown.
- With a keep protection on, a session whose latest result predates this Host process (written before install or while the Host half was off) could settle without that result being judged. Overdue candidates now have their stored log replayed into the summary first, in the background. Until then, or while the log cannot be read, they are skipped (`result-unknown`). The acknowledgement preview lists them once rebuilt.
- With workspace overrides set, a failed workspace-registry read made every session fall back to the Host default. Such sessions are now skipped (`scope-unknown`).
- **Acknowledge all** now works through every page of held results (the preview lists 200 at a time). It reports success only when none remain.
- **The one list rendered every session.** At 5000 sessions, switching into the one list cost p95 895 ms on Linux Web. It now renders a 200-row window that grows on scroll and always includes the current session (view switch p95 34 ms).

### Changed

- `TimePolicy` gains `keepUnacknowledgedResults` and `workspaceOverrides`, and `TaskRecord` gains `resultAcknowledgedSeq`. Both default when read from older storage, so no migration is needed. Command actions gain `acknowledge-result`. Protocol stays at version 1, because both halves ship in one package.
- Test count: 137 → 230 (DOM component tests for search races, keyboard navigation and the one-list window added).

## 0.1.0-alpha.1 — 2026-11-12 (#6)

- Sidebar composed like the native Workspaces browser: header, search, view options, add workspace, 32px rows, hover cards and actions. Grouping by status (default), by workspace, or in one list. The archived filter matches native.
- Settings moved to this plugin's page under Plugins.

## 0.1.0-alpha.0 fixes — 2026-11-10 / 11 (#3, #5)

- #2: Snoozed/Settled sessions are verified by read-only replay after a restart instead of being woken by a changed persistence token.
- #4: Client reconnects are isolated by generation, setup and failure paths are closed, and lost replies are recovered by resending with the original command id (policy writes by CAS resend).
- pnpm is the single package manager, the frozen lockfile is fixed, and CI runs verify.

## 0.1.0-alpha.0 — 2026-11-09 (#1)

- M0 gates passed on Linux Web. R0 implementation: five task sections, Snooze / Settle, Host storage domain with CAS and receipts, follow stream, policy scheduler with automatic settling (default 7 days), and a browser-only fallback.
