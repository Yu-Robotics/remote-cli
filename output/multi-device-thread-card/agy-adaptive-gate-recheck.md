# AGY Independent Release Gate Recheck — Stage 2 Adaptive Multi-Device / Thread UI (1.6.316)

- **Verdict:** `APPROVE` (for Linux x64 / synthetic-test release gate scope; native macOS/Windows and live Feishu rendering remain explicit pre-release gates)
- **Reviewed Target:** `HEAD` (`a20d520a5d7f54fa46d77c55f645b384962b887d`)
  - Complete intended non-`output/` delta vs. published Stage 1 `main` (`37dc04f1dbbf9760415d634ce01d49db231899e7`): 95 files (+5214/-715)
  - Fix delta vs. prior AGY gate checkpoint (`36a3d4f4c6af026a4acf24ec9509298a9a132b3f`): 14 non-`output/` files (+482/-87)
- **Prior Reviews & Reports Checked:**
  - `output/multi-device-thread-card/agy-adaptive-gate-review.md` (preserved unchanged)
  - `output/multi-device-thread-card/kimi-adaptive-gate-review.md`
  - `output/multi-device-thread-card/adaptive-gate-fixes-report.md`
  - `output/multi-device-thread-card/adaptive-implementation-report.md`
  - `docs/multi-device-thread-design.md` (proposal v4)

---

## Executive Summary

All four prior AGY blocking findings (**B1–B4**), all five AGY non-blocking findings (**NB1–NB5**), Kimi's **UTF-8 payload-budget blocker**, and the illustration inventory report discrepancy are cleanly resolved in `a20d520a5d7f54fa46d77c55f645b384962b887d`. Independent code review, full sequential Linux builds (native helper built before tests with zero concurrency), targeted Router/CLI test suites, and direct adversarial runtime probes against compiled `packages/router/dist/` confirm every fix without introducing regressions across the combined Stage 2 feature.

No new blocking issues were found.

---

## Per-Finding Disposition

### Prior AGY Blockers

| ID | Status | Code Evidence | Independent Verification |
| --- | --- | --- | --- |
| **B1** | **Resolved** | `packages/router/src/feishu/FeishuLongConnHandler.ts:2490-2506` (`patchAdaptiveControls` now runs `limitCardTables` and `sendCardRequest`, applying `workerContexts.decorate`, `cardDiagnostics`, and Markdown/table fallback, and calling `workerContexts.remember` only after confirmed `result?.code === 0`); `packages/router/src/binding/UnifiedThreadManager.ts:349-366` (`refresh` skips no-op post-bind `publish` when `card.response && !changed && !probes.length`). | Reproduced against `dist/`: finalizing a response card with `workerContextControl` executed exactly 1 patch (no-op post-bind skipped for 3-device collapsed view); subsequent `refreshResponse` preserved `Device: DEV-A` inside `wc_*`. Actual-handler tests in `packages/router/tests/FeishuLongConnHandler.test.ts` cover pending/cleared/failed states and fallback. |
| **B2** | **Resolved** | `packages/router/src/feishu/FeishuLongConnHandler.ts:1521-1522` (`cardNodeLimit` = 180 ordinary / 140 file-reserved; `cardByteLimit` = 2,900,000 / 2,850,000), `2253` (`_finalizeStreamingMessage` uses `cardNodeLimit`), `2312-2316` (`bindResponse` recalibrates control budget against actual delivered final chunk `baseElements`), `2496-2498` (`patchAdaptiveControls` uses the same `cardNodeLimit`/`cardByteLimit`); `packages/router/src/binding/UnifiedThreadManager.ts:226-231`. `InlineFileCards.ts:73, 300, 323` retains its 168-base / 180-final / 2,850,000-byte admission limits. | Reproduced against `dist/`: 176/177-node single card finalized cleanly, stayed live (`hasResponse === true`), emitted 0 false error notices, and refreshed cleanly. `FeishuLongConnHandler.test.ts` covers 165/168/169/177/180-node boundaries and 1/2/3/7-device file-bearing cards with post-delivery adaptive refresh. |
| **B3** | **Resolved** | `packages/router/src/feishu/FeishuLongConnHandler.ts:2569-2573` captures `const current = this.threadManager.callbackCurrent(...)` **before** calling `action(...)`/`shortcut(...)`/`open(...)`. | Reproduced against `dist/` through actual `FeishuLongConnHandler.handleCardAction`: slow failing `expand` returned pending toast and delivered exactly 1 delayed failure notice after rejection. |
| **B4** | **Resolved** | `packages/router/src/binding/UnifiedThreadManager.ts:56, 378-383` (`notifiedOperations = new WeakSet<Promise<string>>()` deduplicates delayed notification attachment for shared `offer.receipt` promises); `427-442` returns the shared promise synchronously while preserving validation rejections. | Reproduced against `dist/` through actual `handleCardAction`: concurrent double-click on slow `new` dispatched once and delivered exactly 1 delayed notice (`Creating a thread on DEV-B.`). `UnifiedThreadManager.test.ts` covers duplicate slow `select`, `new`, and `confirm-delete`. |

### Prior AGY Non-Blocking Findings

