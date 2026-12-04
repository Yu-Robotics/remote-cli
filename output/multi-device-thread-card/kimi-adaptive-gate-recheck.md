# Stage 2 adaptive multi-device/thread UI — independent second gate recheck

## Verdict: APPROVE

The combined original feature, adaptive implementation, and gate fixes pass this implementation recheck. I found no new blocker in the reviewed paths. All prior AGY and Kimi findings have adequate code and regression dispositions. Final deployment remains subject to the separately scheduled native macOS/Windows and live Feishu gates; this approval does not claim those gates passed.

## Prior-finding dispositions

| Finding | Disposition and evidence |
| --- | --- |
| **B1 — worker decoration/state/attribution** | **Resolved.** `packages/router/src/feishu/FeishuLongConnHandler.ts:2491-2505` routes adaptive updates through worker decoration, table normalization, diagnostics, inline-file writing, and confirmed-only authority persistence. `packages/router/src/binding/UnifiedThreadManager.ts:349-365` skips a post-bind network patch when no allocation or probe occurred. Actual-handler tests preserve pending, cleared, and failed worker state and source attribution. |
| **B2 — ordinary/file node budgets** | **Resolved.** `FeishuLongConnHandler.ts:1521-1528,1571-1705` applies 180 ordinary / 140 file-reserved limits and rechecks every emitted chunk. `FeishuLongConnHandler.ts:2312-2316` recalibrates adaptive capacity from the actual last chunk. `packages/router/src/output/InlineFileCards.ts:68-74,289-324` retains 168-node/2.85 MB base admission and 180-node/2.9 MB final bounds. Tests cover 165, 168, 169, 177, and 180 nodes, with and without files. |
| **B3 — callback authority after offers clear** | **Resolved.** `FeishuLongConnHandler.ts:2567-2573` captures `callbackCurrent` before invoking the action. Slow expand, offline, refresh, and detail tests exercise eventual success and failure without selection changes. |
| **B4 — duplicate mutation outcomes** | **Resolved.** `UnifiedThreadManager.ts:56,371-384` uses a `WeakSet` to attach one delayed notifier per shared operation promise. Duplicate slow select/new/delete cases coalesce execution and produce one outcome. |
| **NB1 — offline/page noise** | **Resolved.** `UnifiedThreadManager.ts:276-278` makes online/offline navigation mutually exclusive and omits `Page 1 / 1`. |
| **NB2 — alias feedback** | **Resolved.** `FeishuLongConnHandler.ts:801-810` preserves actionable validation/selector/persistence errors and reports alias-clear as cleared. |
| **NB3 — post-commit honesty** | **Resolved.** `UnifiedThreadManager.ts:448-453` distinguishes saved/dispatched effects from later patch failure and explicitly prohibits repeating the action. The select/new/alias/clear/delete/abort paths use it. |
| **NB4 — intent reserved too early** | **Resolved.** `packages/router/src/server.ts:534-540` validates source ownership, current registered connection, stopping, and probe saturation before `reserveIntent`. |
| **NB5 — `/thread` errors and discarded offers** | **Resolved.** `FeishuLongConnHandler.ts:524-527` normalizes case/whitespace and reports manager-open failure. `UnifiedThreadManager.ts:287-292` removes offers from compact groups discarded for insufficient space. |
| **Kimi UTF-8 blocker** | **Resolved.** `FeishuLongConnHandler.ts:1521-1549` measures complete decorated bodies in UTF-8 and splits oversized Markdown without dropping text or surrogate pairs. `1571-1705` accounts for wrappers, repeated headers, and indicators and rejects invalid chunks; `1830-1845` rejects oversized transport before send; `2312-2316` recalibrates the last adaptive card. |
| **Snapshot privacy blocker** | **Resolved for the selective release process, not by deleting artifacts.** The coordinator’s explicit path allowlist excludes unrelated snapshot-only files from outgoing history. I scanned only the intended non-`output/` diff plus the four historical sanitized reports, then separately scanned this recheck. No unrelated snapshot values were read or copied. Before commit, the coordinator must still inspect the exact staged diff and never use wholesale checkpoint cherry-pick or `git add .`. |
| **Illustration inventory ambiguity** | **Resolved.** `output/multi-device-thread-card/adaptive-implementation-report.md:28` now correctly distinguishes two topics against the immediate adaptive baseline from four against published main. No artwork changed in this fix pass. |

## Independent UTF-8 verification

I invoked the actual private packing and transport methods on synthetic multibyte input, independently of the repository’s boundary tests:

- At exactly **2,899,999** and **2,900,000 UTF-8 bytes**, each body remained one card with all text preserved.
- At **2,900,001 bytes**, the body split into two cards; the largest was **2,899,921 bytes**, and all text was preserved.
- The previous **3,000,070-byte** reproduction now split into two cards, with a maximum body of **2,899,919 bytes** and exact text restoration.
- The equivalent file-reserved case had a maximum body of **2,849,921 bytes**, below its 2,850,000-byte bound.
- The oversized transport probe was rejected before the send callback ran.
- No header-only emission, text loss, infinite loop, or oversized emitted chunk occurred in these probes.

## Build and test evidence from this recheck

All execution used synthetic fixtures on Linux x64. The native helper was built before tests, with no concurrent build activity.

- `npm ci --ignore-scripts --no-audit --no-fund --silent` — completed.
- `npm run build:native -w @yu_robotics/remote-cli` — standalone build passed.
- Full Router suite — **87 files, 2,583/2,583 tests passed**, including 311 handler, 58 unified-manager, 82 thread-selection, and 320 scheduled-result tests.
- Affected CLI suites — **9 files, 719/719 tests passed**.
- `npm run build` — full workspace build passed, including native helper, both TypeScript builds, release-note validation, and Tips packaging.
- `git diff --check` over the intended non-`output/` delta and four historical reports — passed.
- All manifests and applicable lockfile entries remain **1.6.316**. Published 1.6.315 and older release entries remain unchanged. Both README variants preserve their baseline heading sequences.
- Intended-diff scans found no private home paths, IPv4 literals, private-key markers, or token-like assignments. This recheck file was separately scanned for the same categories and contains no such values.
- The intended source checkout has **95 non-`output/` paths**. The coordinator describes a **92-file staged set plus four historical sanitized reports**; this is an integration allowlist distinction, not a reason to include unrelated snapshot files. Actual staging must be checked before commit.

## Remaining issues and limitations

- **Native macOS and Windows remain unverified.** Linux tests and mocked platform cases do not establish those platforms.
- **Live Feishu remains unverified.** Real Card 2.0 rendering, mobile readability, callback timing, transport behavior, and real multi-device acceptance still require the planned live gates.
- I did not rerun the worker’s coverage measurement. The reported three-module coverage above 80% is prior evidence; my independent verification is the full build, complete Router/affected CLI suites, and targeted boundary probes, not a new coverage claim.
- The earlier concurrent-rebuild SIGSEGV remains unexplained and disclosed. Standalone builds and tests in this recheck completed without a crash, which does not establish the earlier incident’s cause.
- No unrelated snapshot artifacts or actual production/staging history were audited. The privacy conclusion is limited to the intended diff and this report; the coordinator must inspect the exact outgoing staged set before commit.
