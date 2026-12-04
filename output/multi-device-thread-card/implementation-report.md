# Unified devices and threads implementation

Implemented the remaining runtime integration on the supplied foundation/composite-execution baseline, with release metadata set consistently to 1.6.315. The approved v3 design is unchanged (SHA-256 `6199fecd4aefd791e60ab9f79644eb626443b9bf3b3c26d6228668c45e220874`). No live service, device, credential, Feishu, publication, deployment, commit or push operation was performed.

## Delivered behavior

- Router startup/binding initializes optional presentation/catalog sidecars and allocates stable labels. Authenticated hostname enrichment is separate from legacy connection admission. Durable unbind precedes optional metadata pruning. Existing v1 binding/card/output formats and ownership/schedule lifetimes remain intact.
- `UnifiedThreadManager` implements owner-bound manager/shortcut pools, one-hour expiry, independent eviction, device/thread pagination, offline/stale/unknown states, coalesced status probes (four global/two per owner; two-second deadline), aliases, exact selection/New, scoped menus, and clear/delete confirmation. Delete requires advertised explicit-thread admission; no unsupported rename/reset-credit actions were added.
- Durable seven-day source-card controls retain their original device across selection changes and Router restarts. Origin validation precedes intent reservation; live catalog/socket/generation checks precede atomic selection. Callback acknowledgement races at 1100 ms; slower operations retain their receipt and report the outcome asynchronously. Admitted durable writes retain uncertainty semantics.
- Quoted text/slash/files, queue controls and scoped menus retain original ownership-fenced routes. Unsent-command cleanup carries the captured device ID. New-thread origin is filled only from a successful complete creation result; a known existing ID cannot become a new allocation. Superseded New does not override later selection. Delete receipts have no association to the deleted thread, including fallback delivery.
- Plain resolved device labels reach response headers, reply labels, proactive cards, patches, command menus, file transfers, recovery and offline notices. Thread/cwd Markdown is escaped. Source highlighting compares device and thread. Reserved inline-file pages stay within 140 nodes and discard remote shortcuts first. Legacy notifications derive the recipient from current binding and reject payload mismatches; discarded native background notifications remain discarded.
- All four READMEs, English changelog, Chinese release summary, manifests and lockfile are updated. Five existing Tips IDs and their illustrations/gallery/archive were updated without changing subscription/seen identities. Related schedule/files/clear/abort safeguards were reviewed. The generator now supports targeted `--ids` refreshes.

## Required scheduled-result acceptance

`server-schedule-results.test.ts` adds the regression `delivers both devices to the same chat with distinct labels and preserves the complete selected route through retries` across eight backend fixtures. It uses real isolated JsonStore persistence and two simultaneously registered synthetic devices bound to one owner. Both emit the same message/occurrence identity; the nonselected device arrives first and its first finalization fails. Both eventually acknowledge independently, every result goes to the same owner with its own Laptop/Workstation and thread labels, and active device, per-device thread selections and card/schedule generations remain unchanged. These are local integration tests with mocked Feishu delivery, not live delivery evidence.

## Verification

- `npm ci --ignore-scripts --no-audit --no-fund --silent` installed locked dependencies in this checkout.
- `npm run build` passed for both workspaces, including TypeScript, release-note validation, Linux native helper build and Tips packaging (30 illustrations, 1,772,861 bytes).
- CLI: `npm test -w @yu_robotics/remote-cli -- --silent WebSocketClient.test.ts compatibility/protocol-compat.test.ts`: 50 tests passed.
- Router affected scope: 35 test files, 1,530 tests passed with no unhandled errors. Coverage: 94.67% statements/lines, 87.56% branches, 90.12% functions; all exceed the 80% thresholds. Manager coverage is 99.17% lines, 87.50% branches and 100% functions. Command below includes foundation, presentation, operation-specific controls and integrated collision/regression coverage.

```sh
npm test -w @yu_robotics/remote-cli-router -- --silent --coverage --maxWorkers=4 --minWorkers=1 \
  --coverage.include='src/{server.ts,feishu/FeishuLongConnHandler.ts,binding/UnifiedThreadManager.ts,output/OutputTransfers.ts}' \
  --coverage.reporter=text --coverage.reporter=json \
  server.test.ts RouterServer.threadSelection.test.ts RouterServer.firstEnrollment.test.ts \
  RouterServer.enrollmentConcurrency.test.ts RouterServer.files.test.ts RouterServer.automaticFileEnrollment.test.ts \
  RouterServer.taskNotification.test.ts RouterServer.imageLifecycle.test.ts server-schedule-results.test.ts \
  server-recipient-ownership.test.ts server-schedule-cards.test.ts UnifiedThreadManager.test.ts \
  FeishuLongConnHandler.test.ts compatibility/protocol-compat.test.ts CommandMenu.test.ts ConnectionHub.test.ts \
  output/OutputTransfers.test.ts output/InlineFileCards.test.ts output/InlineFileDelivery.test.ts \
  MultiDeviceFoundation.test.ts DevicePresentationStore.test.ts DeviceThreadCatalogStore.test.ts \
  DeviceMetadataFile.test.ts ThreadSelectionManager.test.ts CardThreadState.test.ts CardSource.test.ts \
  MaintenanceCards.test.ts ApprovalCards.test.ts SettingsCards.test.ts WorkerContextCards.test.ts \
  AutomaticFileEnrollment.test.ts ScheduleCards.test.ts tips/TipCatalog.test.ts RouterTips.test.ts FeishuLongConnHandler.tips.test.ts
```

- Targeted artwork command: `python3 packages/router/scripts/generate-tip-images.py --ids device-selection reply-in-original-thread named-project-thread codex-weekly-reset-notice codex-banked-reset-notice`. `build-tips.cjs` ran through the full build. Reviewed the contact sheet; all five images are 1600x1120 with no embedded PNG metadata. Archive entries are relative; catalog/asset/bounds tests pass.
- Root README heading structures match (154 headings each). `git diff --check` and exact design hash checks pass. Reviewed changed source/tests/docs and generated assets for private values; new fixtures are synthetic and no new credential/deployment data was found. This is a scoped review, not a whole-history secret audit. Interrupted-test fixture leftovers were excluded; unrelated output snapshots were preserved.

## Limits and handoff

Native execution was Linux only. Fixtures use isolated canonical temporary directories, mocked homes, portable Node APIs and closed resources; POSIX directory-fsync assertions remain narrowly platform-scoped. macOS/Windows native CI and independent implementation review remain outstanding. No live Feishu layout/delivery or device acceptance was attempted. The unrelated full test suite was not run; coverage applies to the four changed Router runtime modules, not the entire repository. One unrestricted-concurrency test attempt stalled and was stopped; the bounded-worker run is the reproducible verification command.

No intentional design scope was deferred. Account observations remain separate per device as explicitly approved; cross-device account deduplication is not implemented or claimed. Existing old-reader/output-cache downgrade restrictions are retained and documented. Source and generated deliverables are ready for coordinator review/integration; no release was published.