| ID | Status | Code Evidence & Verification |
| --- | --- | --- |
| **NB1** | **Resolved** | `packages/router/src/binding/UnifiedThreadManager.ts:276-278`: `if (card.offline) ... else if (layout.offlineCount) ...` eliminates duplicate `Online devices` + `Offline devices (N)` buttons; `if (layout.pages > 1) this.pages(...)` omits `Page 1 / 1` noise on single-page replies. |
| **NB2** | **Resolved** | `packages/router/src/feishu/FeishuLongConnHandler.ts:802-810`: dedicated `try/catch` surfaces actionable syntax/selector/validation/persistence errors directly; `alias-clear` replies `'Device alias cleared.'`. Verified against `dist/`. |
| **NB3** | **Resolved** | `packages/router/src/binding/UnifiedThreadManager.ts:448-469, 502`: `publishCommitted` wraps post-commit/post-dispatch card patches for all seven mutations (`select`, `new`, `alias-save`, `alias-clear`, `abort`, `confirm-clear`, `confirm-delete`), reporting `'The change was already saved.'` or `'The command was already sent.'` plus `'The card update could not be confirmed. Do not repeat the action; reopen /thread to verify.'`. |
| **NB4** | **Resolved** | `packages/router/src/server.ts:537-542`: `onCardSwitchThread` verifies registered current owner connection, `!this.stopping`, and `this.canRequestInventory(openId)` **before** calling `this.selections.reserveIntent(openId)`. Verified in `packages/router/tests/RouterServer.threadSelection.test.ts:732-744`. |
| **NB5** | **Resolved** | `packages/router/src/feishu/FeishuLongConnHandler.ts:524-528` matches `/thread` and `/thread list` case/whitespace-insensitively and replies `'Could not open thread controls. Retry /thread.'` on create failure (verified against `dist/`). `UnifiedThreadManager.ts:291` deletes discarded compact-group offers on budget overflow. Unused `const remote: any[] = []` removed. |

### Prior Kimi Findings & Inventory Clarification

| Finding | Status | Code Evidence & Independent Verification |
| --- | --- | --- |
| **Kimi UTF-8 payload blocker** | **Resolved** | `packages/router/src/feishu/FeishuLongConnHandler.ts:1521-1550` (`cardByteLimit`, `cardByteLength` over complete decorated Card 2.0 JSON via `Buffer.byteLength`, `elementBytes`, `splitLargeMarkdown` with binary search, surrogate-pair rollback, and non-zero progress guard), `1581-1705` (`splitElementsIntoChunks` strips/re-applies initial header to prevent header-only chunks, reserves header+indicators+tail UTF-8 bytes, enforces final chunk validity), `1830-1836` (`sendCardRequest` rejects decorated payloads exceeding `cardByteLimit()` before transport send). Independently verified against `dist/`: (a) 5.95 MB CJK+emoji (`\u4e2d\u{1f680}`) + decorated worker control split cleanly into 3 chunks for both ordinary (`2,899,920 / 2,899,999 / 151,328 <= 2,900,000` bytes) and file-reserved (`2,849,919 / 2,849,998 / 251,330 <= 2,850,000` bytes) limits with zero text loss, zero split surrogate pairs, zero header-only pages, repeated headers, and intact trailing controls; (b) exact `2,849,999 / 2,850,000 / 2,850,001` file-reserved boundary split at `+1` only; (c) two 1.62 MB multibyte blocks packed into 2 valid chunks with intact controls; (d) oversized body (>2,900,000 bytes) rejected in `sendCardRequest` before transport invocation (`sendCalls === 0`). |
| **Illustration inventory discrepancy** | **Resolved** | `output/multi-device-thread-card/adaptive-implementation-report.md` and `output/multi-device-thread-card/adaptive-gate-fixes-report.md` now accurately distinguish two updated illustration topics against the immediate adaptive baseline vs. four topics (`named-project-thread`, `reply-in-original-thread`, `codex-weekly-reset-notice`, `codex-banked-reset-notice`) against published `main`. |
| **Kimi privacy / checkpoint scope finding** | **Distinguished & Verified for Intended Delta** | Managed worker snapshots include unrelated pre-existing untracked `output/` files that are **not** part of the intended outgoing release commits. Scanning the complete intended non-`output/` delta (`37dc04f1dbbf9760415d634ce01d49db231899e7..HEAD -- ':!output/'`, 95 files) found **0** private home paths, private IPv4 literals, real open_ids/app_ids, tokens/private keys, or unapproved Chinese lines in source/tests/technical docs. Coordinator must continue selective staging of only intended source/tests/docs plus sanitized intended reports (never `git add .` or wholesale checkpoint cherry-pick) and re-inspect the exact outgoing commit range before pushing. |

---

## Minor Non-Blocking Observation

