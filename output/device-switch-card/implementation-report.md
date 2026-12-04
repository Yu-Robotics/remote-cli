# Interactive device picker implementation

Implemented the independent main-based device picker for 1.6.315. No parked unified-thread feature code was imported.

## Delivered behavior

- `/device` and `/device list` open a dedicated Feishu Card 2.0 picker even when the active device is offline or no devices are bound. Existing names, stable SHA-256 display suffixes, bounded ID details, selection and connection status distinguish devices. Five-row pages offer Refresh, Previous and Next. Current and offline targets have disabled buttons.
- Switch updates the existing active-device setting and original card. Legacy typed device switching/unbinding and `/skills` retain their behavior; failed or unconfirmed card creation falls back to the existing text path. No CLI capability, model request, alias storage or schema change is required.
- Opaque operations bind the authenticated owner, delivered card, revision and exact stored device IDs. One-hour expiry, 20 cards per owner and 1,000 globally bound authority. Ownership, binding epoch, binding timestamp and socket identity are checked before switch intent, including inside the existing write FIFO.
- Successful explicit switches renew only that picker's snapshots from the exact committed write. Main's old-thread-card and other-picker invalidation remains intact. The same picker can switch back; external switches, revocation and rebinding cannot be renewed through Refresh.
- Concurrent/replayed clicks cannot queue another operation on the same card. Patches serialize and re-read authoritative state. Unconfirmed patches retire controls and never report success. Callbacks acknowledge pending work after 1,100 ms and send a later outcome when delivery is available; failed follow-up delivery leaves the pending acknowledgement without inventing success.
- Existing selection intent/completion hooks, durable-before-visible writes and replacement-uncertainty refusal remain in use. Shutdown retires picker authority and drains accepted work.

## Changed areas

New `DevicePicker.ts` and focused persistence-backed tests; small integration changes in `FeishuLongConnHandler`, `BindingManager`, `JsonStore` and `ConnectionHub`, with handler/Router/socket regressions. The optional switch admission guard and committed epoch receipt leave existing callers unchanged.

Root, CLI and Router manifests and lockfile consistently use 1.6.315. Added independent English changelog and Chinese release-summary entries; reviewed and updated all four READMEs with English technical prose. Root README heading levels/order match.

Updated only the existing `device-selection` Tip, preserving its ID/history. Used the repository's `generate-tip-images.py` and `build-tips.cjs`; reviewed the rendered illustration. Only its PNG/SVG changed among individual illustrations. The gallery, contact sheet and archive were refreshed; archive content changes are limited to that PNG/SVG, catalog and gallery. The build packages all 30 illustrations (1,751,666 bytes).

## Verification

Installed locked dependencies with `npm ci --ignore-scripts --no-audit --no-fund --silent`.

The affected Router run passed **651 tests in 17 files**:

```sh
npm test -w @yu_robotics/remote-cli-router -- --silent --coverage \
  --coverage.include=src/feishu/DevicePicker.ts \
  --coverage.reporter=text --coverage.reporter=json \
  --maxWorkers=4 --minWorkers=1 \
  DevicePicker.test.ts BindingManager.test.ts JsonStore.test.ts \
  JsonStorePersistence.test.ts JsonStoreValidation.test.ts CardThreadState.test.ts \
  BindingConcurrency.test.ts BindingMutationQueue.test.ts FeishuBindingConcurrency.test.ts \
  BindingIngressState.test.ts ConnectionHub.test.ts FeishuLongConnHandler.test.ts \
  CommandMenu.test.ts RouterServer.threadSelection.test.ts \
  RouterServer.enrollmentConcurrency.test.ts RouterServer.firstEnrollment.test.ts \
  tips/TipCatalog.test.ts
```

`DevicePicker.ts` coverage: **100% statements, 96.35% branches, 100% functions, 100% lines**. Coverage is scoped to the new module, not the entire repository.

`npm run build` passed both workspace TypeScript builds, release-note validation, the native Linux helper build and Tips packaging. After adding explicit illustration-control assertions, `npm test -w @yu_robotics/remote-cli-router -- --silent tips/TipCatalog.test.ts` passed all 58 tests again. `git diff --check` passed.

Regressions include offline/empty/single/many devices, duplicate/placeholder names and escaping, same-card switch-back, preserved old-card invalidation, forged/forwarded/expired controls, unbind/rebind/revocation, delayed-FIFO disconnect/socket replacement, concurrent clicks/cards, delayed patches/external switches, failed writes, post-rename durability uncertainty, create/patch failure, pending acknowledgements, follow-up failure, bounds and shutdown. Router integration uses actual handler/store/selection hooks with synthetic legacy sockets.

## Review and limits

- Native execution: Linux only. Fixtures use isolated temporary roots, canonical paths and mocked home directories. Native macOS and Windows remain unverified. The directory-fsync uncertainty test is explicitly POSIX-scoped because the existing Windows writer does not fsync directories; ordinary write-failure coverage is portable.
- No live Feishu/device/service calls, publication or deployment occurred. Desktop/mobile card rendering and delivery are supported by synthetic Card 2.0 payload tests and illustration review, not live acceptance evidence. The full unrelated test suite was not run.
- Failed/ambiguous patch or unavailable follow-up delivery can leave an old visible card; its controls are retired and the user must reopen `/device`. A successful durable switch is not rolled back merely because its card update failed.
- Reviewed the exact changed text and new source/tests for scope, English source language and private information. Targeted private-path, private-IP and credential-pattern scans found no matches in additions. PNGs contain only image/palette chunks; the archive contains no absolute/traversal paths or unexpected members. These checks do not constitute a whole-history secret audit.
- No known implementation gaps remain within the focused picker scope. Native non-Linux and live Feishu verification remain release acceptance work.

## Coordinator closeout after independent review

The implementation and independent review artifacts were explicitly applied to the main delivery workspace. The reviewer approved the authority model and identified two runtime UX improvements, which the coordinator fixed:

- Guarded interactive switches now use the immediate durable FIFO instead of the 1,000 ms background debounce. Existing unguarded callers retain their behavior. A production-default JsonStore plus a simulated 150 ms card patch now confirms within the callback acknowledgement window without a separate pending follow-up.
- Offline or replaced connections rejected before admission preserve a still-authorized card for Refresh. Repeated clicks during processing receive a specific wait message and cannot submit another switch. Confirmed writes, attempted/ambiguous patches, revoked ownership and uncertain storage still retain conservative retirement/reconciliation behavior.
- Queue-boundary stale admission no longer enters the background-save failure path. Regression cases verify no false save-error log or failed shutdown flush, and distinguish recoverable connection changes from revocation.

The final delivery-workspace run passed **652 tests in 17 files** with the same affected-suite command above. Final picker coverage is **100% statements/lines/functions and 96.05% branches**. The full root build passed again, including both TypeScript packages, native Linux helper, release notes and Tips packaging. All manifests/lockfile remain 1.6.315; the four READMEs describe retry behavior, root heading structures match, and `git diff --check` passed.

These follow-up fixes were regression-tested by the coordinator and were not independently re-reviewed. Native macOS/Windows and live Feishu remain unverified. No commit, push, publication, deployment or live service action was performed. The parked unified-thread implementation remains absent from main.
