# Adaptive release-gate fixes — 1.6.316

Scope: fixes on the supplied isolated checkpoint. No commit, push, publication, deployment, live Feishu/device action, credential access, or service change. Current AGY/Kimi approval is not claimed; both coordinator rechecks remain required. Stage 2 deployment remains coordinator-local only, with PS2 excluded.

## Finding dispositions

| Finding | Correction and regression evidence |
| --- | --- |
| B1 | Adaptive patches use worker decoration, table normalization, delivery diagnostics, Markdown/table fallback and the existing inline-file write path. Only confirmed patches remember worker authority. Post-bind response refresh skips network patches without allocation/probes. Actual-handler tests preserve pending, cleared and failed worker status plus attribution; fallback and unknown patch responses are exercised. |
| B2 | Initial/final packing and adaptive patching share 180 ordinary / 140 file-reserved base node limits. InlineFileCards keeps its existing 168-base / 180-final limits. Bind recalibrates controls against the actual delivered final chunk. Actual delivery tests cover 165, 168, 169, 177 and 180 nodes with and without inline files, later adaptive refresh, source/file anchors and complete output retention. |
| B3 | Capture callback-current authority before action execution clears offers. Actual handler tests cover slow expand, offline, refresh and detail, both successful and failed outcomes, bounded pending acknowledgement, and unchanged selection. |
| B4 | Preserve shared mutation promise identity and deduplicate delayed notification attachment with a WeakSet. Real manager tests cover duplicate select/new/delete; an actual handler New test verifies one command and one delayed outcome. |
| Kimi UTF-8 blocker | Measure complete decorated serialized Card 2.0 bodies with Buffer.byteLength, including wrappers, repeated headers and continuation indicators. Split oversized individual Markdown without cutting surrogate pairs or losing text; avoid header-only pages. Final transport rejects oversized bodies. Tests cover 2,899,999 / 2,900,000 / 2,900,001-byte multibyte bodies and oversized Markdown delivered with repeated source headers and intact final controls. File-reserved bodies also respect InlineFileCards' existing 2,850,000-byte admission. |
| NB1 | Offline response navigation is mutually exclusive with the online view entry; single-page replies omit Page 1 / 1. |
| NB2 | Alias errors retain actionable syntax, selector, validation or persistence guidance; alias-clear reports cleared. |
| NB3 | All seven mutation paths distinguish saved selections/aliases or dispatched commands from subsequent patch failure and explicitly prohibit repeating the action. Tests verify durable selection/alias effects or single command dispatch. |
| NB4 | Source switches check registered ownership/current connection, stopping and probe saturation before reserving intent. Integration tests preserve an existing intent on all three refusal paths. |
| NB5 | Top-level /thread matching is case/whitespace consistent; create failure replies explicitly. Discarded compact groups no longer retain inaccessible offers; removed unused finalization variable. |
| Inventory ambiguity | Corrected the earlier implementation report: two illustration topics changed against the immediate adaptive baseline, while four topics changed against published main (named-project-thread, reply-in-original-thread, codex-weekly-reset-notice, codex-banked-reset-notice). Historical reviews remain untouched. No artwork changes were needed for this fix pass. |

Ownership/card epochs, selection revision fencing, immutable reply origins, same-card picker switch-back, uncertain-write handling and same-chat scheduled-result collision isolation remain on their existing contracts. No schema, protocol, selection policy or schedule-routing changes were introduced.

## Verification

Native execution: Linux x64, Node 22.23.5. Full workspace build and standalone Router typecheck passed. Affected CLI: **9 files / 719 tests passed**. Full Router: **87 files / 2,583 tests passed**, including all new gate regressions. The final older-server-fixture shape check also passed its 165-test suite. No crashes occurred in these standalone build/test runs.

Coverage measures all three runtime files changed in this fix pass, using the full Router suite (not just added lines and not a claim about the complete earlier feature delta):

| Runtime scope | Statements | Branches | Functions | Lines |
| --- | ---: | ---: | ---: | ---: |
| UnifiedThreadManager.ts | 98.36% | 91.57% | 98.27% | 98.36% |
| FeishuLongConnHandler.ts | 93.41% | 89.01% | 93.18% | 93.41% |
| server.ts | 97.39% | 89.64% | 84.32% | 97.39% |
| Combined | 95.72% | 89.67% | 89.60% | 95.72% |

