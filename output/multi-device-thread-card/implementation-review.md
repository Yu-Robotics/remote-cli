# Independent implementation review: unified multi-device/thread controls (1.6.315)

Reviewer: independent worker (read-only; no source, doc, test, config or asset edits).
Scope: complete change set from base `d039c322` to the reviewed checkpoint, judged against `docs/multi-device-thread-design.md` (SHA-256 `6199fecd…20874`, verified unchanged). The AGY design approval was not treated as evidence that the code is correct.

## Verdict: APPROVE — no blockers. Three Medium items should be fixed (or explicitly accepted) before release.

No defect was found in the ownership, selection, durability, composite-identity, notification-recipient, deletion-protection, token-authorization, compatibility or sidecar-lifetime invariants. The defects below are functional/UX and scope-drift issues. None lets a request reach the wrong device, thread or user, and none loses durable state.

## What was verified

Verified by reading the full source, not only the integration delta:

- **ConnectionHub generations.** Monotonic per process, instance nonce, replace/close invalidation, owner lookup via `isBoundConnectionCurrent`. Legacy credentialless peers are included; `getAuthenticatedRoute` is not used for online status.
- **Atomic selection.** `JsonStore.setDeviceThreadSelection({activate})` and `setActiveDevice` run inside `commitQueued`. A guard failure inside the FIFO means no write. `/device switch` also uses `commitQueued`. `unbindDevice`/`deleteUserBinding` use `commitQueued`.
- **Ownership vs selection.** `setUserBinding` no longer invalidates card epochs on active-device change. Unbind/rebind/revoke/key-rotation still change epochs (`CardThreadState` reconcile). `scheduleEpoch` and unknown fields are preserved (spread-based).
- **Source-card buttons.** `onCardSwitchThread`/`onCardNewThread` derive the device only from durable `cardThreads[cardId]`. Origin validation precedes `reserveIntent`. `requireCurrentCardDevice` has no active-device requirement. A fresh complete catalog and the connection generation are checked before the atomic commit.
- **New thread.** A thread is selected only when the response is successful, the catalog is complete, it contains the ID, and the ID is not in `newThreadKnownIds`. `stream_context` and `authorizeRecipientOutput` do not fill the route for `pendingNewThread`. A later response with a different thread ID breaks.
- **Quoted work.** Quoted text, slash commands, files, `humanSource` and queue actions use `routeMode` `origin`/`dispatchCurrent` with an ownership epoch plus a live connection. Parent routes are re-resolved before dispatch. Top-level work keeps its user-wide selection fence.
- **Unmapped quoted parents.** All three types return the approved combined message.
- **Composite maps.** All eight named execution maps use `executionKey(deviceId, messageId)`. I grepped the leftover raw-ID accesses and found none. `OutputTransfers` and `InlineFileCards` persist original fields and compose keys on load. Output reference IDs are random 256-bit, so `references.find(id)` cannot collide across devices.
- **Feishu idempotency.** Streaming-start cards carry no Feishu `uuid`. Schedule tool cards hash `deviceId:messageId`. Output/enrollment `uuid`s are random. Colliding native IDs from two devices therefore cannot dedupe each other.
- **Scheduled results.** `handleQueueStarted`, `finalizeStreamingMessage`, `completedTasks` and `scheduleOwnerCheck` are device-scoped and never read the active device.
- **Manager.** Owner-bound random tokens; separate 1000/20 and 2500/50 pools; 1100 ms callback race with tracked follow-up; probe caps (4/2, external accounting, queue time inside the 2 s deadline); coalescing per `(owner, device, instance, generation)`; single-use mutation receipts.
- **Deletion.** Capability-gated (`explicitThreadAdmissionV1`, socket-bound). It sends the original `threadId` plus the current exact name. The CLI's existing `Thread not found.` admission check blocks deleted/recreated same-name reuse, and the CLI name regex has no whitespace. Management receipts are never registered as thread routes, including the fallback path.
- **Sidecars.** Serialized atomic fsync writes; corrupt files are not overwritten; a failed or uncertain replacement fences that instance; lifetime is rechecked on every read and before replacement (presentation: schedule epoch + `boundAt`; catalogs: card epoch). Unknown fields are preserved. Pruning follows the durable unbind.
- **Legacy devices.** Meaningful legacy names survive re-enrollment; placeholders are treated as unnamed without rewriting; hostname persistence requires key authentication; registration never blocks on metadata.
- **Notifications.** Legacy `NOTIFICATION` derives its recipient from the current binding, rejects a mismatched `openId`, and rechecks owner and socket. Native `task_notification` is still discarded.
- **Version/docs.** Three manifests plus lockfile 1.6.315 (root, cli, router). One English changelog entry and one Chinese release entry (new `thread-controls` topic; `native-schedules` title unchanged). Four README variants carry matching new sections. The CLI genuinely changed (hostname plus capability), so the bump is justified. Tips: five IDs updated with copy consistent with the new behavior; IDs, seen history and cadence untouched.

