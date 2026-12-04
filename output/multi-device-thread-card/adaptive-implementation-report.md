# Adaptive multi-device/thread implementation — 1.6.316

Implementation and local verification are complete on the supplied rebased baseline. No commit, push, publication, deployment, live device/Feishu operation, or service change was performed. Current AGY and Kimi implementation approval is **pending**; the historical AGY approval applies only to proposal v3. Stage 2 release/deployment remains coordinator-controlled, with PS2 excluded from that deployment.

## Delivered behavior

- `/device` and `/device list` retain the focused picker. `/thread`, `/thread list` and All devices & threads retain the unified manager.
- Count owned registered online devices, including admitted legacy peers. One/two online devices expand their groups; exactly three or more expand the source/current group and offer compact Expand controls for other devices. Offline devices have a separate entry. Device groups paginate by five; detail inventories paginate by ten.
- Ordinary response cards preserve source thread controls, their durable v1 authority, per-device New, reply origin and the thread/file anchors. Collapsed payloads contain no hidden remote thread inventories. Remote probes start only after delivery and only for visible expanded groups; output never awaits unrelated inventories.
- Presentation-only expansion, collapse, offline navigation, refresh and pagination do not select a route. Select/New reuse live catalog, connection, ownership and latest-intent checks. Existing compare-and-clear deletion reconciliation remains separate from navigation.
- Remote controls bind the owner, actual delivered card, original source lifetime, exact stored target and presentation revision. Reject callbacks without a delivered card ID, forwarded/expired/rebound targets and stale views. Patches serialize; failed/unconfirmed patches retire their controller. Slow actions retain honest pending and eventual success/failure outcomes without mistaking their own patch for external supersession.
- Remote details degrade to compact controls before consuming file/output headroom. Explicit expansion that cannot fit opens that device's dedicated detail card. The manager opener remains available. Tests exercise recursive node counts, UTF-8 bytes, ten threads/device, long results and sixteen retrievable inline files with pagination.

## Rebase reconciliation and API contract

`JsonStore.getSelectionRevision()` and the BindingManager wrapper provide process-local picker selection authority. A durable device/thread preference change advances it; failed writes do not. A picker refreshes only from its own exact committed receipt. External ABA switches or thread selection invalidate stale pickers without rotating card/schedule ownership epochs or erasing historical reply routes. Legacy opaque object keys remain supported. Persisted StoreData/CardThreadState versions stay unchanged; replacement uncertainty stays fail-closed.

The picker takes an optional plain label resolver, supplied by the handler's existing shared device-label callback. Alias/duplicate-name behavior is shared; the legacy safe label fallback remains.

`AdaptiveDeviceLayout` contains pure online/offline grouping and recursive node/byte budget helpers. `UnifiedThreadManager.responseControls(owner, sourceDevice, sourceElements, nodeBudget, byteBudget)` prepares cached controls synchronously. After durable parent registration and confirmed delivery, `bindResponse(token, deliveredCardId, patch)` binds their authority and starts bounded background probes. `refreshResponse(cardId)` updates presentation using authoritative selection. The handler wires these APIs through its original message lock and inline-file write path. The legacy recent-shortcut API now also requires the actual source card and rechecks source ownership after a delayed probe.

Reconciled old tests that expected device switches to erase reply/approval routes or `/device` to open the thread manager. Added explicit tests proving the preserved original reply route and stale external picker rejection, rather than removing those protections. New-thread dispatch leaves the manager navigable after its view updates.

## Documentation and artwork

Updated the design to v4 with the combined picker/manager authority and adaptive presentation contracts, explicitly awaiting current AGY/Kimi review. Updated all four READMEs with equivalent English additions; both root README heading-level sequences remain identical (155 headings). Extended only the 1.6.316 English/Chinese release entries; published 1.6.315 and older entries are byte-identical to the baseline. All three manifests and applicable lockfile versions were already 1.6.316 and were verified unchanged.

Updated existing `named-project-thread` and `reply-in-original-thread` Tips and their targeted SVG/PNG illustrations. Preserved their IDs/history and the published `device-selection` picker artwork. Reviewed existing schedule/files/clear/abort and account-reminder boundaries; no additional changes were necessary. Regenerated the gallery, contact sheet and archive through the sanctioned generator, then packaged Tips. Relative to the immediate rebased implementation baseline, only these two individual illustration topics changed. The complete feature delta against published main additionally includes the earlier `codex-weekly-reset-notice` and `codex-banked-reset-notice` SVG/PNG updates: four changed topics in total. Archive assets match source assets, all archive paths are relative, and the two updated images were visually inspected. These are synthetic illustrations, not runtime screenshots.

