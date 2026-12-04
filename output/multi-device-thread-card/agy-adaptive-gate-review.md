# AGY Independent Release Gate Review — Stage 2 Adaptive Multi-Device / Thread UI (1.6.316)

- **Verdict:** `REQUEST CHANGES`
- **Reviewed Target:** `HEAD` (`36a3d4f4c6af026a4acf24ec9509298a9a132b3f`) vs. Stage 1 `main` (`37dc04f1dbbf9760415d634ce01d49db231899e7`), complete non-`output/` delta (95 files, +4792/-688)
- **Design Reference:** `docs/multi-device-thread-design.md` (proposal v4)
- **Implementation Evidence Reviewed:** `output/multi-device-thread-card/adaptive-implementation-report.md` plus direct source, test, build, and synthetic runtime verification

---

## Executive Summary

The multi-device storage foundation, version-1 compatibility, composite `executionKey(deviceId, messageId)` isolation, `/device` picker preservation, sidecar durability, proactive device labeling, release metadata (`1.6.316`), documentation parity, Tips packaging, and privacy/language hygiene are strong.

However, direct code inspection and synthetic reproductions against the compiled `packages/router/dist/` artifacts uncovered **four release-blocking runtime defects** in the Stage 2 adaptive response/manager control path that are missed by the current mocked tests:

1. **Worker context controls are immediately stripped of device attribution and status** on every finalized delegation response card because `patchAdaptiveControls` bypasses `workerContexts.decorate()` and `sendCardRequest`, and `bindResponse` triggers an unconditional post-finalize patch.
2. **Single-card responses in the 169–180 tagged-node band immediately self-retire and emit false refresh error messages** (even for single-device users) due to a budget ceiling mismatch between `_finalizeStreamingMessage` (168), `splitElementsIntoChunks` (180), and `patchAdaptiveControls` (168).
3. **Slow navigation/refresh callbacks (`expand`, `collapse`, `offline`, `overview`, `refresh`, manager `detail`) silently suppress their follow-up notifications** because `handleCardAction` calls `threadManager.action(...)` before `threadManager.callbackCurrent(...)`, clearing `card.offers` synchronously before `callbackCurrent` resolves the offer.
4. **Double-clicked slow mutations emit duplicate follow-up notifications** because `action()` returns the shared `offer.receipt` promise into multiple `acknowledge()` calls, each attaching its own notification handler.

There are also five non-blocking defects (response-card offline button duplication, `/device alias` error swallowing, misleading post-mutation patch failure wording, premature intent reservation in `onCardSwitchThread`, and unhandled top-level `/thread` open errors) recommended for cleanup in the same fix pass.

---

## Blocking Issues

### B1 (High — Card Integrity): `patchAdaptiveControls` strips `WorkerContextCards` decoration and bypasses `sendCardRequest`

- **Locations:**
  - `packages/router/src/feishu/FeishuLongConnHandler.ts:2449-2461` (`patchAdaptiveControls`)
  - `packages/router/src/feishu/FeishuLongConnHandler.ts:2265-2274` (`_finalizeStreamingMessage`)
  - `packages/router/src/binding/UnifiedThreadManager.ts:225-231, 346-360` (`bindResponse` -> `refresh`)
- **Root Cause:**
  - During `_finalizeStreamingMessage`, initial delivery goes through `sendCardRequest` (`packages/router/src/feishu/FeishuLongConnHandler.ts:1790-1806`), which calls `this.workerContexts?.decorate(body)` (injecting source device attribution and control state/errors into `wc_*` controls) and persists the decorated payload via `workerContexts.remember()`.
  - `state.baseElements` saved at `FeishuLongConnHandler.ts:2265-2267` retains the **undecorated** raw elements.
  - Immediately after delivery, `bindResponse()` calls `this.refresh(card)` (`UnifiedThreadManager.ts:230`). Even when `devices` to allocate/probe is empty (`card.visible = []` for 1 online device or 3+ online devices with collapsed remote groups), `refresh()` unconditionally runs `this.publish(card, revision, () => this.render(card))` (`UnifiedThreadManager.ts:357-358`), invoking `patchAdaptiveControls()`.
  - `patchAdaptiveControls()` builds raw JSON from undecorated `state.baseElements` and calls `patchAssistantCard()` directly, bypassing `sendCardRequest` (`workerContexts.decorate()`, `limitCardTables()`, plain-text fallback, and `cardDiagnostics`), then overwrites `workerContexts.remember()` with the undecorated content.
