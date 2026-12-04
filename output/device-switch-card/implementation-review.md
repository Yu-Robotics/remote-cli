# Independent review: standalone `/device` picker (1.6.315)

Reviewer: independent worker. Read-only: no source, doc, test or config edits; no commit, push, deploy or live Feishu/device access.
Scope: `8d03c6f6` → reviewed checkpoint (`84cce37b`), actual feature files only. I did not use or merge the parked unified-thread work.

## Verdict: APPROVE — no blockers. Two runtime-UX items should be fixed or consciously accepted before release.

The authority model is sound. I found no way for a stale, forged, forwarded, rebound or other-user control to gain authority. No state is lost or mis-attributed. The issues below concern timing and user-visible behavior.

## Verified against code

- **Authority**
  - A click must match all of: owner, delivered card ID, per-card revision, a server-held one-time offer (`DevicePicker.ts:120-128`), and a live card (1 h TTL, 20 per owner, 1000 global; `:46-56`).
  - Disabled buttons register no offer.
  - A card with no delivered ID or revision cannot be used.
  - `valid()` (`:61-68`) requires the same device set, the same `boundAt` for each, and the live card epoch of every device equal to the snapshot. Unbind, rebind, revocation, key rotation, an added device or any external switch fails closed.
- **Switch-back on the same card** (the central requirement)
  - `JsonStore.setUserBinding` captures the epochs of the exact draft it writes (`JsonStore.ts:270-292`). The picker renews only its own snapshot from that receipt (`DevicePicker.ts:150-156`).
  - Main's old-card and other-picker invalidation is unchanged.
  - The capture happens inside the draft, which also evaluates the guard, so a later queued mutation cannot be renewed by mistake.
- **Races**
  - The guard runs before the intent in `BindingManager` and again inside the write FIFO before `onAdmitted` (`BindingManager.ts:235-255`).
  - Two cards, concurrent clicks and external text switches all serialize through the existing `BindingManager` queue. The losers are retired.
  - Same-card replay is blocked by `busy`, set synchronously (`DevicePicker.ts:128-131`).
  - A device that reconnects (a different socket object) between render and write is rejected.
- **Honesty**
  - A failed or unconfirmed patch, create, or a post-write validity loss never reports success.
  - If the write was durable, the message says "Selection was saved…" (`:173`).
  - A store with an uncertain replacement maps to the "reinitialization required" text.
  - A rolled-back or never-admitted write does not claim success.
- **Integration**
  - `/device` and `/device list` open the picker even when the active device is offline or nothing is bound.
  - Creation failure or an unconfirmed receipt falls back to the legacy text list. Typed `/device <id|index>`, `/device switch`, `/device unbind` and the `/skills` menu paths are untouched.
  - No CLI capability or model call is involved. `onDeviceSwitch` is a no-op in main.
- **Card UI**
  - Header, a "Current device" line, five rows per page (label · stable hash suffix, online/offline, bounded ID), a ✓ marker, a disabled "Selected" primary button, a disabled-when-offline "Switch", Refresh, and Previous/Next.
  - About 4 tagged nodes per device (roughly 35 nodes per page), far below the 180-node limit.
  - Labels are control-stripped, truncated and Markdown-escaped. The `<at …>` injection is covered by a test.
- **Docs/release**
  - Three manifests plus the lockfile are 1.6.315. One English changelog entry and one Chinese release entry (new `device-picker` topic).
  - Four READMEs carry matching text. Only the existing `device-selection` Tip changed (ID preserved, catalog text, illustration and gallery). Its test markers were updated.
  - Wording matches behavior. I found nothing that over-claims.

## Findings (all non-blocking)

### 1. Medium — With the production store delay, essentially every Switch exceeds the 1100 ms acknowledgement