Every changed runtime module exceeds 80% in every metric. `git diff --check`, version synchronization, published release-entry preservation, README structural parity and the scoped privacy/language scan passed.

Commands (from repository root; logs and raw coverage are not deliverables):

```sh
npm ci --ignore-scripts --no-audit --no-fund --silent
npm run build:native -w @yu_robotics/remote-cli
npm test -w @yu_robotics/remote-cli-router -- --silent --maxWorkers=2 --minWorkers=1 FeishuLongConnHandler.test.ts UnifiedThreadManager.test.ts RouterServer.threadSelection.test.ts
npm run build
npm test -w @yu_robotics/remote-cli-router -- --silent --maxWorkers=2 --minWorkers=1 --coverage --coverage.include=src/binding/UnifiedThreadManager.ts --coverage.include=src/feishu/FeishuLongConnHandler.ts --coverage.include=src/server.ts --coverage.reporter=json-summary --coverage.reporter=json --coverage.reporter=text
npm test -w @yu_robotics/remote-cli -- --silent --maxWorkers=2 --minWorkers=1 WebSocketClient.test.ts compatibility/protocol-compat.test.ts MessageHandler.test.ts MessageHandler.concurrency.test.ts MessageHandler.recovery.test.ts MessageHandler.schedule.test.ts MessageHandler.settings.test.ts thread/ThreadManager.test.ts ScheduleDeliveryClient.test.ts
npx tsc --noEmit -p packages/router/tsconfig.json
git diff --check
```

The full Router run includes schedule collision/retry/labels/unchanged-selection, picker switch-back/external fencing, quoted-route ownership, settings/approvals/files and sidecar uncertainty regressions. New fixtures use synthetic identities, canonical temporary directories and portable Node APIs. Existing mocked platform coverage is distinct from native OS execution.

Earlier focused runs found obsolete assertions for intentionally skipped patches and improved error messages, and incomplete newly added synthetic fixtures; these were corrected. The first full runs exposed an older server mock without registered-connection/catalog authority; its fixture now models admission while preserving the persistence-before-resolution assertion. No production guard was weakened. Native helper builds ran before tests, never concurrently. The earlier historical concurrent-build SIGSEGV remains unexplained; this fix pass does not claim its cause.

## Exact changed paths

- packages/router/src/binding/UnifiedThreadManager.ts
- packages/router/src/feishu/FeishuLongConnHandler.ts
- packages/router/src/server.ts
- packages/router/tests/UnifiedThreadManager.test.ts
- packages/router/tests/FeishuLongConnHandler.test.ts
- packages/router/tests/RouterServer.threadSelection.test.ts
- packages/router/tests/server.test.ts
- docs/multi-device-thread-design.md
- README.md
- README_ZH.md
- packages/cli/README.md
- packages/router/README.md
- CHANGELOG.md
- RELEASE_NOTES_ZH.md
- output/multi-device-thread-card/adaptive-implementation-report.md
- output/multi-device-thread-card/adaptive-gate-fixes-report.md

## Delivery, privacy and remaining gates

All manifests and applicable lockfile entries remain synchronized at unreleased 1.6.316. Published 1.6.315 and older changelog/release entries remain byte-identical to published main. All four READMEs receive the same English clarification; the root pair retains matching 155-heading level sequences. Design v4 invariants remain intact; gate-review history is not rewritten.

Reviewed this exact source/test/documentation/report delta. Added-line scans checked private home paths, IPv4 literals, private-key/token markers and unauthorized Chinese text; fixtures and report values are synthetic. No unrelated output snapshots or generated assets were modified. This is not a privacy audit of checkpoint history or pre-existing binaries. The coordinator must selectively integrate the listed paths and inspect the exact staged/outgoing release set; never publish or merge the managed checkpoint wholesale. Existing unrelated private artifacts must remain excluded.

Native Linux x64 only. Native macOS/Windows and live Feishu desktop/mobile rendering, transport latency and real-device acceptance remain unverified. Application acknowledgement timing is tested with synthetic timers, not live callback timing. AGY and Kimi must re-review the integrated changes before release. No reviewer approval or deployment readiness is asserted here.
