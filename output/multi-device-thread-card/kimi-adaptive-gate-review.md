# Stage 2 adaptive multi-device/thread UI — independent release gate review

## Verdict: REQUEST CHANGES

The adaptive routing implementation is substantially sound in the exercised paths, but two release blockers remain. One is a confirmed final-card UTF-8 bounds failure; the other is private material in unrelated files present in the complete checkpoint delta. Native macOS/Windows execution and live Feishu rendering also remain unverified and must not be inferred from the mocks.

## Blocking findings

### High — multibyte output bypasses the final-card UTF-8 size limit

**Location:** `packages/router/src/feishu/FeishuLongConnHandler.ts:1559-1608`, especially `1580`, `1585`, `1598`, and `1607`; the no-split preflight is at `1738-1741`.

The packing logic uses `JSON.stringify(...).length`, which counts UTF-16 code units rather than UTF-8 bytes. A multibyte response can therefore pass the configured 2.9-million-unit limit and produce a card larger than 2.9 MB. The new adaptive patch checks UTF-8 correctly, but initial chunking and delivery do not enforce the same bound.

**Independent reproduction:** I invoked the actual private `splitElementsIntoChunks` implementation with one synthetic Markdown element containing 1,000,000 CJK code points. It returned one unsplit card with:

- 1,000,070 UTF-16 units in the serialized card;
- 3,000,070 UTF-8 bytes in the same card.

This is existing baseline packing logic rather than an adaptive-specific regression, but it directly violates Stage 2's final-payload UTF-8 acceptance requirement and can cause Feishu rejection of large multibyte output.

**Required fix:** use `Buffer.byteLength` for every size input in the packing calculation, including continuation headers, indicators, final groups, individual elements, and the no-split preflight. Preserve the existing continuation/source-control grouping. Add boundary tests using multibyte text immediately below, at, and above the limit, and verify the complete serialized card body rather than only the element array.

### High — the complete checkpoint includes unrelated private output artifacts

**Location:** the complete main-to-checkpoint delta, including `output/agy-acp-only/activity-isolation-after.json:1` and many other unrelated `output/` additions.

The intended source/test/documentation delta has 95 files, but the complete delta has 1,705 files: 1,610 additional `output/` files. A redacted local scan confirmed 1,592 occurrences of the current user's real home path in those unrelated artifacts. No private value was copied into this report. This is a privacy and delivery-scope blocker if the checkpoint is integrated or published wholesale.

**Required fix:** explicitly restrict integration to the reviewed source, tests, documentation, and intentionally sanitized evidence/review files. Exclude every unrelated `output/` addition, then inspect the exact staged release set again. Do not rely on deleting values only from the final tree or on the source-only scan as a privacy guarantee for historical or unrelated artifacts.

## Nonblocking observations

- `output/multi-device-thread-card/adaptive-implementation-report.md:28` says only two illustration topics changed. The combined delta actually changes the named-thread, original-reply, weekly-reset, and banked-reset SVG/PNG assets. The generated archive is internally consistent and all four inspected illustrations are readable synthetic mockups, so this is an evidence-report accuracy issue, not a product defect. Correct the report before using it as the authoritative change inventory.
- The worker disclosed one prior SIGSEGV during concurrent native-helper rebuild/test activity and did not establish causality. My standalone native build and subsequent tests completed without a SIGSEGV. This neither proves the earlier cause nor hides the event.
- The account-reminder policy remains truthful: observations stay device-labeled and are not merged or added. No unsupported thread rename, quota reset, or credit-consumption action was found.

## Verification performed by this reviewer

All execution used synthetic fixtures on Linux x64 with no live Feishu, production data, or service action. No concurrent build ran during the successful test passes.

- `npm ci --ignore-scripts --no-audit --no-fund --silent` — completed.
- Focused manager/selection/schedule/handler suites — **778/778 tests passed** across 7 files.
- Initial file/metadata run — **16 failures** caused by the missing native helper. These were not treated as established code regressions.
- `npm run build:native -w @yu_robotics/remote-cli` — standalone build passed.
- Identical file/metadata rerun — **379/379 tests passed** across 15 files.
- Full Router suite — **87 files, 2,532/2,532 tests passed**.
- Affected CLI suites — **9 files, 719/719 tests passed**.
- `npx tsc --noEmit -p packages/router/tsconfig.json` — passed.
- `npm test -w @yu_robotics/remote-cli-router -- --silent --maxWorkers=2 --minWorkers=1 TipCatalog.test.ts` — **59/59 tests passed**; these are also included in the full Router count above.
- Independent multibyte packing probe — produced the confirmed 3,000,070-byte single card described above.
- `git diff --check` over the intended non-`output/` delta — passed.
- All three manifests and all applicable lockfile entries are synchronized at **1.6.316**. Published 1.6.315 and older release entries are preserved. Both README variants retain their baseline heading sequences and add the same section level.
- The Tips archive has no absolute/parent paths and no asset mismatches. Four updated illustrations were visually inspected. The intended source delta had no matches in scoped scans for private home paths, IPv4 literals, private-key markers, or token-like assignments; this is not a guarantee about history or binary contents.

## What the evidence supports

- The focused picker keeps a separate selection revision, rejects external ABA changes, and permits its own switch-back without rotating ownership epochs.
- Remote selection is an immediate atomic active-device/thread mutation with latest-intent and live-catalog checks. Reply origin remains independent of later selection.
- Source-card associations are registered before adaptive controllers bind, including continuation cards. Callback offers retain their own outcome revision, while independent refreshes supersede stale outcomes.
- One/two online device groups expand; three or more keep only the source/current group expanded. Offline groups remain separate, collapsed payloads omit hidden inventories, and navigation does not select a route.
- Typed `/thread new` does not adopt the new thread; the manager/button path selects only through its guarded intent.
- Scheduled results with colliding native IDs on different devices remain independent, and the execution/file caches use composite identities in the reviewed paths.

## Remaining gates and limitations

- Native macOS and Windows builds/tests were not run. Linux evidence and mocked platform cases do not establish portability.
- No live Feishu desktop/mobile rendering, callback timing, or real multi-device acceptance was attempted. In particular, the 1,100 ms application timer is tested, but actual Feishu callback/display behavior remains unverified.
- I did not repeat the full workspace build or the worker's coverage run. The coordinator-reported full Linux build and 95.38% line/90.88% branch figures are prior evidence, not independently reproduced measurements. That coverage targets six modules, not every changed runtime module.
- Re-run the complete affected suites and multibyte boundary tests after fixing the blockers, inspect the exact sanitized release set, and then perform native OS and live Feishu gates before approval.