- **Reproduction Evidence (compiled `packages/router/dist/`):**
  - Finalizing a synthetic response card containing `workerContextControl(wcId)` yielded two Feishu `patch` calls:
    - `patch[0]` (initial finalize): `wc_` column elements = `["button:Clear context", "markdown:Device: DEV-A"]`.
    - `patch[1]` (immediate automatic post-finalize `bindResponse` refresh): `wc_` column elements = `["button:Clear context"]` — the `Device: DEV-A` attribution (and any pending/cleared/error state) was wiped out immediately.
- **Required Fix:**
  - Route `patchAdaptiveControls` through `sendCardRequest` (matching `refreshThreadSwitchButtons` at `FeishuLongConnHandler.ts:2477-2481`) or explicitly apply `limitCardTables` and `this.workerContexts?.decorate(...)` before `patchAssistantCard`, storing the decorated payload in `workerContexts.remember()` only on confirmed `result?.code === 0`.
  - In `UnifiedThreadManager.refresh(card)` (`UnifiedThreadManager.ts:346-362`), skip the no-op post-bind `publish()` when no binding allocation or live inventory probe ran (avoiding an unconditional redundant Feishu `PATCH` after every single finalized response card).
  - Add a regression test verifying that worker context decoration survives `bindResponse` and adaptive control patches (expand/collapse/refresh).

---

### B2 (High — Card Budget / Availability): 169–180 tagged-node single-card responses immediately fail refresh, retire controls, and spam error notices

- **Locations:**
  - `packages/router/src/feishu/FeishuLongConnHandler.ts:144` (`CARD_ELEMENT_LIMIT = 180`), `1543-1544`, `1727` (`splitElementsIntoChunks`)
  - `packages/router/src/feishu/FeishuLongConnHandler.ts:2213-2218` (`nodeBudget` clamping in `_finalizeStreamingMessage`)
  - `packages/router/src/feishu/FeishuLongConnHandler.ts:2454` (`patchAdaptiveControls` hard 168-node check)
  - `packages/router/src/binding/UnifiedThreadManager.ts:208-211, 230, 357-362`
- **Root Cause:**
  - `_finalizeStreamingMessage` sets `budget = this.inlineFiles?.hasRoot(messageId) ? 140 : 168` and clamps `nodeBudget` upward with `Math.max(minimum, Math.min(100, budget - cardNodes(finalElements)))` (`FeishuLongConnHandler.ts:2213-2216`). When `budget - cardNodes(finalElements) < minimum` (for example, 10 threads give `minimum = 39 + 14 = 53`), `finalElements + controls` can land between **169 and 180** tagged nodes.
  - Because `splitElementsIntoChunks` checks `CARD_ELEMENT_LIMIT = 180` (`FeishuLongConnHandler.ts:144, 1727`), cards with 169–180 tagged nodes are **not** split. All 169–180 nodes stay on card 0.
  - Immediately after delivery, `bindResponse()` invokes `refresh()` -> `patchAdaptiveControls()`, which rejects `cardNodes([...state.baseElements, ...controls]) > 168` (`FeishuLongConnHandler.ts:2454`) with `'Open /thread for more device controls.'`.
  - `publish()` sets `card.patchFailed = true` and deletes the card from `this.responses` (`UnifiedThreadManager.ts:209-210`), immediately invalidating all adaptive buttons on the card, and `refresh()`'s `.catch()` sends `'Device controls could not be refreshed. Retry /thread.'` to the user — even with only 1 device online.
  - Additionally, when a long response *does* split across continuation cards, `card.response.nodes`/`bytes` remains sized to pre-split `finalElements` rather than the actual last chunk's `state.baseElements`.
