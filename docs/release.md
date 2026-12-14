# Release notes, support matrix, and release gates (R01)

English | [中文](release.zh.md)

Updated 2026-11-18 for `0.1.0` stable (npm `latest` tag). The previous `0.1.0-preview.0` release remains available under `preview`. “Stable” identifies the release channel; platform support still depends on the evidence below. This document applies the release tiers in sections 7 and 11 of the [development plan](archive/development-plan.md): do not claim any item not marked as passed. See the [CHANGELOG](../CHANGELOG.md) for version history.

## 1. Support matrix

`0.1.0` declares `engines.dsh` `>=0.2.2-rc.1 <0.3.0`. The unreleased `main` (package version `0.2.0`) declares `>=0.3.0-rc.1 <0.4.0`: Harness 0.3 runs React 19 and Cordis 4.2 and moves the session status table into its own `uiSession.sessionStatus` service, so `0.1.0` does not start its sidebar on 0.3, and `main` does not support 0.2. Only the combinations below have test evidence.

| Runtime | Platform | Tested plugin build | Status | Evidence |
| --- | --- | --- | --- | --- |
| `@deepseek-ai/dsh` 0.3.0-rc.1 | Linux Web (WSL2, headless Chromium 1243) | unreleased `main` (0.2.0) | **Verified for the listed scenarios** on 2026-12-14 with the scripted mock model: installation and loading, the main scenario and Host restart (`scenario.mjs`), approvals, Snooze while running, shortcuts, workspace policies and result acknowledgement (`features.mjs`), message history search (`history-search.mjs`), and thread groups (`thread-groups.mjs`) | `tests/e2e/*.mjs` (no separate record yet) |

For `0.1.0`:

