# AGY Independent Design Re-Review (Round 3)

- **Reviewed document:** `docs/multi-device-thread-design.md` (proposal v3)
- **Document SHA-256:** `6199fecd4aefd791e60ab9f79644eb626443b9bf3b3c26d6228668c45e220874`
- **Source baseline commit:** `2f559c58ab24c91eb91818917c6ccbec269655f9`
- **Verdict:** **APPROVE**

All design blockers from Rounds 1 and 2 are fully resolved in proposal v3, and no new architectural contradictions were introduced. **The complete proposal v3 design is implementable as specified with no unresolved design blockers.** Runtime implementation may proceed under the agreed identity, compatibility, persistence, and scope rules; only non-blocking implementation risks remain to verify during code execution and implementation review.

---

## Explicit Scope Confirmation: Account Reminder Boundary

**Confirmed sufficient for v1 (approved scope).**

- Existing CLIs emit local random `reminderId`/`generation` UUIDs without cross-device provider account identifiers or observation timestamps (`packages/cli/src/maintenance/SubscriptionInspection.ts:99-103`, `packages/cli/src/maintenance/BankedResetReminders.ts:46-49`); `accountKey` is strictly local-only (`packages/cli/src/maintenance/CodexQuota.ts:5-25`, `packages/cli/src/maintenance/CodexWeekly.ts:7-46`).
- Under the hard compatibility constraint that already-bound devices work without rebind or mandatory CLI upgrade, guessing same-account identity across devices would risk dropping genuine alerts for separate accounts.
- Proposal v3 (`docs/multi-device-thread-design.md:127-135`) maintains full old/new CLI compatibility by keeping the reminder wire format unchanged, labeling Router receipt time honestly as `Received at`, preserving it across retries/patches, rendering explicit non-additive per-device wording on weekly and banked notices, and scoping verified privacy-preserving cross-device aggregation to a separate future versioned protocol extension.

---

## Prior Blocker Disposition

### Round 2 Blockers

1. **Blocker R2-1 (`onCardSwitchThread` / v1 `switch_thread` & `new_thread` semantics, `requireCurrentCardDevice`, `reserveIntent` ordering, 1200 ms ack, pair-aware refresh): RESOLVED.**
   - `docs/multi-device-thread-design.md:71, 73, 149, 186` explicitly establish that both pre-existing v1 and newly rendered response-card source-device buttons (`switch_thread`, `new_thread`) authorize exclusively via durable `cardThreads[cardId]` (`openId`, `deviceId`, `epoch`, 7-day expiry), preserving post-restart durability and never reinterpreting `threadId` against the active device or a callback-supplied device ID.
   - `onCardSwitchThread` and `onCardNewThread` validate `resolveCardThread(cardId, openId)` and ownership **before** `reserveIntent(openId)`, replace `requireCurrentCardDevice`'s active-device check across `onCardSwitchThread`, `onCardNewThread`, and `handleThreadInventoryResponse` (`packages/router/src/server.ts:473-502, 534-544, 1647-1673`) with original-source ownership, connection generation, and fresh complete catalog checks, and commit via the atomic `(activeDeviceId, selectedThreadId)` mutation instead of `selectThread(requireActive: true)` (`packages/router/src/binding/BindingManager.ts:222`, `packages/router/src/storage/JsonStore.ts:316`).
   - The 1200 ms callback acknowledgement bound, device-labeled result/follow-up, and `(deviceId, threadId)`-aware `refreshThreadSwitchButtons` (which tolerates empty in-memory presentation cache after restart without revoking durable controls, matching `packages/router/src/feishu/FeishuLongConnHandler.ts:2292-2311`) are explicitly specified.

2. **Blocker R2-2 (`DevicePresentationStore` binding lifetime vs. `card` epoch scope, startup/bind suffix allocation): RESOLVED.**
   - `docs/multi-device-thread-design.md:141, 143, 187` bind `device-presentation.json` explicitly to `getCardThreadEpoch(openId, deviceId, 'schedule')` plus matching `boundAt` — matching `packages/router/src/storage/CardThreadState.ts:48-55` and `packages/router/src/storage/JsonStore.ts:409-414`, where the `schedule` epoch survives same-owner key enrollment/rotation while rotating on unbind/rebind or owner transfer.
   - `device-thread-catalogs.json` binds explicitly to `getCardThreadEpoch(openId, deviceId, 'card')`, ensuring key rotation/revocation invalidates cached inventories without erasing user aliases or suffixes.
   - `docs/multi-device-thread-design.md:28` specifies allocating missing suffixes at Router startup (after `JsonStore.initialize()`) and at bind completion, keeping synchronous card/menu rendering free of disk writes with degraded escaped full-ID fallback when optional metadata storage is unavailable.

### Round 1 Blockers & Round 2 Minor Items