- **Reproduction Evidence (compiled `packages/router/dist/`):**
  - Finalizing a 124-markdown-block response with 10 threads on a single device produced 177 tagged nodes (`needsSplitting = false`, 1 card). Immediately after finalization, `manager.hasResponse('card-172')` became `false` and the user received `['Device controls could not be refreshed. Retry /thread.']`.
- **Required Fix:**
  - Unify the card-splitting limit and `patchAdaptiveControls` limit (either allow `patchAdaptiveControls` up to the same effective ceiling used by `splitElementsIntoChunks` — `180` without inline files / `140` with inline files — or force splitting at `168` whenever adaptive controls are attached), and calibrate `card.response.nodes`/`bytes` in `bindResponse` from the actual delivered last card's `baseElements`.
  - Add a boundary test covering responses at 165–180 tagged nodes (with and without inline files).

---

### B3 (High — Callback Lifecycle): `callbackCurrent` runs after `threadManager.action(...)`, silently suppressing slow navigation/refresh outcomes

- **Locations:**
  - `packages/router/src/feishu/FeishuLongConnHandler.ts:2522-2526` (`handleCardAction`)
  - `packages/router/src/binding/UnifiedThreadManager.ts:263, 299, 365-376, 411-416, 489-501`
- **Root Cause:**
  - `FeishuLongConnHandler.ts:2525` calls `this.threadManager.action(...)` **before** line 2526 evaluates `this.threadManager.callbackCurrent(...)`.
  - For `expand`, `collapse`, `offline`, `overview`, `refresh`, and manager-card `detail`, `action()` synchronously enters `perform()` (`UnifiedThreadManager.ts:489-497`) and calls `this.render(card)` before its first `await` settles.
  - Both `renderResponse(card)` (`UnifiedThreadManager.ts:263`) and `render(card)` (`UnifiedThreadManager.ts:299`) synchronously call `card.offers.clear()`.
  - By the time `FeishuLongConnHandler.ts:2526` invokes `callbackCurrent()`, `card.offers.get(payload?.op)` is already `undefined`, so `current()` permanently evaluates to `false`.
  - Whenever `patch` (or `expand`'s fallback `this.open(...)` at `UnifiedThreadManager.ts:499`) exceeds 1100 ms, `acknowledge()` tells the user `"Verification is pending. The confirmed outcome will follow; do not repeat the action."` and then silently discards both success and error follow-up notifications.
  - Existing tests (`packages/router/tests/UnifiedThreadManager.test.ts:491-512`) only exercised `new` (a mutation that yields on `await this.inventory(...)` before `render()`), missing all non-mutation navigation ops.
- **Reproduction Evidence (compiled `packages/router/dist/`):**
  - Executing `manager.action` then `manager.callbackCurrent` on an `expand` offer with a slow rejecting `patch` produced: `current() = false`, ack toast = `'Verification is pending. The confirmed outcome will follow; do not repeat the action.'`, follow-up notices delivered = `[]` (expected 1 failure notice).
- **Required Fix:**
  - Evaluate `const current = this.threadManager.callbackCurrent(openId, cardId, payload)` **before** calling `this.threadManager.action(...)` (and `shortcut(...)` / `open(...)`) in `FeishuLongConnHandler.ts:2522-2526`.
  - Add regression tests in `FeishuLongConnHandler.test.ts` / `UnifiedThreadManager.test.ts` for slow `expand`, `offline`, and `refresh` callbacks (both eventual success and eventual failure).

---

### B4 (High — Callback Lifecycle): Double-clicking a slow mutation sends duplicate follow-up notifications

- **Locations:**
  - `packages/router/src/binding/UnifiedThreadManager.ts:365-376` (`acknowledge`)
  - `packages/router/src/binding/UnifiedThreadManager.ts:424` (`if (mutation && offer.receipt) return offer.receipt;`)
  - `packages/router/src/feishu/FeishuLongConnHandler.ts:2525-2526`
- **Root Cause:**
  - When a slow mutation (`select`, `new`, `alias-save`, `alias-clear`, `confirm-clear`, `confirm-delete`, `abort`) is still running and the user clicks the same button again, `action()` coalesces execution by returning the existing `offer.receipt` promise.
  - However, `FeishuLongConnHandler.ts:2526` passes that promise into a second `acknowledge()` invocation, which independently races the 1100 ms timer and attaches a second `.then(...)` notification callback (`UnifiedThreadManager.ts:372-374`).
  - When the single underlying mutation settles, `this.deps.notify(...)` is called once per slow click, producing duplicate user notifications (contrary to `docs/multi-device-thread-design.md` non-duplication requirements and `DevicePicker.ts:154`).
- **Reproduction Evidence (compiled `packages/router/dist/`):**
  - Two concurrent `action` + `acknowledge` calls on a slow `new` offer yielded `notices.length = 2`: `['Creating a thread on DEV-B.', 'Creating a thread on DEV-B.']`.
- **Required Fix:**
  - Deduplicate follow-up notification attachment per operation promise (for example via a `WeakSet<Promise<unknown>>` in `acknowledge()`), or return an immediate in-progress message on duplicate `offer.receipt` callbacks without registering a second follow-up notifier.
  - Add a regression test verifying that double-clicking a slow `select`/`new`/`confirm-delete` produces at most one delayed notification.

---

## Non-Blocking Issues

### NB1 (Medium — Response Card UI): Offline response view renders both `Online devices` and `Offline devices (N)` simultaneously, and every response card appends `Page 1 / 1`

- **Location:** `packages/router/src/binding/UnifiedThreadManager.ts:274-276`
- **Details:** Unlike manager cards (`UnifiedThreadManager.ts:335-336`, which use `if (card.offline) ... else if (layout.offlineCount) ...`), `renderResponse` uses two independent `if` checks, rendering both `Online devices` and `Offline devices (1)` buttons at the same time when viewing offline devices on a response card (reproduced against `dist/`). Line 276 also unconditionally renders `Page 1 / 1` on every single response card even when `layout.pages === 1`, adding noise and consuming a node on every reply.
- **Fix:** Use `if (card.offline) ... else if (layout.offlineCount) ...` in `renderResponse`, and omit `Page 1 / 1` on response cards when `layout.pages <= 1`.

### NB2 (Medium — CLI/Chat UX): `/device alias` and `/device alias-clear` swallow validation/selector errors and mislabel clear success

- **Location:** `packages/router/src/feishu/FeishuLongConnHandler.ts:799-806, 833-836`
- **Details:** Validation and selector errors thrown at lines 800, 803, and `packages/router/src/server.ts:234-235` (`'Use /device alias...'`, `'Device aliases cannot contain...'`, `'Unknown device selector...'`, `'Alias was not saved...'`) are caught by `catch (error)` at line 833 and replaced with `'❌ Error processing device command, please try again later'` (reproduced against `dist/`). Additionally, `/device alias-clear <selector>` replies `'Device alias saved.'` instead of `'Device alias cleared.'`.
- **Fix:** Handle alias subcommand errors in a dedicated `try/catch` that replies with the actionable error message, and reply `'Device alias cleared.'` for `alias-clear`.

### NB3 (Medium — Post-Commit Error Honesty): Card-patch failure after durable mutation/dispatch misleads the user to "Retry the control"

- **Locations:** `packages/router/src/binding/UnifiedThreadManager.ts:437-453, 484-487`; `packages/router/src/feishu/FeishuLongConnHandler.ts:1943`
- **Details:** After `select`, `new`, `alias-save`, `alias-clear`, `abort`, `confirm-clear`, or `confirm-delete` has already committed durably or dispatched its CLI command, a failure in the subsequent `publish()` propagates `'Card update was not confirmed. Retry the control.'` (from `updateApprovalCard`) or `'Reply controls update was not confirmed. Reopen /thread.'`. Unlike `DevicePicker.ts:195` (`'Selection was saved, but the card could not be confirmed. Open /device to verify.'`), this hides that the mutation already succeeded/dispatched and suggests retrying.
- **Fix:** Catch `publish()` failures separately after commit/dispatch and report an explicit post-commit message (e.g., `'<action result>, but the card could not be confirmed. Reopen /thread to verify.'`).

### NB4 (Medium — Intent Fencing): `onCardSwitchThread` reserves selection intent before offline/busy guards

- **Location:** `packages/router/src/server.ts:534-555`
- **Details:** `this.selections.reserveIntent(openId)` runs at line 537 before checking `this.stopping || !this.canRequestInventory(openId)` (line 540) or verifying an online connection for `source.deviceId`. Clicking `switch_thread` on an offline source card or when probes are saturated can supersede a concurrent valid selection or `/thread new` intent on another online device (unlike `UnifiedThreadManager.select` at `UnifiedThreadManager.ts:378-381`, which validates online status before `beginIntent`).
- **Fix:** Check `this.stopping`, `this.connectionHub.getRegisteredConnection(source.deviceId)` online/current state, and `this.canRequestInventory(openId)` before calling `reserveIntent(openId)`.

### NB5 (Low — Error Handling & Cleanup): Unhandled top-level `/thread` open failure and minor dead/retained state

- **Locations:**
  - `packages/router/src/feishu/FeishuLongConnHandler.ts:524-526`: If `this.threadManager.open(openId)` throws (e.g., Feishu `create` fails), `handleCommand` does not reply to the user with an error notice; `['/thread', '/thread list'].includes(content.trim())` is also case-sensitive unlike line 528.
  - `packages/router/src/binding/UnifiedThreadManager.ts:285-287`: If `compact` also fails `withinCardBudget`, the offers created by `this.group(card, item.deviceId, false)` on line 286 are not removed from `card.offers` (bounded by 300).
  - `packages/router/src/feishu/FeishuLongConnHandler.ts:2198`: Unused `const remote: any[] = []`.

---

## Verified Areas (Passing Checks)

- **Adaptive Layout & Threshold Rules (`packages/router/src/binding/AdaptiveDeviceLayout.ts`):** Counts owned registered online devices (including legacy credentialless peers); 1–2 online expand all; 3+ keep source/current expanded and fold others; offline devices isolated behind `Offline devices (N)`; 5 devices/page pagination; non-selection navigation preserves active binding/thread.
- **Stage 1 `/device` Picker Preservation (`packages/router/src/feishu/DevicePicker.ts`, `packages/router/src/feishu/FeishuLongConnHandler.ts:781-782`):** Retains focused 5-device/page picker, shared alias labels via `deviceLabel`, `selectionRevision` fencing external selections while preserving same-card switch-back, and text-list fallback on card creation failure.
- **Storage Durability, Compatibility & Security (`JsonStore.ts`, `DeviceMetadataFile.ts`, `DevicePresentationStore.ts`, `DeviceThreadCatalogStore.ts`, `ConnectionHub.ts`):**
  - Preserves version-1 `bindings.json` schema and `scheduleEpoch`; verified with `PriorBindingReader` fixture.
  - Credentialless legacy peers remain usable without rebind or CLI upgrade; hostname enrichment is strictly gated on authenticated registration (`packages/router/src/server.ts:1161-1168`).
  - Sidecars use atomic write + uncertain-state fencing and perform no render-time disk writes.
- **Composite Execution Identity & Multi-Device Isolation (`ExecutionKey.ts`, `server.ts`, `InlineFileCards.ts`, `OutputTransfers.ts`):** Execution maps, inline file parents, output transfers, and approval migration maps are keyed by `executionKey(deviceId, messageId)`; multi-device scheduled results with colliding native IDs deliver independently without changing active selection.
- **Origin Preservation & Proactive Attribution (`MaintenanceCards.ts`, `ApprovalCards.ts`, `SettingsCards.ts`, `ScheduleCards.ts`, `OutputFileCards.ts`, `AutomaticFileEnrollment.ts`, `ScheduledResultCard.ts`, `server.ts:1545-1554`):** Historical replies, queues, approvals, settings, schedules, and file controls remain bound to their original device/thread; unmapped quoted parents fail cleanly with an explicit notice; quota/banked-reset notices keep unchanged wire format and display reporting device, `Received at` UTC time, and non-additive guidance.
- **Release `1.6.316`, Documentation, Tips, Privacy & Portability:**
  - `package.json`, `packages/cli/package.json`, `packages/router/package.json`, and `package-lock.json` all match `1.6.316`.
  - `CHANGELOG.md` and `RELEASE_NOTES_ZH.md` pass `build-release-notes.cjs`; all `1.6.315` and older entries are byte-identical vs. `37dc04f1dbbf9760415d634ce01d49db231899e7`.
  - `README.md` and `README_ZH.md` have exact 155/155 heading-level parity; `packages/cli/README.md` and `packages/router/README.md` are aligned.
  - Tips catalog, SVGs, PNGs, preview HTML, and zip package build cleanly (30 illustrations) and pass `TipCatalog.test.ts` (59 tests).
  - Scoped diff scans found zero unapproved Chinese lines in source/tests/technical docs, zero private home paths/IPv4s/identifiers/tokens in added lines, and zero hardcoded `/tmp`/`/var`/POSIX-only test patterns in added test lines.

---

## Verification Executed on This Checkout (Linux x64, Node v22.23.5)

1. **Dependencies & Full Workspace Builds (Passed):**
   - `npm ci --ignore-scripts --no-audit --no-fund --silent`
   - `npm run build -w @yu_robotics/remote-cli-router` (compiled TS + packaged 30 tip illustrations)
   - `npm run build -w @yu_robotics/remote-cli` (built native helper `managed_native.node`, compiled TS, validated release notes)
2. **Targeted Synthetic Test Suites (Passed):**
   - Router (`npm test -w @yu_robotics/remote-cli-router -- ...` across 15 affected test files: `AdaptiveDeviceLayout`, `UnifiedThreadManager`, `DevicePicker`, `DeviceMetadataFile`, `DevicePresentationStore`, `DeviceThreadCatalogStore`, `MultiDeviceFoundation`, `FeishuLongConnHandler`, `RouterServer.threadSelection`, `server-recipient-ownership`, `server-schedule-results`, `output/InlineFileCards`, `output/OutputTransfers`, `WorkerContextCards`, `tips/TipCatalog`): **15 files / 1046 tests passed**.
   - CLI (`npm test -w @yu_robotics/remote-cli -- tests/WebSocketClient.test.ts tests/compatibility/protocol-compat.test.ts`): **2 files / 50 tests passed**.
3. **Synthetic Defect Reproductions against `packages/router/dist/`:**
   - Confirmed **B1** (worker context decoration wiped on post-finalize refresh), **B2** (177-node single card self-retires and sends refresh failure notice), **B3** (`expand` `callbackCurrent` returns `false` and suppresses slow failure notice), **B4** (double-clicked slow `new` emits 2 identical notices), **NB1** (offline response view renders both `Online devices` and `Offline devices (1)`), and **NB2** (`/device alias` bad selector returns generic error).

---

## Limitations & Unverified Gates

- **Prior Concurrent-Rebuild SIGSEGV:** `output/multi-device-thread-card/adaptive-implementation-report.md` records one earlier combined coverage run exiting with `SIGSEGV` while a separate build was concurrently rebuilding the native helper. Causality was not proven; that run was discarded. No crashes occurred during standalone builds or tests in this review checkout, but the incident should remain noted in release records.
- **Unverified Platforms & Live Integrations:** Native **macOS** and native **Windows** builds/tests were **not** executed in this review, and **live Feishu desktop/mobile rendering** (interactive Card 2.0 layout, button wrapping, toast/callback latency, mobile readability) was **not** tested. Linux mocked runs do not establish macOS, Windows, or live Feishu correctness.
- **Privacy Scope:** The privacy and language scan covered the non-`output/` delta against `37dc04f1dbbf9760415d634ce01d49db231899e7` and does not constitute an audit of pre-existing repository history or binary artifacts.