| Runtime | Platform | Tested plugin build | Status | Evidence |
| --- | --- | --- | --- | --- |
| `@deepseek-ai/dsh` 0.2.2-rc.1 | Linux Web (WSL2, headless Chromium 1243) | 0.1.0-alpha.2 → 0.1.0-preview.0 | **Verified for the listed scenarios**: installation, main scenarios, Host restart, approvals, shortcuts, workspace policies and result acknowledgement, scale and lifecycle ([Q02/Q03](validation/q02-q03/README.md)), and access revocation ([A10](validation/a10/README.md)) | [Validation record · 2026-11-12](validation/poc/README.md#2026-11-12-linux-web-复验alpha2) |
| `@deepseek-ai/dsh` 0.2.2-rc.1 | macOS Desktop 26.6.2 (arm64, Electron 44.7) | 0.1.0-alpha.0 / alpha.1 builds | **Partially verified** (#2/#3 ⌘Q restart flow, uninstall/reinstall, upgrade/rollback, and rival plugins); the alpha.2 ⌘K/⌘O fix **has not been reverified on this Desktop environment** | [Validation record · macOS Desktop](validation/poc/README.md#2026-11-11-macos-desktop-复验issue-4) |
| `@deepseek-ai/dsh` 0.2.2-rc.3 | macOS Desktop 27.0.1 (arm64) | `0.1.0-preview.0` source build at `95ee68a` | **Partially verified**: basic loading, ordinary Off-peak snooze without an Automation task, scheduled delivery and early-return cancellation | [Validation record · 2026-11-17](validation/desktop-v010-2026-11-17.md) |
| `@deepseek-ai/dsh` 0.2.2-rc.3 | macOS Desktop 27.0.1 (arm64) | `0.1.0` candidate | **Partially verified**: load, uninstall and reinstall, ⌘K/⌘O, Off-peak Snooze, and scheduled message creation, cancellation and delivery after editing the delivery time. One quit stalled in the first round. | [Candidate recheck](validation/desktop-v010-2026-11-17.md#2026-11-18--010-候选包复验) |
| Other versions | Any | — | Unverified | — |
| Windows Desktop / Windows Web | — | — | Unverified | — |

Separately, [PR #12](https://github.com/whynpc9/dsh-t3code-sidebar/pull/12) records a live Harness `0.2.2-rc.1` Web e2e run with a scripted model and shifted Host clock: scheduler detection, dialog creation, boundary delivery and a completed turn, early-return and human-message cancellation, and late delivery after Host downtime. This is a separate record from the Desktop environment below.

The `0.1.0` candidate uses the Off-peak implementation reviewed in PR #12. Registry installation of the published artifact remains a post-publish check.

## 2. Release tiers and current position

`0.1.0` ships on npm `latest` with the verified Linux Web support listed above. Full macOS Desktop validation (M6) will continue after this release. Two follow-ups are delivery at the original off-peak boundary and the quit stall observed during the first candidate run.

| Tier | Exit criteria | Status |
| --- | --- | --- |
| R0 internal alpha | Installable in a test profile; task view, native actions, manual Snooze/Settled | Achieved |
| v0.1-preview (Linux Web) | Evidence on Linux Web for F01–F11, A01–A12, T01–T09, and the time portions of T12 | **`0.1.0-preview.0` released**: evidence exists for every item; see sections 4 and 5 for uncovered cases |
| Full macOS Desktop support (M6) | macOS Desktop installation, uninstallation, and GUI acceptance | **Partial**. Remaining validation is deferred for `0.1.0`. |

## 3. Installation, upgrades, and rollback

See [README · Installation](../README.md#installation) and [README · Off-peak snooze and resume](../README.md#off-peak-snooze-and-resume) for the user guide. Key points:

- Install the stable release explicitly with `dsh plugin --profile <p> add dsh-t3code-sidebar@0.1.0`. Use `@latest` when you want the current stable release rather than this exact version. `@preview` follows the separate preview channel.
- Install prebuilt tarballs (`pnpm pack` output) only in newly created test profiles.
- `plugin add` is a no-op for a tarball with the **same version number**. Increment `version` for upgrade tests, or `remove` before `add`.
- To roll back, cancel any pending Off-peak resume first, run `dsh plugin --profile <p> remove dsh-t3code-sidebar`, then `add` the previously verified version or tarball. Plugin metadata in the `t3_sidebar` storage domain survives uninstallation. When older versions read fields added in alpha.2 (`keepUnacknowledgedResults`, `workspaceOverrides`, `resultAcknowledgedSeq`, and global grace/membership records), zod defaults discard those fields. The rolled-back version follows its old rules without corrupting data, but workspace overrides and result acknowledgements must be configured again after upgrading.
- Operational switch `DSH_T3_SIDEBAR_HOST=off`: skips the Host service, uses the browser-only fallback, and explains why on the settings page. A missing or incompatible Host service also uses this fallback; a transient Host disconnect keeps retrying the Host instead of moving Host state into browser storage.
- The npm **preview release channel** and the **browser-only fallback** are unrelated. The fallback stores task state in that browser, shares it across tabs of that browser, processes Snooze only while a tab is open, and has no automatic settling or scheduled resume.

## 4. Release gate review (existing v0.1 evidence)

| Gate | Status | Notes |
| --- | --- | --- |
| F01–F11 features | Evidence available | End-to-end `scenario.mjs` 20/20 and `features.mjs` 14/14; 230 unit/component tests at the preview gate |
| A02 pending approval / A03 wake on new approval | **Passed (Linux Web)** | bubblewrap is unavailable on this machine, so bash does not request sandbox escalation; the test-only `approval-gate` fixture triggers the real approval flow |
| A07 search races / A08 keyboard | Automated | `tests/client/sidebar.spec.tsx` (real DOM) + e2e N09 |
| A10 access revocation / guest | **Passed (Web, isolated Gateway fixture)** | Guests keep the native sidebar; revocation withdraws the task view and denies writes and later stream frames; unknown writes are rejected; owners retain the local fallback when the task API is off. See the [validation record](validation/a10/README.md) |
| A12 scale | **Passed the tested load on Linux Web** | 100 workspaces / 5,000 sessions / 50 concurrent turns. First render, local updates, search, layout switching, and bounded one-list rows during long scrolls are within budget. See [Q02 measurements](validation/q02-q03/README.md). |
| Screen reader / locate current session | **U07 partially passed** | Current-session location, narrow windows, and keyboard focus paths were reverified on Desktop. VoiceOver was skipped for this round. See the [U07 record](validation/u07/README.md) |
| T01–T09 | Unit/service tests | Real multi-day automatic settling remains covered only by fake clocks (minimum window: 1 day) |
| Q03 lifecycle and repeated restarts | **Functional pass on Linux Web** | Installation, upgrade, rollback, uninstall, reinstall, slot rivalry, missing Host service, and 20 real Loader restarts verified. Across 100 runs, task DOM and follow streams reached zero after disable; browser heap still grew, primarily from V8 compilation. Real network loss and long-duration scenarios were skipped for this round. See [Q03 measurements](validation/q02-q03/README.md#q03--安装冲突与启停). |
| Desktop Off-peak scenarios | **Partially passed** | On the isolated 2026-11-17 Desktop setup, ordinary Off-peak snooze created no schedule; scheduled resume delivered `Continue.` and completed a second turn; early return removed the active task. The candidate recheck confirmed GUI install/uninstall, both shortcuts, and delivery after editing the task time. Original-boundary delivery and broader Desktop M6 coverage remain open. See the [Desktop record](validation/desktop-v010-2026-11-17.md). |
| Licensing | MIT LICENSE included | Dependencies are shared with the host; build output contains no third-party source copies (pack check). The bundled Chinese public holiday dates come from [holiday-cn](https://github.com/NateScarlet/holiday-cn) (MIT, © 2019 NateScarlet) |
| npm package name availability | **Confirmed** | `npm view dsh-t3code-sidebar` returned 404 on 2026-11-16; the name was unclaimed |
| Release process | **Configured; stable verification pending** | The tag workflow validates `v<package version>` against `main`, runs verification, packs once, and publishes that tarball with npm OIDC/trusted publishing. A stable version such as `0.1.0` selects **`latest`**; `-preview` versions select `preview` (other prerelease channels are `alpha`/`next`). |
| Off-peak schedule data | Maintenance | Before a release, re-check the [DeepSeek pricing page](https://api-docs.deepseek.com/quick_start/pricing) against `DEEPSEEK_SCHEDULE` in `src/domain/offpeak.ts` and update `verifiedOn`; when a new year's Chinese holiday schedule is published, run `pnpm run holidays:update <year>` |
| Registry installation | **Pending post-publish verification for 0.1.0** | After publishing, run `dsh plugin --profile <p> add dsh-t3code-sidebar@0.1.0` in a new test profile and confirm that both Host and Client load; use `npm view dsh-t3code-sidebar dist-tags` to confirm that `latest` points to `0.1.0`. |

## 5. Known limitations

- Only Linux Web is officially supported (dsh 0.2.2-rc.1 for `0.1.0`, dsh 0.3.0-rc.1 for `main`); macOS Desktop is partially verified (M6 incomplete), and Windows is unverified.
- Real multi-day automatic Settled transitions are covered only by fake clocks; VoiceOver announcements have not been accepted.
- Native row-decoration slots, manual drag ordering, and workspace-tree grouping are unavailable (see [Native sidebar design §9](design/native-sidebar-design.md)).
- ⌘K / ⌘O depend on the request store injected by the native `sidebar.workspaces` registration (public `ctx.slots.entries`). If the host changes that injection shape, the shortcuts silently stop working. Linux Web does not bind these commands by default (the host defaults contain no `web:linux` binding).
- Automatic-settling protections rely on facts visible to the Host. Timed questions still awaiting answers outside a turn are read through exact projections; read failures skip the session and report “state unknown.”
- The browser-only fallback has no automatic Settled or **Resume at off-peak**. Its records stay in that browser; Snooze expiry and activity wakes are processed only while a browser tab is open. This is separate from the npm `preview` dist-tag.
- Transition auditing is best-effort: an audit write failure after the main record commits can leave gaps. Use record `receipts` and revisions for diagnostics.
- Automatic Archived and PR/quota rules are not part of v0.1 (planned for v0.2/v0.3).
- **Resume at off-peak** relies on the Harness scheduler, which delivers only while the Host runs. A message whose time passed while the Host was down is delivered after the Host starts again, possibly in a later peak block; the plugin does not re-arm or move it.
- Resume cancellation is best effort: the Host makes at most three delete attempts in the background. A Host shutdown during those retries can leave a stale scheduled message, so check **Automation tasks** if delivery timing matters. The Harness also adds a short non-waking “schedule changed” notice to the session's context on create and delete.
- **Message history search** (optional, off by default) keeps an in-memory index in the Host, rebuilt after every Host start (or 30 idle minutes) because nothing is written to disk. The rebuild is bound by the Harness's own cold read of each log: about 70 seconds for 5,000 sessions on Linux Web, with results shown newest first while it runs. Memory is capped at about 180 MB of text (roughly 250,000 messages of a few hundred characters); beyond it the oldest sessions by creation time give way to newer ones (a single session larger than that keeps only its newest messages), and the sidebar says so. Verified on Linux Web with dsh 0.2.2-rc.1 and the scripted mock model, including a 5,000-session profile (`tests/e2e/history-search.mjs`); not verified on Desktop or with real model output. Blocks over 4 MiB are searchable up to that size. A match is a literal substring within one message: no query syntax, fuzzy or pinyin matching, and traditional/simplified folding is per character (no phrase-level or regional variants). Results open the session; the Harness offers plugins no way to scroll to a message (turn navigation is internal to its chat view). A rewrite in the middle of a stored log (not something the Harness itself does) stays findable until the next full re-read, at most 10 minutes; a rewritten or truncated tail is noticed at once.
- **Thread groups** (beta, optional, off by default, `main` only) need the Host service; groups are stored per Harness profile, not across machines. Not ported from T3 Code: drag and drop, multi-select, forks and subagents joining their parent's group, and agent tools. **New session in group** joins the blank session the Harness shows after **New session** once its first message is sent; a draft left unsent for an hour joins nothing. Verified on Linux Web with dsh 0.3.0-rc.1 only.