- Code: `DevicePicker.ts:147-157` awaits `switchActiveDevice` → `JsonStore.setUserBinding` → `scheduleSave`. The default save delay is 1000 ms (`JsonStore.ts:118-121`, `start.ts:116` constructs it with no override). `callback` races at 1100 ms (`DevicePicker.ts:183`). The Feishu patch follows the write (`:165`).
- All new tests use `new JsonStore(path, 0)` (`DevicePicker.test.ts:25`), so the production timing is never exercised.
- Verified with an isolated probe (real store, default delay, 150 ms simulated patch latency): the callback returned the "pending… do not repeat the switch" toast at 1100 ms, and the confirmation arrived afterwards as a separate text message. A single click took about 1.03 s without any patch delay.
- Impact: the intended experience is a `/model`-style click that updates the card immediately. In production it will nearly always show the pending path plus an extra message, and the debounce can slip further because any other store save resets the timer. This is not a correctness defect; the outcome is reported honestly.
- Minimal fix: have the admission path commit immediately (a `commitQueued`-style write, as `setActiveDevice` does elsewhere) so the write does not wait for the debounce. Alternatively `flush()` after admitting.
- Regression: a test using the default delay, or a fake timer, with 150 ms patch latency that expects a success toast.

### 2. Low–Medium — Routine pre-write failures retire the whole card, and every error becomes the same generic toast

- Code: the `catch` in `perform` deletes the card for any failure (`DevicePicker.ts:169-174`). That includes "Device is offline. Refresh after reconnecting." (`:142`, which contradicts the retirement), "already selected" (`:143`), and a connection replaced during the click.
- `callback` maps all non-store errors to one text: "could not be confirmed. Reopen /device…" (`:179-181`). That includes the busy rejection (`click`, `:128`) and a plain expiry.
- Trigger: a device disconnects between render and click, or the user double-clicks.
- Impact: a normal condition forces `/device` to be reopened, and the message does not say why. The double-click toast tells the user to reopen while the first operation is still in flight; reopening then snapshots the pre-commit state and is itself retired.
- Minimal fix: retire the card only when the write was saved, a patch was ambiguous, or ownership changed. For offline, already-selected and busy cases, re-render or keep the card and surface the specific message.
- Regression: an offline target at click time keeps the card usable with a specific message. A double-click returns a "processing" message and leaves the card intact.

### 3. Low — Benign stale rejections go through the store's background-failure path (reproduced only by reading)

- `beforeWrite` throws "expired before admission" inside the draft (`BindingManager.ts:248-251`, `JsonStore.ts:276`). `drainSaves`/`reportBackgroundSave` (`JsonStore.ts:524-545`) then log "Failed to save bindings data" and rethrow the first error to any concurrent `flush()`. A concurrent shutdown flush could therefore see a spurious error.
- The window is narrow: `BindingManager` normally rejects earlier through `admission.current()`.
- Fix: signal a stale guard as a no-op draft (`return undefined`) with a flag, as `setDeviceThreadSelection` does with `matches=false`. Add a store-level regression.

### 4. Informational — Behaviors that are documented and acceptable

- Any added or removed device, or any external switch, expires all open pickers (`targets.size` check). Reopen `/device` to see them.
- An ambiguous card-create failure can leave a delivered but unregistered card whose controls are dead, plus the fallback text list. The README states that creation failure retains the text list.
- No background retry after patch failure. This is documented as "reopen `/device`".

## Tests and verification

- Locked install: `npm ci --ignore-scripts`.
- Re-ran `DevicePicker`, `ConnectionHub`, `FeishuLongConnHandler`, `RouterServer.threadSelection` and `tips/TipCatalog`: 5 files, 450 tests passed. I did not repeat the reported 17-file / 651-test run, coverage or the build.
- Isolated probe (outside the repo, not added to it) for finding 1: pending acknowledgement plus a follow-up message under the default store delay.
- Findings 2 and 3 are from code reading; they were not run as tests.

## Verification limits (not runtime defects)

- Linux only. macOS and Windows are unverified, including the POSIX-scoped directory-fsync test.
- No live Feishu. The Card 2.0 payload (`column_set`/weighted column/button), desktop/mobile rendering, patch semantics and the 1100 ms callback bound are supported only by synthetic payload tests and source reading. No live outcome is claimed.
- The Tip illustration was not visually re-reviewed by me.
- This is not a whole-history secret audit; no private paths or identifiers appear in this report.