- In `packages/router/src/feishu/FeishuLongConnHandler.ts:2305-2316`, when the last chunk fell back to `plainTextCard` during finalization, `threadSwitchCardState` stores `plainTextCard(baseElements)` while `bindResponse`'s `budget` computes `countTaggedNodes(baseElements, true)` / `cardByteLength(baseElements)` on the pre-fallback array. Because `patchAdaptiveControls` (`FeishuLongConnHandler.ts:2497-2498`) strictly checks `countTaggedNodes(elements, true)` and `cardByteLength(elements)` against the stored `state.baseElements`, no oversized card can ever be emitted. Measuring the post-fallback `storedBase` would make budget recalibration slightly tighter in that rare fallback path, but this is not a release blocker.

---

## Core Feature Invariants Rechecked (Unbroken)

- **Adaptive online-only threshold:** 1–2 online owned registered devices (including legacy credentialless peers) expand; 3+ keep source/current expanded and fold others lazily; offline devices remain behind separate `Offline devices (N)`.
- **Stage 1 `/device` picker separation:** Focused 5-device/page picker retained with shared alias labels, independent `selectionRevision` fencing external ABA switches while allowing same-card switch-back.
- **Immutable origins & authority:** Reply/queue/approval/settings/schedule/file origins stay independent of active selection; aliases are display-only; legacy peers work without rebind/upgrade; no unsupported thread rename or offline destructive queue.
- **Multi-device schedule isolation:** Same-chat scheduled results from multiple devices with colliding native IDs deliver independently without changing active selection.
- **Release `1.6.316` & documentation hygiene:** All three `package.json` manifests and `package-lock.json` entries match `1.6.316`; `CHANGELOG.md` and `RELEASE_NOTES_ZH.md` pre-`1.6.316` entries are byte-identical to `37dc04f1dbbf9760415d634ce01d49db231899e7`; `README.md` and `README_ZH.md` retain exact 155/155 heading-level parity; `git diff --check` is clean.

---

## Independent Verification Run (Linux x64, Node v22.23.5)

All builds and tests ran standalone and sequentially (native helper built first, zero concurrent build/test execution; zero crashes):

1. `npm ci --ignore-scripts --no-audit --no-fund --silent` — passed.
2. `npm run build -w @yu_robotics/remote-cli` (native helper `managed_native.node` + TS + `build-release-notes.cjs`) — passed.
3. `npm run build -w @yu_robotics/remote-cli-router` (TS + `build-tips.cjs`, 30 tip illustrations packaged) — passed.
4. `npx tsc --noEmit -p packages/router/tsconfig.json` — passed.
5. Router targeted suites (`npm test -w @yu_robotics/remote-cli-router -- --silent --maxWorkers=2 --minWorkers=1` across 16 files: `AdaptiveDeviceLayout`, `UnifiedThreadManager`, `DevicePicker`, `DeviceMetadataFile`, `DevicePresentationStore`, `DeviceThreadCatalogStore`, `MultiDeviceFoundation`, `FeishuLongConnHandler`, `RouterServer.threadSelection`, `server`, `server-recipient-ownership`, `server-schedule-results`, `output/InlineFileCards`, `output/OutputTransfers`, `WorkerContextCards`, `tips/TipCatalog`): **16 files / 1,262 tests passed**.
6. CLI wire/compatibility suites (`npm test -w @yu_robotics/remote-cli -- --silent --maxWorkers=2 --minWorkers=1 tests/WebSocketClient.test.ts tests/compatibility/protocol-compat.test.ts`): **2 files / 50 tests passed**.
7. Direct adversarial runtime probes against compiled `packages/router/dist/`: verified **B1**, **B2**, **B3**, **B4**, **NB2**, **NB5**, and **Kimi UTF-8** (5.95 MB CJK+emoji+worker ordinary & file-reserved splits, exact 2,849,999 / 2,850,000 / 2,850,001 file boundaries, dual-block multibyte split, and transport-level rejection of >2,900,000-byte payloads).
8. Scoped scans over intended non-`output/` delta (`37dc04f1dbbf9760415d634ce01d49db231899e7..HEAD -- ':!output/'`): version sync, pre-`1.6.316` release-note immutability, README 155/155 heading parity, `git diff --check`, and privacy/language checks all passed.

---

## Remaining Limitations & Pre-Release Gates

- **Historical concurrent-build SIGSEGV:** Remains disclosed and unexplained in `output/multi-device-thread-card/adaptive-implementation-report.md` and `output/multi-device-thread-card/adaptive-gate-fixes-report.md`. No crash occurred during any standalone sequential build or test run in this recheck, but causality of the earlier concurrent run is not claimed.
- **Unverified platforms & live integrations:** Native **macOS** and native **Windows** builds/tests, as well as **live Feishu desktop/mobile rendering and real callback latency**, were not executed here and remain required CI/acceptance gates before publication/local deployment.
- **Coverage scope:** This recheck ran 16 targeted Router files (1,262 tests) and 2 CLI wire/compat files (50 tests) plus direct `dist/` probes; the full 87-file Router suite (2,583 tests), 9-file CLI suite (719 tests), and module coverage percentages (>80% across all metrics) are worker-reported evidence from `output/multi-device-thread-card/adaptive-gate-fixes-report.md`.
- **Privacy boundary:** The privacy scan covered only the intended 95-file non-`output/` delta and this report; it is not an audit of pre-existing repository history, binary assets, or excluded untracked `output/` snapshots.