## Findings (all non-blocking)

### 1. Medium — Alias form: after one invalid submit, "Save alias" is permanently dead and the card has no way back

- Code: `packages/router/src/binding/UnifiedThreadManager.ts:278-281` (receipt caches the first outcome, including a rejection); alias form patched at `:298-306` (elements are only markdown plus the form: no Cancel/back/overview control).
- Trigger: Edit alias → submit an empty or invalid alias (e.g. 49 characters). `setAlias` rejects. The visible Save button keeps its offer, so every retry returns the cached rejection even with a valid alias.
- Verified by an isolated probe (outside the repo): the retry with `Workstation` returned the same validation error and the label stayed unchanged. Only `/thread` (reopen) or the `/device alias …` text command recovers.
- Impact: the approved alias-editing form is unusable after a single typo, and the user is stranded on a card with no navigation.
- Minimal fix:
  - Cache a receipt only for a settled success or an admitted write, and validate the alias before consuming the single-use token.
  - Add an overview/cancel button to the alias form.
  - Regression test: invalid submit, then valid submit on the same Save button, saves the alias.

### 2. Medium (scope decision required) — Typed, quoted and scoped-menu `/thread new` now silently select the new thread and bump the user-wide intent

- Code: `packages/router/src/feishu/FeishuLongConnHandler.ts:615-620` (`creating = /^\/thread\s+new…/` → `onBeginSelection` and `pendingNewThread`), `server.ts:1392-1400` (success selects). Pinned by `RouterServer.threadSelection.test.ts:1254-1278`, which quotes `/thread new website` on device B and asserts device B becomes active.
- Trigger: any `/thread new x` — top-level, a reply to an old card of device A while B is selected, or the scoped command menu.
- Impact: a quoted or "management" reply changes the global send-next target. This contradicts the design's "A quoted reply addresses only the original card route" and "Management operations on another device do not implicitly change top-level selection". The design authorizes selection on New only for the `+ New` button and the manager.
- Before this change typed `/thread new` did not select. The change is also not documented in README/CHANGELOG, and the Tip still says to reply to the creation card.
- Recommendation: restrict the `creating` selection intent to the `+ New` button and the manager `newThread`. Typed, quoted and scoped-menu creation should keep `pendingNewThread` only for the success-only origin fill, with no selection. Alternatively, get explicit approval and document it. Add a regression for quoted `/thread new` not changing the selection.

### 3. Medium — Opening the manager can fail silently or report false success

- Code: `UnifiedThreadManager.ts:161-169` (`create()` returning `null` is ignored; no notice), `FeishuLongConnHandler.ts:2466` (the opener toast is `Device manager opened.` unconditionally), and the `/thread` text path (`handleCommand`) which only awaits `open()`.
- Trigger: a Feishu send failure or unconfirmed delivery when creating the card. Verified by probe: `open()` resolves, with zero user notifications.
- Impact: `/thread` and `/device` now route exclusively to the manager. The previous path gave a "Could not create thread controls" message; now the user sees nothing, or a success toast, with no card.
- Fix: have `openCard` throw (or notify) when the card was not created. Test: a failed create yields an explicit error.

### 4. Low — Plain-text notices contain Markdown escapes

- Code: `server.ts:202` injects the Markdown-escaped `display.label(owner, device)` into `ThreadSelectionManager`; `ThreadSelectionManager.ts:164` falls back to `escapeDeviceLabel(deviceId)`; the message is sent as `msg_type: 'text'`. The legacy `/device` switch/unbind replies also apply `escapeCardText` to a plain label before a text reply (`FeishuLongConnHandler.ts:835, 916, 966`).
- Probe: a device named `my-box.local` yields the text `my\-box\.local: The selected thread was deleted…`.
- Design: "plain-text legacy notifications receive plain text rather than Markdown syntax".
- Fix: pass the `plain` format for text sends. Test the notice text.

### 5. Low — Hostname enrichment rewrites the sidecar on every registration

- Code: `DevicePresentationStore.recordHostname` (`:108`, no change detection) via `server.ts:1163`.
- Probe: three identical reports cause three atomic replacements plus directory fsyncs.
- Impact: needless I/O on every reconnect. Each write is also another chance to fence the whole presentation sidecar on a transient disk error, which degrades all labels until a restart.
- Fix: return early (`false`) when the allocation for this lifetime already has the same hostname. Test with a rename counter.