## Verification

Native execution: Linux x64, Node 22. Tests use synthetic identities and isolated canonical temporary roots; no real device/chat acceptance was attempted.

| Check | Result |
| --- | --- |
| Full Router suite, bounded workers and scoped V8 coverage | **87 files, 2,532 tests passed** |
| Affected CLI suites, bounded workers | **9 files, 719 tests passed** |
| Strengthened handler/file-pagination regression after full Router run | **274 tests passed**; production source unchanged after the full run |
| Full workspace build, including Linux native helper, both TypeScript builds, release summaries and Tips packaging | **Passed** |
| Router standalone `tsc --noEmit` | **Passed** |
| Targeted Tips catalog/artifact validation | **59 tests passed**, also included in full Router run |
| `git diff --check`, synchronized versions, published-entry preservation, README heading parity | **Passed** |

Coverage includes all six changed runtime modules: AdaptiveDeviceLayout, UnifiedThreadManager, BindingManager, DevicePicker, FeishuLongConnHandler and JsonStore. Aggregate: **95.38% statements/lines, 90.88% branches, 95.77% functions**. AdaptiveDeviceLayout: **100% in all metrics**. UnifiedThreadManager: **98.31% lines, 90.46% branches, 98.24% functions**. DevicePicker: **100% lines/functions, 96.10% branches**. Each measured module exceeds 80% in all four metrics. This is changed-module coverage, not whole-repository coverage.

Commands:

```sh
npm ci --ignore-scripts --no-audit --no-fund --silent
npm run build:native -w @yu_robotics/remote-cli
npm test -w @yu_robotics/remote-cli-router -- --silent --maxWorkers=3 --minWorkers=1 --coverage --coverage.include=src/binding/AdaptiveDeviceLayout.ts --coverage.include=src/binding/UnifiedThreadManager.ts --coverage.include=src/binding/BindingManager.ts --coverage.include=src/feishu/DevicePicker.ts --coverage.include=src/feishu/FeishuLongConnHandler.ts --coverage.include=src/storage/JsonStore.ts
npm test -w @yu_robotics/remote-cli -- --silent --maxWorkers=3 --minWorkers=1 WebSocketClient.test.ts compatibility/protocol-compat.test.ts MessageHandler.test.ts MessageHandler.concurrency.test.ts MessageHandler.recovery.test.ts MessageHandler.schedule.test.ts MessageHandler.settings.test.ts thread/ThreadManager.test.ts ScheduleDeliveryClient.test.ts
npm test -w @yu_robotics/remote-cli-router -- --silent --maxWorkers=2 --minWorkers=1 FeishuLongConnHandler.test.ts
python3 packages/router/scripts/generate-tip-images.py --ids named-project-thread reply-in-original-thread
node packages/router/scripts/build-tips.cjs
npm run build
npx tsc --noEmit -p packages/router/tsconfig.json
```

The full Router run includes same-user scheduled-result collision/retry/label/unchanged-selection coverage, ownership and quoted-route integration, settings, approvals, schedules, file delivery/enrollment, sidecar durability, and protocol compatibility. The new adaptive tests cover 0/1/2/3/4/7 devices, online-only thresholds, offline pages, unknown/failed/coalesced probes, exact remote targets, duplicate labels, actual-card admission, expiry/rebind/disconnect/restart, double clicks, delayed outcomes, serialized patches and capacity fallback.

Initial failures identified stale rebase expectations and the opaque-key regression, all corrected. The native helper was initially absent after the scripts-disabled install; native-dependent tests passed after its sanctioned build. One combined coverage process exited with SIGSEGV while a separate build was rebuilding the native helper. Causality was not established; that run was discarded. After builds finished, the complete 87-file suite and scoped coverage passed without concurrent build activity.

## Remaining gates and privacy review

This paragraph records the original implementation handoff, not the later release-gate outcome. Subsequent AGY and Kimi reviews requested changes; their historical findings remain unchanged. See `adaptive-gate-fixes-report.md` for the fixes and new verification evidence. Native macOS/Windows execution, live Feishu desktop/mobile behavior, and current AGY/Kimi implementation reviews remain unverified. Portable fixture paths and existing mocked platform cases are not substitutes for those native gates. No release readiness or current reviewer approval is claimed.

Reviewed the exact source/test/documentation changes, new modules, generated illustration text/pixels, and archive paths. Added-text scans found no private home paths, private deployment IPv4 addresses, key/token markers, or unapproved Chinese text. All added identities/paths are synthetic; raw operational logs and coverage output are not deliverables. This scoped review is not an audit or privacy guarantee for pre-existing repository history. Historical review reports and unrelated output snapshots were preserved.