- **R1 Blocker 1 (Registered bound connection vs. key-authenticated registration):** Resolved (`docs/multi-device-thread-design.md:15, 23, 34, 54, 77, 83, 117, 119, 149`). Residual `"authenticated"` wording in lines 117/119/149 is now cleanly aligned with `:15` (`packages/router/src/server.ts:973-1028, 1066-1081`, `packages/router/src/websocket/ConnectionHub.ts:12-22`).
- **R1 Blocker 2 (Queue, quoted replies, new-thread commit, deleted-thread reconciliation, button highlighting, `commitQueued` / `ReplacementUncertainty`):** Resolved (`docs/multi-device-thread-design.md:57, 59, 65-73`).
- **R1 Blocker 3 (`bindUserLocked` legacy-name preservation, version-1 binding/card rollback compatibility, sidecar isolation, alias/suffix mechanics):** Resolved (`docs/multi-device-thread-design.md:26-34, 139-151`; `packages/router/src/binding/BindingManager.ts:120-123`, `packages/router/src/storage/JsonStore.ts:44-82`, `packages/router/src/storage/CardThreadState.ts:38-72`).
- **R1 Blocker 4 (Manager entry points with offline active device, restart-safe generic opener, separate token pools, 140/168-node budgets, 1200 ms ack, scoped `CommandMenu` fresh UUID, ID-guarded `/thread delete`):** Resolved (`docs/multi-device-thread-design.md:87-100`; `packages/router/src/feishu/FeishuLongConnHandler.ts:532-537, 916-917, 1480`, `packages/router/src/output/InlineFileCards.ts:72`, `packages/cli/src/client/MessageHandler.ts:815-822, 868-878, 2484-2520`).
- **R1 Blocker 5 (Composite `(deviceId, messageId)` keys including `approvalOutputParents`/`preparedOutputParents`, `OutputTransfers`/`InlineFileCards` version-1 persistence & downgrade caveat):** Resolved (`docs/multi-device-thread-design.md:123, 125`; `packages/router/src/server.ts:140-148, 168-169, 2406-2418`, `packages/router/src/output/OutputTransfers.ts:57, 165`, `packages/router/src/output/InlineFileCards.ts:88, 105`).
- **R1 Blocker 6 (All proactive presentation surfaces, plain-text legacy `NOTIFICATION`, honest combined unmapped-parent message, non-additive reminder copy & `Received at`, header escaping):** Resolved (`docs/multi-device-thread-design.md:102, 117-121, 131`).
- **R2 Minor Item 5 (`unbindDevice`/`deleteUserBinding` immediate `commitQueued` before sidecar pruning):** Resolved (`docs/multi-device-thread-design.md:145`; `packages/router/src/storage/JsonStore.ts:365-402`).

---

## Non-Blocking Implementation Risks to Monitor

1. **Pre-dispatch catalog check on `onCardNewThread` (`docs/multi-device-thread-design.md:73`):** If `onCardNewThread` runs a live `status` probe before dispatching `/thread new`, ensure the full probe + command dispatch path stays under the 1200 ms Feishu callback acknowledgement race and never blocks a valid online device whose cached catalog is `unknown` (CLI `ThreadManager.createThread` also enforces `MAX_THREADS` authoritatively).
2. **Recent-route lifetime validation inside `device-presentation.json` (`docs/multi-device-thread-design.md:141, 147`):** Store each recent-route entry with its target device's `schedule` epoch and `boundAt` so unbinding a single device invalidates only that device's recent shortcuts on read without discarding the user's remaining recent routes for other devices.
3. **Inline-file card node headroom (`packages/router/src/feishu/FeishuLongConnHandler.ts:1480`, `packages/router/src/output/InlineFileCards.ts:72`):** When a response card carries 10 source-device thread buttons + `+ New` + 2 recent-remote shortcuts + `All devices & threads`, verify in unit tests that `reserveFiles` (140-node budget) drops remote shortcuts before breaching the 168-node `InlineFileCards.baseCard` cap and keeps `THREAD_CONTROLS_ID` anchored.
4. **Old-reader rollback fixtures (`packages/router/src/storage/JsonStore.ts:44-82`, `packages/router/src/storage/CardThreadState.ts:38-72`):** Include an automated test feeding a v3-generated `bindings.json` (with `BindingCode.deviceName`, `scheduleEpoch`, and active/selected threads) through the legacy validation predicates to verify zero epoch wipes or field rejections on downgrade.
5. **Cross-platform sidecar atomicity & permissions:** Ensure `device-presentation.json` and `device-thread-catalogs.json` reuse the repository's existing Windows-safe atomic write / `fsync` pattern (`packages/router/src/output/Durable.ts` / `packages/router/src/storage/JsonStore.ts:586-610`) and report native runner vs. mocked OS test evidence accurately at handoff.