### 6. Low — `label()` is superlinear on the streaming hot path

- Code: `DevicePresentationStore.label()` (`:82`) calls `authority.bindings()` (global scan with a per-device scan), `get()` (full sidecar `structuredClone`), and a duplicate check, on every response-card header update (`FeishuLongConnHandler.ts:1964`, per streaming update).
- Probe: 0.12 ms (20 devices), 0.77 ms (200), 26 ms (800 devices / 400 users) per call.
- Impact: it blocks the event loop at the 500 ms stream cadence in larger deployments. Typical single-user installs are unaffected. The design says synchronous render reads a prepared in-memory view.
- Fix: maintain a per-owner label snapshot invalidated by binding or sidecar changes.

### 7. Low — No background repair of a missed label allocation

- Code: the only callers are `server.ts:323` (bind completion) and `:1624` (startup).
- Impact: if the bind-time write fails, a credentialless device shows `Device ID: <full ID> (display metadata unavailable)` until a restart or an alias operation. The design asks for serialized background repair.
- Fix: retry allocation lazily when a registration or manager open observes a binding without an allocated suffix, off the render path.

### 8. Low — Downgrade note omits the second affected cache

- The old `InlineFileCards` reader also rejects cross-device duplicate message IDs (`parents.json` uniqueness), as the old `OutputTransfers` state does. README/CHANGELOG name only `output-files/state.json`.
- Impact is benign: inline controls are unavailable on the old binary, and the error is swallowed by `admitInlineParent(...).catch`.
- Fix: add the inline-card journal to the downgrade note.

### 9. Low — Manager UX and robustness nits

- **Selected-thread ID.** "Send next to" prints the raw selected thread ID rather than the name (`UnifiedThreadManager.ts:175`).
- **Header.** `patch: (card, elements) => updateApprovalCard(card, elements)` (`server.ts:221`) omits the header, so the "Devices & threads" header disappears after the first patch.
- **Swallowed patch errors.** `updateApprovalCard` does not inspect the Feishu response code (`FeishuLongConnHandler.ts:1917`), so API-level patch failures are silent. This matters because the form/top-level-button layout was not validated against live Feishu (not possible here).
- **Catalog age.** The overview rows omit catalog age (design: "catalog age" in the full manager); only the detail view shows it.
- **Duplicate attribution.** Scheduled-result cards show the device twice (response header plus the intro heading).

## Missing regressions (for the fixes above)

1. Alias retry after validation failure.
2. Quoted, typed and scoped-menu `/thread new` leaving the selection unchanged (if finding 2 is fixed).
3. Failed manager card creation surfaces an error.
4. Plain-text device-deleted notice contains no backslashes.
5. Unchanged hostname report performs no write.
6. A label-resolution budget (or a performance test) at several hundred bindings.

## Tests actually run (Linux only)

- Locked dependency install with scripts ignored. The Linux native helper was built with the package's own `build:native` script (a gitignored build output).
- Router affected scope — the same 35 files named in the implementation report, `--maxWorkers=4`:
  - First run, before the native helper existed: 1514 passed, 16 failed. All 16 failures were in `RouterServer.automaticFileEnrollment`, `output/InlineFileDelivery` and `output/OutputTransfers`, caused by the missing native manifest.
  - After building the helper, those three files were re-run: 62/62 passed.
  - Together this reproduces the report's 1530 tests passing. I did not re-run the full 35-file set after the helper existed, nor coverage.
- CLI: `WebSocketClient.test.ts` plus `compatibility/protocol-compat.test.ts`: 50/50 passed.
- Isolated probes, written outside the repository and not added to it: the alias retry, label escaping, hostname write count, manager open with failed create, and label cost vs binding count. These confirmed findings 1, 3, 4, 5 and 6.
- Not run: the root build, other packages' full suites, coverage, release-note validation.

## Limitations

- No macOS or Windows execution. The new tests appear portable (canonical temporary roots, mocked home, no hard-coded paths or separators, a narrowly platform-skipped fsync assertion), but this is unverified natively.
- No live Feishu validation. The card JSON structure (a form with a submit button, top-level buttons, patch behavior) and the 1100 ms callback behavior are unverified against the real service.
- This is not a security audit of the whole repository. I reviewed identity, authorization and privacy within the multi-device scope only.
- Account-level reminder deduplication is correctly not implemented. That matches the approved boundary and is documented.
