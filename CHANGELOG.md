# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Tests
- Run both workspace builds and complete test suites on native Linux, macOS, and Windows GitHub runners for main pushes and pull requests. Require all platforms to pass before publishing, and keep other matrix jobs running after a failure.

### Changed
- Corrected deployment, protocol, security, backend-switching, and release instructions; marked superseded plans and test reports as historical.

## [1.6.358] - 2026-12-26

### Fixed
- Keep streamed assistant text together when a tool label or result updates an existing Feishu card row. This also applies to older clients.
- Keep each identified Codex message in its original position as concurrent tools start and finish. The CLI sends an optional numeric text item ID on protocol v1. The Router updates the corresponding Markdown block, preserves independent tool rows and seals earlier text at a connection gap.

## [1.6.357] - 2026-12-26

### Fixed
- Accept one verified append during an authenticated live AGY hook read. Recheck the file, ancestors and original bytes before consuming the suffix. Keep ordinary output, saved history and checkpoint reads strict.
- Allow a fresh authenticated Feishu message to retire a relay-fenced idle AGY main host and resume its original conversation after group exit and hook restoration. Do not retry the old request or grant timer recovery.
- Allow up to 60 seconds for a single AGY worker session creation request. Keep the existing defaults for main sessions, settings and other ACP backends. Preserve unconfirmed allocations after Clear and require a separately verified AGY peer for a new assignment.
- Close an AGY worker's unprompted setup claim after exact process-group exit. Preserve the checked transcript prefix and require a new managed assignment to load the original session.
- Preserve cleared AGY worker lanes with incomplete recovery evidence and report when a different eligible AGY worker handles the new assignment. Require verified current ownership and exit for a worker card to retire a session with unresolved historical exit evidence. Retain the native files and deletion restrictions.

## [1.6.356] - 2026-12-25

### Fixed
- Archive the matching AGY worker continuation proof on explicit context reset. Preserve it during ordinary reuse. Before reusing a previously cleared worker, verify the archived selection, creation receipt, database identity and process exit before retiring a leftover proof. Keep native history and never replay an earlier assignment.
- Record the failure stage, status and a bounded error category for authenticated AGY hook relay failures in the local CLI log. Omit private request data and native error text and keep the existing failure handling.

## [1.6.355] - 2026-12-21

### Fixed
- Allow gaps in retired AGY transcript step numbers, failed or cancelled text replies and variations in senderless reminders when recovering CLI timers. Keep native step IDs, positional tool receipts, checkpoint digests, schedule ownership and live turn validation intact. Never replay earlier work.
- Preserve existing CLI timer eligibility after AGY confirms a model, effort or mode change on the same idle session. Pending or unconfirmed settings still block timers. This change grants no native scheduling authority.

## [1.6.354] - 2026-12-20

### Changed
- In the Router, show a clock and purple title bar on scheduled-result and schedule-management Feishu cards. Keep failure cards red, keep stopped or interrupted results and earlier numbered pages grey with a clock, and leave ordinary thread card colors and scheduling behavior unchanged.

## [1.6.353] - 2026-12-20

### Changed
- Allow `/status` and `/context` to read the current thread and queue locally while a task is running or waiting for input. Keep these queries from being consumed as answers, marking an idle thread as running, or clearing the previous error state. Busy queries may omit live backend usage.
- Keep `/model` and `/effort` controls and previews unchanged.

## [1.6.352] - 2026-12-20

### Changed
- Give Feishu execution cards a thread name and a colored status. Mark earlier pages with stable grey part numbers as the reply grows. Preserve the final status during thread switches, Files updates and worker control refreshes.
- Reflect pending approvals on the matching execution only. Retire the last live page when the Router observes a disconnect or an expired stream. Remove the permanent Running label from queued task introductions.
- Include an optional cancel marker on the original failed request and its recovery record. Older clients still report failures without a cancellation classification. Keep the existing wire version and command behavior.

## [1.6.351] - 2026-12-20

### Changed
- Show **Add to queue**, **Add to current turn** and **Cancel** results on the original Feishu confirmation card using colored headers. Send a short text receipt only if the final card update fails. Keep execution progress on its own card and prevent late receipts from overwriting the start notice.
- Add optional queue receipts for queue position, pause state, cancellation and delivery outcomes. Distinguish Codex acceptance from Claude Code and AGY dispatch, preserve legacy CLI and Router compatibility, and leave command execution and retry policy unchanged.

## [1.6.350] - 2026-12-19

### Fixed
- Release a shared workspace and worker slot after a timed-out first lane acquisition settles before native launch. Keep interrupted tasks stopped, preserve late lanes as dirty, and retain independent holds for uncertain storage or worker exit.

## [1.6.349] - 2026-12-18

### Added
- Show a compact, timestamped Running and Waiting summary above Feishu thread buttons. Hide idle threads, prioritize explicit user actions, and refresh the thread manager on demand.
- Negotiate optional `threadActivityV1` on protocol 1. Send change-only active sets separately from routing inventories. Coalesce automatic updates on the newest eligible reply per user without changing other tasks' progress, reply targets or saved selections.

## [1.6.348] - 2026-12-18

### Changed
- Remove account-wide unbinding from Router commands, the Feishu menu and binding storage. On the updated Router, `/unbind` opens a single-device picker. Reject trailing arguments and obsolete bulk commands locally.
- Require confirmation for one device from the picker, `/skills` or `/device unbind <index-or-id>`. Show the device and scheduling consequences, bind the five-minute confirmation to the original device and binding, and preserve other devices and their schedules.

### Fixed
- Preserve normal assistant card limits. On explicit Feishu `230099` with `ErrCode 200800`, split only the rejected page, remove redundant colored diff previews and simplify text as needed. If earlier details remain undeliverable, try a separate final answer with an omission notice and retain reply routing and controls.

## [1.6.347] - 2026-12-17

### Changed
- In a non-Git directory, coordinators can declare independent non-writing tasks with `parallelReview: true`. Consecutive reviews can share the existing 12-task request budget concurrently. Other tasks stay exclusive in FIFO order. Review lanes retain separate conversations and wait for managed process-group exit before reuse. The declaration does not change OS permissions.
- Reuse a private snapshot when reviewers in the same request cite the same file version with identical content. Keep explicit coordinator selection and reject ambiguous versions.

### Fixed
- Share AGY's unified login file and native session marker with isolated thread and worker homes, including model queries for existing sessions. Keep legacy logins and local replacements, repair only recognized relocated links, and verify the exact shared link targets during deferred cleanup.

## [1.6.346] - 2026-12-17

### Fixed
- Retain delivered manager and remote reply thread selections for up to seven days across Router restarts. Verify card ownership, binding lifetimes and the live target on every switch. Management and confirmation actions keep their shorter lifetime.
- Keep visible selectors usable while refreshing or after failed verification. When a saved selection cannot be displayed on the original card, report the save separately and try to open a current thread list without replaying the switch.
- Preserve remote buttons on retired multi-device reply cards. Ignore repeated switch and original reply New deliveries with a retained event ID and prevent late inventory results from completing a newer request.

## [1.6.345] - 2026-12-17

### Fixed
- Derive new Linux device IDs from the full machine identity and effective UID so separate logins can bind and connect concurrently. Preserve saved Linux IDs during forced initialization and reuse existing keys for the same Router.
- Give each Linux user and Codex thread a private sandbox temporary directory under the system temp root. Reject redirected, shared or foreign directories.

## [1.6.344] - 2026-12-17

### Fixed
- Reserve room for Files only on the final reply card. Keep earlier page boundaries stable when attachments or activity updates arrive, and bind file, queue and thread controls to the pages actually delivered.
- Combine pending text, activity and tool updates for queued and recovered tasks while a Feishu update is in flight. Preserve tool order and wait for delivery before acknowledging completion.

## [1.6.343] - 2026-12-15

### Fixed
- Refresh the clicked Feishu card even when the requested thread is already selected. Show the destination for new messages separately when a reply comes from another thread on the same device.
- Order verified thread switches by arrival and ignore recent duplicate Feishu switch events. Reject input targeting an unsettled selection with a resend notice while preserving replies to the original card.

## [1.6.342] - 2026-12-15

### Changed
- Run AGY `/compact` in the current ACP conversation on AGY 1.5.31 or later when the session advertises the command. Verify the matching native Stop, appended system checkpoint and ACP completion. Preserve the session on failure or cancellation.
- Retry a rejected AGY text request once after verified compaction only when its first invocation reached the input limit without tools, steering or other work. Surface the actual compaction outcome in Feishu.

## [1.6.341] - 2026-12-15

### Fixed
- Recover missing AGY foreground reply text after a current-turn addition when verified native replies match the visible stream. Preserve Markdown and avoid replaying text already sent to the execution card.

## [1.6.340] - 2026-12-15

### Added
- Extend the Feishu current-turn action to eligible Claude Code and AGY foreground chats. Keep native follow-up responses on the original execution card and distinguish dispatch from confirmed acceptance.
- Pin each choice to its execution attempt and suppress automatic prompt replay after a steering attempt.

## [1.6.339] - 2026-12-15

### Added
- Let the Feishu queue card send a plain-text follow-up to the original running Codex turn via `turn/steer`. Each choice is single-use. Stale or unconfirmed requests never start a new turn or silently enter the queue.

## [1.6.338] - 2026-12-15

### Fixed
- Show up to twenty thread buttons per expanded device in the `/thread` overview. Share the quick-switch list with reply cards and keep device management actions paginated at ten threads per page.

## [1.6.337] - 2026-12-14

### Changed
- Allow ordinary working directories outside HOME and configured roots across text commands, directory cards and delegated workspaces. Validate protected destinations and access before a context reset. Keep local image checks, attachment rules and command sandbox settings independent of directory selection.
- Let the CLI start with an empty directory list. Existing entries remain browser shortcuts, recovery candidates and local image roots.

## [1.6.336] - 2026-12-14

### Fixed
- Reclaim allowlisted tool cache files in bounded idle passes for reset AGY workers on verified local Linux volumes, including previously completed deletions. Legacy workers missing exit receipts require matching directory identities across a same-host reboot. Cache cleanup grants no native history or workspace deletion authority.

## [1.6.335] - 2026-12-14

### Fixed
- Allow 60 seconds for the AGY ACP saved session load RPC, preserving the 10-second default for other transports and controls. Abort an unanswered load through managed process retirement and give same-thread retry guidance on load timeout.

## [1.6.334] - 2026-12-14

### Fixed
- Prevent a cancelled, fully prepared reused Git lane from blocking future delegation closeout before executor startup. Verify inherited exit evidence, checkout bytes, index flags, input refs and missing artifact under the lane guard before normal no-change collection so immediate reset and later reuse remain available. Preserve uncertain or modified checkouts for recovery.
- Show waiting scheduled occurrences in queue prompts and listings. Report pause removal and retained occurrences on ordinary abort and queue clear without changing scheduling order or cancellation semantics. Acknowledge coordinator cancellation after the native turn ends.

## [1.6.333] - 2026-12-13

### Added
- Correlate CLI and Router stream counts with card delivery, stalled finalization and recovery receipts. Keep a bounded, filtered delivery journal in the Router data directory across restarts.

## [1.6.332] - 2026-12-13

### Fixed
- Allow retry after an explicit AGY unknown-model rejection while keeping uncertain settings blocked. Let the originating model command retire its own idle executor so the first prompt uses the saved selection. Reset loaded sessions to the recorded native model default.

## [1.6.331] - 2026-12-13

### Fixed
- Recover legacy AGY worker load claims across denied assignments with verified process exits and session identity. Defer the replacement claim until initialization and transcript preflight succeed so earlier failures preserve the original recovery record.
- Allow Linux conflict workspace cleanup to proceed with a regular .env.example only when the original input, both merge trees, stage-zero index and working file agree at the same path. Keep the original conflict recovery and ownership checks.

## [1.6.330] - 2026-12-13

### Fixed
- Match terminal AGY task-management refusals to their original calls across parallel batches and recovery. Keep actual command mutations, missing evidence and unconfirmed worker exits fenced.
- Match completed background commands on the first recovered turn to live command receipts. Resolve multiline log fields consistently during live execution and history verification.
- Allow human recovery after a reconnected AGY chat process exits. Count session-scoped tool progress toward inactivity while preserving the absolute timeout.
- Close rejected AGY worker load claims after confirmed group exit and identity checks without marking the failed assignment settled.
- Parse AGY JSONL histories incrementally across live hooks and saved sessions. Report specific size and record limits and preserve handle revalidation and attachment limits.

## [1.6.329] - 2026-12-11

### Fixed
- Stop permanently disabling CLI-owned AGY timers solely because a native `schedule` attempt was rejected. Accept the exact terminal native denial in existing history and live parallel batches without requiring new historical nonces.
- Preserve rejection of independent native scheduling, successful or unsettled native schedules, invalid suffixes, and existing session, binding, command ownership and cleanup checks. Later due occurrences still require their original admission; no missed or unknown occurrence is replayed or reclassified.

## [1.6.328] - 2026-12-11

### Fixed
- Derive inbound Feishu image MIME types from downloaded signatures instead of labeling all images as PNG. Reject the entire message with a visible notice if any image is missing or unrecognized.
- Normalize image MIME at AGY and shared ACP prompt boundaries, including JPEG attachments mislabeled by older Routers. Reject malformed base64 and unknown signatures before prompt dispatch, without dropping images or changing the strict output-image validation and size policy.

## [1.6.327] - 2026-12-09

### Fixed
- Accept an authenticated still-running notice for an owned scheduled AGY command without treating it as completion or granting scheduling authority.
- Preserve pinned-host ownership and defer timer admission while an owned background notification is pending; authenticate its exit and terminal before reuse.
- Allow ordinary chat to continue after a rejected oversized inbound file while reporting that the file was unavailable; explicit file references still fail safely.
- Show up to twenty thread switches on reply cards, retaining the separate ten-thread manager detail pages and card delivery limits.

## [1.6.326] - 2026-12-09

### Fixed
- Recognize optional native Duration metadata in AGY background command completion notices, including exact truncation previews and negative exit codes, during archived-history recovery and live owned-command settlement.
- Preserve task, sender, log, terminal and scheduling ownership checks; malformed or duplicate metadata still fails closed. Nonzero exits prove termination without becoming successful command results. This CLI fix allows eligible bound timers to cold-recover compatible saved history after restart without a preliminary human turn.

## [1.6.325] - 2026-12-08

### Changed
- Raise the thread capacity from 10 to 20 per device, including the default thread, on both CLI and Router. Existing catalogs, ordering, per-device selection and deletion safeguards remain unchanged.
- Keep ten-thread card previews and manager pages; show an explicit overflow hint on reply cards and preserve access to threads 11–20 through the paginated manager.

## [1.6.324] - 2026-12-08

### Fixed
- Reclaim eligible retired delegation workspaces across repositories under exact process-exit, source, artifact and ownership proofs; preserve native history, retirement flags and uncertain recovery state.
- Reserve independently copied durable artifact backups before removal. Resume interrupted partial checkout removal using immutable Git modes, blob bytes and LFS payload verification, without changing the source index.
- Revalidate stale LFS holds only with exact worker-group exit proof; remove only identity-bound empty failed exports with nonrecursive removal.
- Preserve failed integration evidence as bounded compact archives before reclaiming scratch worktrees. Pending retries use fresh scratch; retained and applied artifacts keep their existing no-op semantics.
- Keep partially reclaimed ready lanes out of foreground acquisition until recovery completes; continue bounded removal slices without consuming safety-failure retries or delaying new work.
- Recover interrupted archive publication without adopting foreign links; reuse unchanged historical evidence, resume ready-lane removal in bounded slices, and keep repository waits outside global delegation admission.
- Bound archive capture, fair background retries and reference-safe collection of unexposed derived evidence. Historical or interrupted captures retain independent edits; quota pressure never authorizes their erasure.

### Compatibility
- Allow bounded cold Windows CIM boot-identity discovery while preserving failure fencing. Use a Git-version-independent merge-state fixture and align native integration test deadlines with the complete release matrix.

## [1.6.323] - 2026-12-07

### Fixed
- Bootstrap settings and discovery without obsolete remote-cli startup model, effort or Pi provider overrides. Preserve ordinary execution inheritance and context-clear preferences.
- Restore exact saved-session ACP/Pi settings controls without new-session fallback, preserving approval policy and native history. Keep AGY deferred confirmation and worker-history guards.
- Confirm native final effort during model switches; preserve compatible overrides or atomically remove a superseded override with the model preference and an explicit notice. Keep Claude/Codex compatibility behavior.
- Allow ACP effort-default reset when native accepts a value omitted from selectable options, while requiring correlated confirmation and live lifecycle identity.
- Restore bounded native preview release and captured, anchored local metadata cleanup on previously supported paths. Retain uncertain resources and existing backend-specific limitations.
- Keep conditional preference persistence, exact cold-host retirement, bounded never-settling preview outcomes, and receipt-based settings notification fallback.

## [1.6.322] - 2026-12-06

### Fixed
- Preserve successful worker output across interrupted capture, keep explicit manual-recovery holds, atomically publish complete export receipts, and resume previously authorized cleanup after restart without blocking unrelated worker admission.
- Schedule global lane-first failed-workspace reclamation after ownership and metadata initialization without blocking the CLI connection on deletion. Page through all repositories, threads and generations, isolate corrupt records, await admitted removals through shutdown, and persist capped retry backoff without permanent exhaustion.
- Remove proven disposable failed checkouts without reading generated payloads or rejecting credential-like filenames. Preserve exact process, ownership, registration, filesystem-boundary and parent-recovery checks, source files, external links, Git artifacts and native histories. Keep conservative unsupported-platform and offline-cleanup behavior.
- Validate and transactionally stage required exports before artifact disposition. Persist terminal collection intent, roll back only newly owned partial exports after failure or restart, and reject apply/retain of unverified artifacts. Failed capture never invents a successful artifact.
- Give owned Git worktree removal the existing 120-second checkout budget, including commands using fixed Git configuration arguments.

## [1.6.321] - 2026-12-06

### Changed
- Simplify ordinary reply cards to per-device thread selection and New buttons with one **Manage threads** entry. Keep per-device refresh and device details in the full `/thread` manager, while preserving collapsed, offline and overflow navigation and card-budget fallbacks.
- Use the same **Manage threads** label in device cards and response controls, and update the corresponding documentation and Tips illustrations. Callback targets, selection guards and thread management behavior are unchanged.

## [1.6.320] - 2026-12-06

### Fixed
- Seal device presentation and thread catalog metadata writes when Router shutdown begins, then await accepted writes and temporary-file cleanup before shutdown completes. Surface persistence failures while continuing other shutdown cleanup; late callbacks cannot restart sidecar writes.
- Give each three-artifact overlapping closeout integration case a proportional 90-second budget on native runners, preserving all assertions and runtime closeout limits.

## [1.6.319] - 2026-12-06

### Changed
- Remove redundant device-switch buttons from device cards and common command menus. Keep the selected-device indicator, device browsing, refresh, pagination and offline status; open the existing unified thread manager to select a device and thread together.
- Preserve typed `/device switch <index|id>` and `/device <index|id>` compatibility, name-based unbinding, scoped skills menus and callback safety checks. Update binding guidance, command help and the device-selection Tip to prefer `/thread`.

## [1.6.318] - 2026-12-05

### Fixed
- Match multi-device reply and `/thread` controls to the default-device presentation: pack up to three auto-width buttons per row, sort numbered slots numerically, retain workspace/backend labels and selected styling, and place each device's New button with its threads.
- Pack related navigation and management controls, keep overview status concise, and retain detailed inventory receipt times in device details. Preserve offline, loading, stale and unknown indicators and the existing device expansion policy.
- Count column wrappers before admitting complete device groups, retain source and manager controls under reply/file/worker budgets, and discard offers for controls that cannot be displayed. Keep every overview device reachable when explicit expansions exceed the card budget.

## [1.6.317] - 2026-12-05

### Fixed
- Count automatic delegated-artifact closeout attempts per immutable task ID, allowing sequential implemented, reviewed, and fixed stages to continue after earlier artifacts are disposed. Each unresolved artifact retains its two-attempt allowance across status changes, reappearance, and new worker launches.
- Recheck quarantine, manual recovery, and exhausted obligations after backoff. Report exhausted artifacts separately from fresh blocked artifacts, without charging execution retries or result-only continuations. Preserve launch/tool limits and bound each request to 26 offered closeout continuations.

## [1.6.316] - 2026-12-05

### Added
- Adapt response and thread-manager layouts to owned online devices: expand one or two device groups, fold other groups at three or more, and load offline devices through a separate entry. Bound remote details and probes, preserve output/file headroom, and keep explicit per-device New and navigation controls.
- Retain the focused `/device` picker with shared alias labels. Fence stale picker authority with a separate committed selection revision, preserving immutable historical reply origins and same-card switch-back behavior.
- Open the Router-owned device/thread manager with `/thread`, `/thread list`, or `All devices & threads`. Browse offline devices, refresh bounded inventories, select an exact remote thread atomically, and edit device aliases without changing native sessions.
- Preserve original device/thread routes across selection changes for replies, queued messages, permissions, files, settings, schedules and worker controls. Existing authorized v1 source-card controls retain their seven-day ownership lifetime; manager and remote-device response tokens expire after one hour.
- Label replies and proactive cards with their source device. Independently deliver scheduled results from multiple devices to the same chat, including colliding native message/occurrence IDs, without changing selection. Account reminders remain separate device observations, with receipt time and non-additive balance guidance.

### Fixed
- Preserve worker attribution, status, file controls, diagnostics and text fallback during adaptive updates. Use the delivered final chunk's node/UTF-8 budget and split oversized Markdown without losing text or source controls.
- Deliver one eventual outcome for slow navigation or repeated mutation clicks. Distinguish saved/dispatched actions from failed card updates, retain actionable alias errors, and reject offline/busy source switches before reserving selection intent.

### Compatibility
- Retain version-1 binding, card and output-cache schemas, unchanged schedule epochs, and admitted credentialless peers. Optional authenticated hostname enrichment and display/catalog sidecars require no re-enrollment. Old clients keep basic navigation; destructive manager deletion requires explicit-thread admission support.
- Before downgrading across duplicate cross-device output IDs, stop the Router and retain its derived `output-files/state.json` and `inline-file-cards/parents.json` caches outside their active paths. Do not restore stale binding backups or delete source files. Reopen ephemeral manager controls after restart.

## [1.6.315] - 2026-12-04

### Added
- Open a dedicated Card 2.0 device picker with `/device` or `/device list`, including when the selected device is offline. Show disambiguated names, connection status, five-device pages, Refresh and explicit Switch buttons; update the original card after a confirmed switch.
- Bind device-picker callbacks to the owner, delivered card, revision and offered device epoch. Guard queued switches against disconnection and binding changes, retain existing epoch invalidation, and renew only the successful picker's own snapshots. Bound callback acknowledgements and report unconfirmed outcomes honestly.
- Preserve legacy typed device commands and `/skills`, with the existing text list as card-delivery fallback. No CLI upgrade, alias metadata, thread-manager integration or storage migration is required.

## [1.6.314] - 2026-12-04

### Fixed
- Accept omitted empty `ExecStop` and `ExecStopPost` command lists in successful systemd property output, including output requested with `--all`, so generated Linux user services can start, stop, install and uninstall without a false shutdown-policy rejection. Continue rejecting nonempty stop hooks, missing required scalar properties, incompatible signal or timeout settings, and failed property queries.

## [1.6.313] - 2026-12-04

### Fixed
- Accept AGY's exact truncation-preview banner in archived background-command completion notices, including native typed management arguments. Preserve sender, timestamp, terminal receipt and final task-log identity checks without reading referenced files.
- Keep recovery admission dependent on a verified context prefix, a verified live terminal suffix and a fully idle native Stop. This CLI fix does not reset an already-latched unsafe host, establish the cause of an earlier missed timer, or change other backends, scheduling APIs or the restored 1.6.310 Router renderer.

## [1.6.312] - 2026-12-03

### Changed
- Restore `ScheduledResultCard.ts` byte-for-byte from verified 1.6.310, reverting 1.6.311's label/value table expansion and heading transformations after the mobile layout regression. Pipe tables use the previous native Markdown presentation; long native table cells can still clip and ambiguous inline hashes remain literal.
- Preserve the 1.6.309 compact scheduled-result hierarchy and collapsed task preview, plus 1.6.310 full stored-prompt lookup via `remote_cli_schedule_get` and `/schedule show <id>`. This is a forward-version rollback; 1.6.311 history remains recorded.

## [1.6.311] - 2026-12-03

### Fixed
- Isolate parsed scheduled-result Markdown headings before element size splitting, so preceding paragraphs do not share their card element. Ambiguous inline hashes, code examples and raw regions remain literal.
- Display normal scheduled-result tables as wrapping item/value or labeled row groups, keeping labels attached across continuation cards. Preserve duplicate/empty header positions, short rows and inline formatting; retain source only for ambiguous/nested tables and oversized cells. Handle LF, CRLF and lone-CR block offsets. Formatting is deterministic; stored output, ordinary cards and execution semantics are unchanged.

## [1.6.310] - 2026-12-03

### Added
- Read an existing task's exact stored instruction with `/schedule show <id>` or `remote_cli_schedule_get({scheduleId})`, including UTF-8 byte count, state, backend, timing rule and stored error. List and scheduled-result cards retain their compact previews.
- Keep full lookup read-only and scoped to the current owner and conversation, including terminal records and records from other backends. It creates no operation receipt or card and requires no request ID or native action. Purged and foreign records return the same absence result.
- Validate full lookup receipts in AGY live and recovered history, and expose the tool through the shared MCP, Pi, Claude and Codex catalog. Requires CLI 1.6.310; a Router-only upgrade does not add the tool. Stored instructions are not conversation history or composed runtime context.

## [1.6.309] - 2026-12-03

### Fixed
- Give scheduled result cards a compact heading and a primary result body, with the available task preview in a collapsed Task details panel. Keep thread and working directory in the existing card header.
- Render complete standalone output disclosures as native collapsed panels only on scheduled result cards. Preserve unsupported, nested, incomplete and fenced markup literally, and retain result text through card pagination and Markdown fallback.

## [1.6.308] - 2026-12-01

### Fixed
- Retain AGY worker lane `agy-homes/<executorId>` content when managed process-group exit is unproven even if the session pointer is absent (`shouldRetainAgyWorkerLaneFiles`, L6), and fail safe by retaining files intact when observational retention checks encounter filesystem errors (`EACCES`/`EIO`) rather than erasing files or blocking cleanup, while still erasing confirmed lanes.
- Preserve pre-R1 read, continuity, and detach admission in `loadAgySessionPointer` for valid symlinks, dangling symlinks (treated as absent), hardlinks (`nlink > 1`), and oversized valid JSON (`> 64 KiB`) without modifying external link targets or recursively following symlinks, while marking those shapes non-canonical so physical native erasure (`inspectAgyDeletion`, `shouldRetainAgyWorkerLaneFiles`) retains files (`retain-only`) instead of erasing them.
- Retire eligible historical missing-artifact delegation obligations via a durable additive sidecar marker bound to `(laneId, taskId)` under `delegation-workspaces/retired-obligations/` (created lazily only during retirement rather than globally in `DelegatedWorkspaceManager.initialize()`, serialized by `ensureOwnership()` + `withLane()`, strict `ENOENT` with an existing canonical `artifacts/` directory, excluding live tasks, active/detached scopes, leases, pending/blocked/cleanup/failed-collection holds, corrupt/valid/oversized/temp artifacts, and I/O errors), without touching Git, worktree files, refs, or the global non-resetting two-round closeout limit.
- Add bounded same-handle exit re-probing (`waitForExit` + `waitForManagedProcessGroupExit`, unref'd backoff plus `/abort` and a bounded 1.5 s real event-loop wait on `assertExecutionSafe`, never signaling a raw stored PID) that resumes the shared post-exit finalization path once exit confirms, releases occupied global slots, workspace leases, detached scopes/threads, and live task tracking exactly once, pumps waiting work, preserves `interrupted` state while clearing obsolete blocked wording on recovery, and avoids blaming backend capability when quarantined before executor creation.
- Allow AGY-only metadata-only logical retirement on `/delegation reset` and `/thread delete` for startup-loaded dirty AGY restart orphans (covering single restarts, repeated restarts, and quarantine-then-restart) with a verified missing-artifact sidecar, using read-only artifact verification (`assertLaneArtifactsClosable`, zero `reclaim()`) and persisting `contextRetired` + incremented `contextGeneration` + `nativeHistoryExitUnconfirmed` inside the store write queue without erasing old files or queuing native deletion; allow `/thread delete` when `/clear` or `/new` already set `nativeDeleteRequested` on an eligible AGY restart orphan while keeping the lane record and exit-gated native deletion queue intact (G1). Preserve pre-R2 per-lane partial-success behavior in `resetWorkerLanes` (no preflight; `closeoutRemovedLane` with `allowRetiredObligation: false` still rejects non-AGY or ineligible Part B orphans) and keep detached-scope exclusion scoped to R2 retirement, leaving unrelated non-AGY reset/deletion behavior and `DelegationOwnership` locks unchanged.
- Tolerate unrelated unparseable or schema-invalid sibling `*.json` files only during AGY worker receipt capture and reuse (`verifyAgyDeletionTarget(..., tolerateUnparseableSiblings = true)`), keeping file-shape/I/O/duplicate-session checks and all three native-history erasure callers strictly enforced.
- Keep live AGY hosts attached after local foreground cancellation (5 s) or `session/set_config_option` (10 s) wait timeouts so late native replies (success or RPC rejection) clear pending flags and resume on the same live runtime (preserving attachment and settings admission), retiring unsettled non-active requests via confirmed process-group `close()` only on explicit `/abort` (retryable if `close()` fails, without bypassing foreground cancel, retained-schedule, or occurrence-ownership checks).
- Separate `AgyChatHost` runtime settlement (`settled = !failure && terminal.stopReason === 'end_turn'`) from truthful turn display outcome (`success = settled && result?.success !== false`) so non-error `Stop` failures (such as `MAX_ITERATIONS` on ACP `end_turn`) continue reporting `success: false` while restoring 1.6.306 parity for host scheduling, clean checkpoints, cold-resume host retention, and worker settlement.

## [1.6.307] - 2026-12-01

### Fixed
- Allow logical `/thread delete` of idle AGY threads that have recovery markers, post-restart ACP pointers without prior `/clear`, or retained AGY worker native files while keeping native files untouched on disk; active processes, busy queues, unretired native schedules, and unconfirmed shutdowns still block deletion.
- Allow explicit `/abort` to retire an unsettled AGY runtime via confirmed process-group `close()` after a local 5 s foreground cancellation timeout or 10 s `session/set_config_option` timeout without auto-closing on the deadline (so late native replies still settle on the live host), clear pending request flags on actual child process exit, and allow `/abort` to retry retirement if `close()` initially fails.
- Preserve streamed ACP output on non-main AGY turns (workers, scheduled turns, and managed continuations) when native `Stop` hooks are absent and ACP ends with `end_turn`, without leaking buffered output when native schedules are retained; keep non-`end_turn` / `MAX_ITERATIONS` / `ERROR` terminations reported as failures while preserving runtime settlement parity for `end_turn` without native error text.
- Quarantine syntactically or schema-corrupt AGY session pointers to `<pointer>.corrupt-<timestamp>-<rand>` with durable sync instead of blocking startup, clear, or thread deletion, while still propagating real OS read errors (`EACCES`/`EIO`).
- Keep healthy live AGY hosts on the ordinary execution path (skipping `agy-confirmations.json` and live restricted recovery), scope queued reconnect/5-minute checks to cold recovery turns with explicit failure replies on reconnect drop, and stop marking failed `session/load` attempts as unconfirmed allocations.
- Emit bounded redacted AGY-local diagnostics on model catalog failures while preserving card behavior, and return accurate non-destructive Feishu guidance for cold `/effort` and `/compact`.

## [1.6.306] - 2026-12-01

### Fixed
- Remove AGY conversation admission failures based solely on missing or contradictory observational tool receipts after native request settlement. Main chats and live workers can continue and change idle settings after native failures; actual pending requests, transport identity, shared reset checks and permanent deletion ownership remain enforced. Archive stale AGY allocation, checkpoint-transition and native-schedule records during startup or explicit clear without deleting native history. Other backends retain their existing admission behavior.
- Restore the two-round artifact closeout limit per request. Missing or unresolved artifacts now end the request with a failure after the limit, preserving files and recovery obligations. Additional workers and partial progress cannot reset the limit.

## [1.6.305] - 2026-12-01

### Fixed
- Stop automatic artifact closeout when unconfirmed worker cleanup quarantines the delivery workspace. Report failure once with affected task IDs, including mixed pending artifacts, without weakening process-exit checks or resolving, deleting, or applying preserved artifacts.

## [1.6.304] - 2026-12-01

### Fixed
- Keep failed AGY worker runtimes available for exact process-group exit verification. Separate missing allocation or native-history receipts from live-worker workspace exclusion, while preserving allocation recovery and native-history deletion restrictions.
- Separate ordinary AGY main-chat continuation and model controls from automation history checks. Preserve native failures while allowing subsequent human requests after native completion, without replaying work or treating a local timeout as native completion.
- Preserve specific AGY session-setting failure reasons and recognized native RPC codes through startup diagnostics and settings responses, without exposing raw native error payloads or inferring model removal from an unconfirmed reply.
- Allow correcting a saved AGY model after authenticated recovery fails during startup settings and the failed process is confirmed stopped. Preserve the original conversation and require a fresh authenticated message to resume it.

## [1.6.303] - 2026-11-30

### Fixed
- Initialize managed tools for cold scheduled AGY turns and scope unattended access to inspection of the original owner's schedules.
- Preserve original scheduled execution errors when a later timer-eligibility check also fails, without replaying an occurrence whose outcome is unknown.
- Recognize verified native tool rejection before dispatch and historical read-only task status during AGY recovery without importing command mutation ownership.

## [1.6.302] - 2026-11-30

### Fixed
- Keep newly owned command status checks within the recovered main host's live history boundary, including parallel calls after accepted historical notices; retain independent prefix and command-receipt mutation checks.
- Admit native input for owned ordinary commands with matched callbacks and acceptance receipts; delegate historical same-session status to AGY without inheriting mutation ownership.
- Preserve pending commands across verified still-running timeout notifications, and accept late sibling receipt slots in native status batches without treating insertion as history rewriting.
- Match ordinary tool errors against full planner slots across background, INVALID and denied siblings; accept native pre-dispatch validation evidence for main chat independently of version-specific schemas. Keep worker and unattended admission separate.
- Settle parallel command kills from the same verified cancellation or natural exit without mistaking callback order for missing exit evidence.
- Correlate ordinary AGY native management calls and receipts within parallel planner batches, allow native task listing, and preserve live foreground continuation after confirmed management errors without treating them as command exits.
- Defer changed managed-tool connections on confirmed idle main hosts, including fresh hosts with verified tool errors, without granting worker, timer or reconnect admission.

## [1.6.301] - 2026-11-29

### Fixed
- Accept catalog-validated offline AGY model preferences for saved main conversations with clean scheduling checkpoints. Preserve the original selection and schedule eligibility, and confirm the model before the next admitted prompt. Migrate verified legacy checkpoint hashes before persistence, confirm recorded native defaults on cold reset, allow corrective preferences after startup rejection, and report post-persistence uncertainty explicitly.

## [1.6.300] - 2026-11-29

### Fixed
- Allow immediate thread deletion after clearing eligible workers, and clean up task records when only completed deletion receipts remain.

## [1.6.299] - 2026-11-29

### Fixed
- Allow deletion of an idle thread when legacy non-AGY Worker records awaiting native cleanup lack session identities, while retaining uncertain Worker state and native history.

## [1.6.298] - 2026-11-29

### Fixed
- End automatic artifact closeout with a manual recovery notice when the only remaining worktrees have missing artifact receipts and are explicitly preserved for recovery.

## [1.6.297] - 2026-11-29

### Fixed
- Restore a bound timer on the original AGY session after restart. Recovered main chats can create timers with archived command notifications and failed tool receipts.
- Accept late receipts from a retired AGY worker when loading its conversation for a new assignment.
- Allow the AGY model preference to change across clean session recovery while preserving session identity, permissions and history verification.
- Keep recurring AGY schedules active after a confirmed idle failure or temporary unavailability of the original host. Each future slot verifies its binding before execution.

## [1.6.296] - 2026-11-29

### Fixed
- Save validated model preferences for checkpointless offline AGY main conversations and confirm them on authenticated resume. Allow live model changes after settled foreground tool errors or a settled explicit main-chat abort. Refresh or retire invalid settings cards after failed mutations and report recognized AGY blockers.

## [1.6.295] - 2026-11-29

### Fixed
- Resume the same managed AGY conversation for a new assignment when the previous worker exited with an unknown tool outcome, including older saved sessions.

### Removed
- Retire built-in SSH machine management and its remote container, file, replacement and backup commands. Reject retired requests locally and remove obsolete machine settings from active configuration and recovery snapshots on upgrade.

## [1.6.294] - 2026-11-27

### Fixed
- Preserve the original error and output from a confirmed AGY scheduled failure when the same conversation becomes ineligible for future timers.

## [1.6.293] - 2026-11-27

### Fixed
- Host-scheduled turns stop with an actionable result when a required question or approval has no interactive delivery route. Supported approval cards remain available.
- AGY keeps its original main chat available after a verified ordinary tool error on a scheduled turn following restart. Changes to managed tools can wait for a confirmed reload.
- Codex honors cancellation and rechecks the original session and owner before submitting a scheduled turn, including during session restoration and speed lookup.

## [1.6.292] - 2026-11-27

### Fixed
- An AGY worker can finish its current assignment when a foreground shell command moves to the background and its matching exit notification arrives during the same turn. The worker still requires native Stop and ACP completion, and a background receipt still prevents ordinary reuse after completion.
- Allow a subsequent assignment on the same AGY worker lane to load the original conversation after a confirmed interruption and process-group exit. Keep the cancelled assignment terminal and dispatch only the new objective.

## [1.6.291] - 2026-11-27

### Fixed
- Preserve the original AGY conversation and its bound host timer when a settings request arrives immediately after a clean restart.
- Preserve authenticated foreground continuation when managed tool registration changes on a recovered AGY host with unverified history.

## [1.6.290] - 2026-11-27

### Fixed
- Resume eligible host timers on an authenticated, idle AGY conversation with verified synchronous tool history. Preserve the original schedule, checkpoint ownership and skipped-slot receipts.
- Allow the original user to answer AGY questions during recovery, cancel queued recovery before dispatch, and continue after an idle AGY transport exits.
- Tolerate small clock differences when delivering authenticated Feishu messages and wait for binding confirmation before routing a recovered conversation.
- Show skipped scheduled occurrences on the result card and repair a relocated file-login link when refreshing an AGY catalog.

## [1.6.289] - 2026-11-26

### Fixed
- Restore a missing shared AGY file-login link when refreshing models for an existing thread.

## [1.6.288] - 2026-11-26

### Fixed
- Add a device preference for AGY file-backed authentication across model discovery and ACP sessions, and accept confirmed XHigh model variants.
- Query the AGY catalog in the working directory and profile of the selected main thread, including settings-card refreshes.

### Changed
- Fit the full model catalog on one card when compact model buttons and speed controls fit the Feishu limits.
- Show the page and catalog size beside paginated model and effort choices, with navigation directly below the choices.

## [1.6.287] - 2026-11-26

### Fixed
- Admit the next ordinary AGY main-chat message after a confirmed idle foreground terminal, including after recovery, parallel tool failures, and unfamiliar tool results. Preserve separate checks for automation and worker reuse.
- Allow the admitted human foreground to query its own schedule catalog during AGY recovery.
- Preserve the original Feishu route for queued AGY recovery messages, and rejoin the original session after a settled native host exits between messages.

## [1.6.286] - 2026-11-26

### Added
- Recover an eligible original AGY main conversation on the first ordinary Feishu message after host loss. AGY may process pending native input together with that message.
- Skip unadmitted AGY timer occurrences that are waiting for an ordinary user message while retaining future recurring slots. A verified text-only recovery can requalify for host-timed turns.

## [1.6.285] - 2026-11-26

### Changed
- Queue online scheduled runs on their original thread in order with confirmed chat. Busy threads can drain overdue runs without the former one-minute cron expiry, with at most one waiting run per schedule.

## [1.6.284] - 2026-11-25

### Fixed
- Resume the original AGY main chat after a clean restart when a background command's completion notification tried to start another shell command and the CLI verified the denial and completion.

## [1.6.283] - 2026-11-25

### Changed
- Raised the shared limit for active CLI-managed schedules from 5 to 30 per CLI instance.

## [1.6.282] - 2026-11-24

### Fixed
- Preserve AGY conversation continuity for verified ordinary tool failures in host-timed turns and allow eligible original sessions to resume after a verified clean shutdown.
- Recognize verified pre-dispatch argument errors for AGY 1.5.13 file reads, writes, edits and web searches so the model can correct its arguments on the original session.

## [1.6.281] - 2026-11-24

### Fixed
- Preserve live AGY main chat and existing host-timer eligibility after a verified ordinary foreground tool error and successful native turn completion. Worker reuse and process restart still require their own evidence.

## [1.6.280] - 2026-11-23

### Fixed
- Allow AGY to read the native status of an owned background command, including after exit. Track completion notifications independently of scheduling admission so a verified denial of an extra shell request permits the next ordinary message. An eligible pinned scheduled turn waits for verified idle before delivery.

## [1.6.279] - 2026-11-23

### Fixed
- Keep an ordinary AGY conversation available after a verified refusal of a native task-management request, including repeated status checks, input requests and requests for a task that has already finished. Only an exact stop request for an owned, outstanding shell command can execute. The next prompt waits for confirmed completion.

## [1.6.278] - 2026-11-22

### Fixed
- Keep an ordinary AGY conversation available when the model asks about its own background shell command. Verify the target of a stop request and wait for native completion before accepting another message on the same session.

## [1.6.277] - 2026-11-22

### Fixed
- Keep CLI-managed recurring schedules active after an individual execution fails. Show the latest occurrence outcome separately from the next due time on the schedule card.

## [1.6.276] - 2026-11-21

### Changed
- Open the Feishu schedule list on current tasks and provide a history view for terminal records.

## [1.6.275] - 2026-11-21

### Fixed
- Keep the live AGY session available for the next scheduled turn after a verified background command notification attempts one additional shell call. Verify its denial and the idle native stop before resuming.

## [1.6.274] - 2026-11-20

### Fixed
- Allow an ordinary AGY chat to continue on its live session after the native transcript confirms that the hook denied an unsolicited `manage_task` list call and the turn completes.

## [1.6.273] - 2026-11-19

### Changed
- Add illustrated Tips for the command menu, recurring schedules in the originating thread, and direct replies after switching threads. Update the abort and clear illustrations to explain their effects on scheduled work.
- Machine commands connect to an SSH host or SSH config alias. If an existing machine prompts for a destination, set it with `/machine add`.

## [1.6.272] - 2026-11-19

### Fixed
- Preserve confirmed Feishu queue entries when interrupting a scheduled turn, and resume the original thread after the interruption settles.
- Distinguish an occurrence cancelled before dispatch, a native interruption, and a turn that completed while cancellation was pending. Preserve future recurring runs.
- Release stale Claude busy and approval state, retain ACP session selections across transient load errors, and allow AGY reset to finish after native shutdown is confirmed.
- Restore verified local catalogs after corruption. When only thread identities cannot be recovered, start chat in an isolated catalog for the verified device and keep the old history.
- Retry undelivered results without rerunning the prompt, bind queue actions to the original card and device binding, and surface delayed menu failures on the originating card.
- Require a Feishu text delivery receipt, route direct replies to the originating thread, and retire Processing cards when dispatch fails.
- Revalidate queue ownership before backend entry. Resume confirmed chat on reconnect with the same binding and expire stale work after rebind or an unverifiable legacy disconnect.
- Let chat continue after a saved attachment disappears. Report pending cleanup after a committed thread deletion and permit file enrollment receipt retries on the original card.
- Deliver completed-only Codex answers to schedule follow-ups and identify retained worker changes when delegated work and its coordinator follow-up both fail.

## [1.6.271] - 2026-11-19

### Fixed
- AGY main conversations can continue CLI-managed schedules after a verified background command finishes in the same session. A pending command defers prompt admission.

## [1.6.270] - 2026-11-19

### Fixed
- Deleting an idle thread with archived main AGY ACP selections releases its name and thread slot. The CLI tracks deferred native history cleanup by the original thread ID across restarts.

## [1.6.269] - 2026-11-19

### Changed
- Browse subcommands inside the Feishu command menu. Schedule lists, forms, and nested cleanup actions are reachable from the same shortcut, and Back returns to the previous level.
- Select bound devices by name and browse worker settings, saved-session controls, and tip subscriptions from the same card.
- Keep list buttons usable across repeated reads and accept navigation while a previous command is responding. Refresh stale controls without repeating their action.

## [1.6.268] - 2026-11-19

### Added
- Open a grouped Feishu command card from `/skills` or the skills bot menu. Launch existing settings, device, thread and queue controls, or submit parameters for scheduled tasks and other commands. Use `/skills list` for backend skill discovery.

## [1.6.267] - 2026-11-19

### Changed
- Use the CLI timer for new schedule definitions and retain legacy ownership and cleanup records across upgrades.
- Align schedule help and Feishu refresh feedback with the local task catalog.
- Block unmanaged native scheduling in both DSH foreground conversations and delegated workers.

## [1.6.266] - 2026-11-18

### Changed
- Preserve future cron runs when the owner aborts the current scheduled occurrence.
- Clear the original conversation's framework-managed schedules and stored schedule history on conversation reset.

## [1.6.265] - 2026-11-18

### Changed
- Enable CLI-owned one-shot and five-field cron schedules by default for Claude Code, Codex, DSH, AGY, OpenCode, Kimi, Pi, and ZCode. The CLI handles timing, cancellation, startup recovery, and delivery retries without inference. Each occurrence targets the original conversation and its owner's Feishu thread.
- Reload saved definitions after a CLI restart, skip cron firings missed offline, and suppress repeat dispatch when the previous dispatch outcome is unknown. Running a task still requires safe access to its original backend conversation.
- Require a Router that confirms the current user and device binding epoch. Recheck this binding before dispatch and Feishu delivery.
- Use the managed task ID to cancel future runs. Existing native tasks remain available for manual cleanup without migration.

## [1.6.264] - 2026-11-18

### Fixed
- Keep AGY ACP foreground turns open while native questions await an answer. Route replies to the same session and require the native Stop receipt before completing the turn. Release queue admission when a failed foreground leaves the host fenced.

## [1.6.263] - 2026-11-18

### Fixed
- Restore agent-requested cleanup and new schedule creation in the original managed Claude session after a restart. Install SDK admission hooks at initialization and reject unclassified resumed input without a current foreground command. Explicit Cron disables remain effective.

## [1.6.262] - 2026-11-18

### Fixed
- Refuse Claude schedule creation when native initialization reports missing Cron tools or lifecycle support, before reserving schedule ownership or returning a native creation action.
- Report when Claude started with Cron disabled. Reviewed cleanup requires a native inventory and an exact deletion receipt for each selected task.
- Start the AGY same-turn native receipt deadline at the exact authorized tool dispatch, so model reasoning, tool discovery and operation polling do not expire an uninvoked action. Keep bounded post-dispatch waits and existing uncertainty protections.
- Retire pending AGY actions on foreground completion, cancellation or ownership loss; a final inventory receipt cannot authorize a successor action after its turn ends.

## [1.6.261] - 2026-11-18

### Fixed
- Correct AGY scheduling capability text: legacy stream-json selections require explicit clear, and managed workers use ACP without native scheduling. This does not change execution, ownership or cleanup policy.

### Tests
- Replace obsolete AGY stream-json activity and internal-queue fixtures with ACP/hook terminal, cancellation and overlap regressions; exercise the real managed-child registration guard.
- Canonicalize receipt fixture HOME through the native realpath API, expose bounded capture diagnostics in tests, and verify alias/replaced-root refusal before any prompt. Windows CI remains required for platform acceptance.

## [1.6.260] - 2026-11-18

### Changed
- Use ACP exclusively for AGY main and worker conversation execution. Remove persistent stream-json spawning, parsing and fallback; legacy selections require explicit clear. Keep native history, exact ownership and cleanup guards.
- Confirm AGY live model/effort controls, route manual approvals, preserve native hook terminal errors, and record worker creation receipts before prompting. Loaded or reconfigured sessions cannot acquire fresh scheduling admission; uncertain outcomes remain refused.
- Increase global occupied worker capacity to 20 and effective Git-request parallelism to 12. Keep the cumulative 12-task quota, serial non-Git workspaces, admission rejection at full capacity, FIFO, cancellation and exact exit/artifact slot accounting.
- Forward AGY image inputs over ACP and retain bounded native informational helpers and explicit summarize-then-reset compaction. No automatic schedule restoration or exit-time handoff is added.

### Fixed
- Restore only proven-owned stale AGY hook overlays after exact prior owner/group exit, using per-HOME kernel exclusion and durable atomic restoration metadata. Preserve user hook edits and refuse unknown legacy or ambiguous ownership with actionable diagnostics.
- Permanently fence AGY host continuity after any requested tool denial or observed background-task creation receipt, including DONE receipts followed by successful Stop. Older continuity receipts no longer grant worker reuse.
- Keep worker-card Clear truthful for unconfirmed AGY allocation/schedule ownership, archive ACP selections, and guide settings attempts on refused saved main selections to explicit clear. Busy AGY transitions do not bypass shared reset admission.

## [1.6.259] - 2026-11-17

### Fixed
- Reopen existing DSH refusal markers with write access before flushing on Windows, without truncating evidence or bypassing file/symlink validation. Repeated marking retains the permanent refusal and all durability checks.
- Preserve the original interruption diagnostic when retained cancellation fails. Cancellation still reports its error and retains intent; confirmed process exit is never promoted to native deletion success or permission to clean up through a successor.

### Tests
- Correct late Claude CREATE fixtures to assert unresolved deletion separately from confirmed process exit, retaining the exact handle, interruption reason and no-successor-prompt assertions.
- Await delegation terminal receipts before asserting notice counts, with a controlled final-metadata gate. Give native artifact entry and completion separate 30-second fixture phases, with regressions for false shared-budget timeouts and continued ownership after real phase timeouts. No production Git deadlines or publication gates were relaxed.

## [1.6.258] - 2026-11-17

### Fixed
- Configure fresh AGY ACP model and thinking-level selections through session controls instead of unsupported launch flags. Persist allocation before setup; grant host admission only after native state confirms the requested settings.
- Fence prompts during initial ACP setup and invalidate setup on competing session controls, cancellation or process retirement. Preserve ordinary ACP backend behavior and DSH callback ownership semantics.
- Report sanitized startup stage/category diagnostics and visible pre-allocation stream-json fallback. After allocated setup failure, keep the saved selection refused, release only a confirmed-closed runtime, and support explicit archival reset without restoring saved sessions or exit handoff.

### Tests
- Cover settings confirmation, native aliases, rejected controls, setup races/timeouts, guided refusal/reset and generic ACP backends. Live ACP model/effort switching still uses the existing unverified stream-json transition; use explicit clear for fresh ACP settings.

## [1.6.257] - 2026-11-17

### Changed
- Remove automatic schedule restoration and the cancelled recovery experiment: HTTP admission server, durable journals, DSH controller, recovery capability flags and startup reconstruction. Native schedules run in the live original conversation; host loss or restart marks unfinished work interrupted without replay.
- Keep shutdown and updates free of schedule handoff, model/RPC checkpointing and result draining. Idle future definitions do not indefinitely block updates; active work, native mutations and pending results retain their safety gates.
- Preserve catalog versions 1–6, exact cancellation and cleanup, history purge selectors, outbox acknowledgements, per-thread isolation and original native histories. Legacy ownership metadata authorizes cleanup only; unsettled queued native work still blocks unsafe resume. Historical AGY/DSH cleanup without a supported management route no longer consumes live quota. Persist exact DSH session attribution before CREATE, including ambiguous failures, without fencing unrelated fresh sessions.
- Saved AGY ACP chat remains non-resumable even without a schedule-owner journal. Explicit `/clear` may detach an owner-free selection while retaining native history and unconfirmed-retirement evidence; thread data erasure remains blocked. No automatic reset or old-session execution is authorized.
- Compact definitively refused DSH creation attempts before the session marker so startup failures do not fence ordinary chat. Inactive AGY owner journals, including retired ones, continue to block thread-wide reset and directory changes across backends; use a new thread.
- Preserve late CREATE deletion identities during shutdown without waiting for native work, keep original interrupted diagnostics, and load catalog state with older Routers while withholding unsupported result delivery.
- Preserve the reviewed AGY owned-host retirement ordering and in-turn purge fixes from 1.6.256. Keep the unrelated compact-summary handoff.

### Tests
- Cover live native scheduling adapters, restart interruption without reconstruction, no exit-time scheduling RPC, legacy catalogs, cancellation/purge/outbox and ordinary chat. Remove tests exclusive to the deleted recovery and exit-handoff implementations; retain lifecycle safety regressions.

## [1.6.256] - 2026-11-17

### Fixed
- Retire the exact owned AGY host before deleting or resetting a thread whose schedules were cancelled before their first possible wake. Directory changes follow the same ordering; unknown predecessors, live siblings, checkpoint transitions, and unconfirmed exits still retain their evidence.
- Give AGY schedule purge its native management scope during a foreground turn, preserving exact list/kill receipts, request identity, siblings, and unresolved retirement obligations. History-only cleanup does not start native work.

### Tests
- Add synthetic production runtime and handler/service/provider regressions for retirement ordering, in-turn purge, stale ownership, and isolated cleanup.

## [1.6.255] - 2026-11-17

### Fixed
- Share AGY's `antigravity-cli/antigravity-oauth-token` login file with per-thread HOME directories, including threads initialized before login. Preserve thread-local credential replacements and private conversation data.

### Tests
- Add isolated filesystem regressions for native login discovery, later login, refreshed credentials, and local replacement preservation without launching AGY.

## [1.6.254] - 2026-11-17

### Removed
- Remove experimental retained-host mode, its launch flag, standalone host runtime, supervisor, pinned bundles, and reduced gateway profile. Ordinary startup, shared ownership safeguards, and native schedule recovery remain supported.
- Remove retained-host configuration checks without adding a migration gate. This release does not add recovery after an abrupt stop without an exit checkpoint.

## [1.6.253] - 2026-11-17

### Fixed
- Automatically remove failed fresh schedule attempts that the provider definitively refused before native admission, including native timezone mismatch. Compact existing proven refusal rows at startup while retaining owner-bound replay fences and the original failed request response.
- Preserve ambiguous creations, recovery failures, cleanup obligations, concurrent operations, and pending results. Keep refused records if safe compaction cannot be persisted or replay-fence capacity is exhausted.

### Tests
- Cover synthetic native timezone refusal, request receipt retries, restart replay denial, startup compaction, cancellation races, retained results, and persistence/capacity failures.

## [1.6.252] - 2026-11-16

### Fixed
- Quarantine failed Claude schedule restoration and consumed recovery checkpoints without retrying uncertain jobs. Join the exact failed management turn, or recycle an isolated stalled management host while preserving its original native session. Keep admitted work, late receipts and result acknowledgements protected.
- Allow explicit new schedules in the original session after same-boot host exclusion, including legacy ownership receipts. Record native host identity and preserve dirty predecessor diagnostics separately; new admission does not certify historical task completion or authorize replay.
- Register response recipients before schedule recovery admission checks so fenced commands receive their response. Failed-only history no longer blocks update or shutdown after live recovery work settles.
- Preserve clean pending siblings when an earlier restoration still owns thread admission, and retry them after exact settlement subject to current admission checks.
- Bind recovery and cleanup to the job's ownership incarnation across clean handoffs, while retaining archived predecessor uncertainty for older jobs.
- Clear the native recovery deadline before persisting successful activation so slow checkpoint writes cannot strand an already recovered job.

### Tests
- Add public MessageHandler and synthetic native adapter coverage for recovery timeout, late terminal, bounded process recycle, ordinary chat and fresh scheduling in the same session and boot; cover durable results, repeated restart, legacy receipts, process identity and live-owner conflicts.

## [1.6.251] - 2026-11-16

### Fixed
- Preserve unreported attachment failures across cancellation, interrupted reporting and persistence errors instead of treating an unfinished report as acknowledged after restart.
- Retire uninvoked native scheduling authorizations when their exact invocation ends, including autonomous scheduled work. Keep live-turn tool discovery independent from result deadlines and preserve ownership of already-invoked mutations and late receipts.

### Tests
- Add regressions for cancellation after attachment metadata publication with failed rollback, and for stale deletion authorization surviving a completed scheduled invocation into an unrelated foreground turn.

## [1.6.250] - 2026-11-16

### Fixed
- Keep schedule listing observational: inventory errors preserve active task state and admission, unresolved records never trigger automatic cleanup, and list receipts reject unexpected native mutations. Verified native absence remains distinct from execution completion.
- Separate current-turn native invocation waiting from receipt deadlines so model and tool-discovery delays do not expire an uninvoked action. Preserve bounded native-result and out-of-turn management waits and retire actions on turn end, local errors, timeouts, abort, or owner loss without discarding uncertain mutation ownership.

### Tests
- Cover read-only listing through slash commands and managed tools, inventory uncertainty and absence, pending cleanup, delayed native invocation, result deadlines, foreground errors without native result frames, and late-receipt isolation with synthetic fixtures.
- Isolate recovery catalog-lock release/reacquisition tests in the existing fork pool to prevent inherited descriptors from transiently retaining a released lock during concurrent test-worker startup.

## [1.6.249] - 2026-11-16

### Fixed
- Persist consumption of reported attachment failures so oversized or rejected files do not block later ordinary messages after a client restart. Preserve the first associated command's error and explicit-reference rejection.

### Tests
- Cover failure reporting, inbox recreation, explicit rejected references, and subsequent ordinary-message execution with isolated attachment fixtures.

## [1.6.248] - 2026-11-16

### Fixed
- Separate automatic-update preparation from installation in logs. Failed finalization releases global update admission while preserving affected schedule-thread fences; unrelated chat remains available, and retries check readiness without replaying uncertain handoff operations or starting model-mediated recovery.
- Remember successful package installation across finalization failures so retries do not reinstall the same version. Installation and restart still require confirmed preparation.
- Separate drained-host retirement admission from native exit proof. Explicit stop joins original executor groups, persists late callbacks and releases ownership only after confirmation; failed exits retain the same handles for retry.

### Added
- Add an opt-in retained native host with a separately updated command frontend, authenticated local epochs, durable operation receipts, scheduled result delivery and single-writer storage. Frontend replacement keeps the original host and does not invoke native schedule management. Existing monolithic sessions are not imported; the opt-in command profile and host failure/restart limitations are explicit.
- Connect private retained-host launch records to verified immutable runtime bundles and independently named Linux/macOS service supervisors. Reusing a running owner does not restart it; uncertain or previously stopped owners require reconciliation. Windows supervision is unsupported. Actual service-manager, package-installation and live Router acceptance remain required before deployment.

### Tests
- Isolate retained-host and schedule-handler native lock tests in separate test processes, preventing unrelated child creation from transiently inheriting their locks.
- Verify real Claude/AGY continuity in isolated Linux namespaces with deterministic loopback providers: stable native identities, once/cron execution across frontend replacement, ACK replay without execution replay, and zero inference or management calls during replacement and drained-host stop. This does not verify live services or macOS/Windows.
- Align the legacy Claude installer-failure regression with retained thread fences and assert no recovery requests after failure or reconnect.

## [1.6.247] - 2026-11-16

### Fixed
- Retire existing AGY hosts during shutdown even when a thread's reset generation is corrupt or unreadable. Use stored backend summaries only for teardown; retain execution admission checks, original context data and the requirement to confirm host retirement before schedule catalog cleanup.

### Tests
- Await asynchronous AGY context reset in backend-isolation fixtures and complete discovery/shutdown test doubles. Cover corrupt-generation shutdown and unconfirmed AGY exit without weakening lifecycle guards. Join schedule recovery and durable ACK settlement before reading the catalog in restart fixtures, avoiding concurrent readers during Windows file replacement.

## [1.6.246] - 2026-11-16

### Added
- Add a reusable original-session AGY ACP schedule host/provider and authenticated hook/transcript bridge. Join native tool-step receipts, SYSTEM sender provenance and native Stop batches; bound canonical native transcript reads and preserve user hook groups. Native AGY owns once/cron timing and inference.
- Carry AGY identities through the existing schedule catalog, durable outbox, result ACKs and Router cards. Isolated Linux acceptance exercises the compiled adapter with real native timers and a deterministic loopback provider; external delivery is mocked. Fresh production AGY sessions now use this ACP path through the executor factory, MessageHandler commands and session-scoped MCP scheduling tools. Saved stream-json sessions remain compatible without silent migration. No AGY version restriction or client timer fallback is used.

- Register AGY managed tools with standard ACP session-scoped MCP servers. Preserve user hook configuration in a private HOME overlay; retire the exact host group before catalog shutdown. Completed one-shots do not start cleanup inference from a terminal callback, and inactive-thread deletion checks retained AGY ownership. Explicit context reset after confirmed retirement discards, rather than replays, old work.

### Fixed
- Require matched native invocation start/completion evidence and stable completed output before settling an AGY batch. Recheck each new wake and management receipt against current ownership while retaining already admitted late results after cancellation; native execution counters are not treated as globally unique IDs.
- Fence AGY successor prompts on the previous host's confirmed transport close, including abort, unexpected exit and model/effort recycling. A bounded exit timeout retains the original conversation and blocks execution until explicit retirement is confirmed; signalling a process is not completion evidence.
- Join AGY shutdown before context reset, managed-tool reconfiguration or thread-data removal. Invalidate prompts waiting on a retired context and report stream-json abort's loss of session-only timers explicitly.
- Add deadline-bounded original-conversation AGY continuation after foreground cancellation and orderly restart/update recovery through the shared catalog. Persist and exclusively consume clean handoff proof before loading; preserve exact task ownership and outbox identities across native definition rebinding. Exact cancellation before any possible first wake can retire an individual task, preserving sibling recovery and allowing clean chat restoration after all tasks are cancelled. Unknown queued work, dirty exits, expired one-shots and cancelled jobs are not replayed.
- Restore checkpointed no-job AGY conversations on ACP without resetting their context. Uninstrumented saved stream-json sessions remain compatible and refuse unsafe migration before inference. Ordinary no-job abort/settings behavior is preserved.

## [1.6.245] - 2026-11-16

### Fixed
- Record verified pre-dispatch native schedule refusals so failed creation can be purged without leaving an unresolvable cleanup obligation. Preserve uncertainty after native admission or mutation.
- Add exact-ID `forgetUnresolved: true` and `/schedule purge <managed-id,...> --forget-unresolved` for user-requested erasure of cleanup tracking whose history was already purged. Preserve durable replay fences, ownership, pending-work guards, and native-absence warnings; never invoke native tools or claim native deletion when forgetting metadata.

## [1.6.244] - 2026-11-15

### Fixed
- Delete selected owned schedule history and queued results even when legacy native attribution is missing. History removal and unresolved native cleanup are separate results; running work, pending operations, in-flight delivery, owner generations, and sibling schedules remain protected.
- Persist a bounded deletion-only cleanup ledger, durable request selections and permanent replay fences atomically with history removal (catalog format 5, requiring CLI 1.6.244 or newer while cleanup entries or request receipts are present). Keep no prompt/output text or execution-recovery permission. List remaining obligations and retry them through the existing purge command/tool; exact attributed Claude selectors retain prompt digests for deletion and fresh absence verification in the original bound session.
- Keep deletion-only cleanup visible and retriable for the same authenticated user/thread across context generations without changing original provenance or live-record isolation. Avoid blocking DSH context reset where no supported cleanup route depends on retaining that session.
- Preserve explicit native-cleanup limitations for missing session attribution, unconfirmed predecessors and unsupported backend capabilities. An empty unrelated session never proves global absence; Router upgrades alone do not change CLI cleanup behavior.

## [1.6.243] - 2026-11-15

### Fixed
- Wire production history purge to fresh original-session Claude inventory under the existing cleanup lease. Exact saved session, working directory, thread and marker attribution plus framework-confirmed predecessor retirement permit removal after reviewed native deletion, without requiring execution-recovery model metadata or recreating tasks.
- Persist confirmed native cancellation and execution retirement for Claude and DSH so later history purge can survive a CLI restart. This optional cleanup receipt uses catalog format 4, never grants execution admission, and requires CLI 1.6.243 or newer to read while present.
- Report missing attribution and uncertain predecessor work separately from native presence. Empty inventory in another session does not erase legacy history; unresolved cancellation tracking and sibling schedules remain intact.

## [1.6.242] - 2026-11-15

### Changed
- Permit scoped agent tools to execute reviewed native schedule deletion without a separate owner-text confirmation. Preserve exact inventory, owner/session, expiry, sibling and native-action receipt checks; keep the existing text command compatible.
- Add managed schedule purge tools and commands: cancel first, remove only verified retired history and queued output, and report pending cleanup per task. Persist bounded ID/owner replay fences in catalog format 3; older format-2 clients cannot downgrade this catalog.

### Fixed
- Release expired native CronList read authorizations to prevent capacity exhaustion after repeated missing receipts. Report the stalled timeout stage without implying that an inventory read created a task; retain uncertain mutation receipts for reconciliation.

## [1.6.241] - 2026-11-15

### Fixed
- Add explicit `/schedule cleanup review` and owner text confirmation for exact session-only Claude Cron definitions, including legacy/native-only tasks without managed recovery metadata. Bind short-lived reviews to owner, connection and native host/session, verify full structured inventory before and after deletion, reconcile lost receipts only from fresh absence, and preserve unknown predecessor status. Project-persisted definitions without session attribution remain blocked. Expose review through managed scheduling tools without a model confirmation endpoint.
- Check live managed admission at every Claude wake, including recovered jobs. Interrupted, cancelled, faulted or retired owners cannot admit new occurrences even when native cleanup fails; preserve already-admitted completion callbacks and independent sibling jobs.
- Accept omitted native CronList recurrence for one-shot cancellation while rejecting malformed values and preserving exact definition and ownership checks.
- Hold scheduling-enabled Claude startup with the native `--await-initialize` barrier before restored timers can run. Disable native Cron per process for non-owning foreground hosts, restricted hosts, delegated workers and external compaction; the previous settings flag did not suppress restored execution. Preserve owned adoption, delivery and exact cancellation without changing native timers.
- Guard resumed foreground Claude schedules before chat independently of managed-tool registration. Verify callback-hook policy, reject unowned restored wakeups before inference, and preserve exact-owned adoption and delivery. Do not infer scheduler suppression from launch settings, delete unverifiable legacy definitions, or claim already-admitted predecessor work is stopped.
- Continue unresolved delegated artifact closeout in the original coordinator request/session instead of failing after two rounds. Preserve explicit integration decisions, durable receipt and ancestry checks, worker-launch/tool-call admission limits, and existing backend failure handling; do not replay completed workers or original attachments.
- Pace repeated unresolved closeout with a 1–30 second capped backoff. Cancel waits on abort, conversation retirement, or shutdown, retain request/queue ownership, and recheck durable disposition before another model turn.

### Tests
- Cover reviewed cleanup authorization, stale inventories and hosts, partial/error-after-commit retries, missing/foreign ownership receipts, sibling callbacks, catalog attribution and authenticated command/tool routing. Isolated Linux native acceptance verifies exact deletion and absence after a second resume while unknown scheduled wakes make no inference requests.
- Cover continuation beyond two rounds, capped pacing and timer cleanup, cancellation during waits, model/compaction retries, unchanged admission limits, and pending/unavailable artifact preservation with synthetic executors and real Git fixtures.

## [1.6.240] - 2026-11-15

### Fixed
- Route interrupted Claude schedule cancellation through a removal-only native inventory operation when the live handle is gone. Require the original session/model, durable ownership evidence, exact native ID, full marked prompt and rule before deleting; verify absence afterward without creating or admitting work.
- Preserve cancellation intent and report partial cleanup when a same-boot predecessor remains unconfirmed. Legacy records without ownership evidence now fail explicitly instead of returning an unchanged interrupted record as a successful cancellation. Direct unscoped native deletion remains denied.

### Tests
- Cover scoped inventory/deletion receipts, mismatched ownership, expired one-shots, stale and late replies, repeated cancellation, sibling execution, predecessor fences and cancellation tombstones using isolated synthetic protocol fixtures.

## [1.6.239] - 2026-11-14

### Fixed
- Require exact boolean recurrence evidence when adopting native Claude schedules. On handoff-completion retries, publish the durable clean ownership receipt only after the captured host's drained EOF exit; a successful exit before that boundary is insufficient.
- Reconcile Claude schedules against structured native CronList receipts, adopting exact owned definitions without duplicate creation. New recurring jobs may resume future firings after verified same-machine reboot using durable session ownership and exclusive catalog/host locks. Same-boot crashes, unknown predecessors, unexplained native absence and uncertain one-shots remain blocked; cancellation tombstones and the existing orderly path are preserved.
- Give the CLI main process the first systemd stop signal with `KillMode=mixed` and an explicit 90-second supervisor timeout. Migrate only recognized generated legacy units before explicit service operations, verify effective overrides, preserve custom units, and report failed/timed-out stops without removing the unit.
- Keep the Router connection available until native shutdown handoff and result acknowledgement settle; disconnect afterward, preserving cleanup errors and idempotent shutdown.
- Remove exact Claude version, OS and architecture allowlists from native model control, retained-process interruption and orderly schedule recovery. Use actual initialized process/session identity, native tools/hooks/lifecycle capabilities and correlated receipts instead; newer capable ARM64 hosts are no longer excluded solely by their build or architecture.
- Preserve restricted/worker recovery exclusions, uncertain-outcome fences, admitted-work drain, background inventory and confirmed predecessor exit. Missing protocol evidence never authorizes automatic recreation or false success.

### Tests
- Cover newer ARM64 and simulated macOS/Windows protocol branches, absent version metadata, missing lifecycle capabilities, changed process/session identity and original-session recovery. These synthetic tests do not establish native support on every OS or Claude release.

## [1.6.238] - 2026-11-14

### Tests
- Verify Claude model switching with the real isolated Linux 2.1.311 host and a loopback fake provider, including autonomous timing and late acknowledgement. Add a regression for a resumed unowned wake whose blocked hook still produces a successful native terminal; this is not schedule recovery proof.

### Added
- Add a versioned provider-neutral schedule recovery contract for authoritative persistent reattachment or predecessor-fenced reconstruction. Persist execution intent, cancellation intent and bounded occurrence deduplication; reconcile eligible records after Router readiness without a foreground message.
- Require original owner/backend/directory admission, serialize recovery and retain ambiguous native receipts. Expired one-shots and crash-interrupted executions are not replayed. Legacy terminal records remain terminal.
- Add an explicit provider-neutral skip-unadmitted handoff policy. Claude 2.1.311 on Linux x64 fences UserPromptSubmit admission, skips pending occurrences without replay or successful delivery, drains admitted work/background tasks, verifies owned native deletion and joins a no-escalation EOF exit. Persist stable ownership before CREATE and verify native inventory in the original session before reconstruction.

### Changed
- Use acknowledged native `set_model` for live Claude 2.1.311 sessions on Linux x64, retaining process/session/managed-tool registration and future jobs. Support native default and card/global reset semantics; cold selection does not spawn a host. Other live builds/platforms refuse the change without a destructive fallback.
- Fence model-control uncertainty, bind receipts to the captured host/session, and keep timed-out preferences unsaved even on late acknowledgement. Allow only explicit same-host retries after settled internal errors; retain destructive context reset as an explicit recovery option. Refuse restart-based effort changes while managed native schedules exist.
- Enable DSH orderly recovery through native serialized deletion, queued-turn drain, session flush and confirmed owned-host exit. Resume the original session automatically after Router readiness and reconstruct only future firings from a consumed durable clean checkpoint.
- Prepare native handoff before automatic installation; restore suspended jobs after failed installation or manual install-only updates. Waiting eligible Claude and DSH jobs no longer block updates indefinitely; uncertain drain/exit/restoration retains admission and never silently force-stops work.

### Fixed
- Require a completed Claude scheduled lifecycle as well as a successful result before reporting occurrence success; cancelled, discarded or refused terminals cannot be overwritten by late success receipts.
- Do not reconstruct a one-shot already absent at handoff, or block the next foreground turn when every cleanly suspended one-shot is skipped or expires.
- Validate the exact model acknowledgement during Claude recovery, retain cleanup handles for post-create failures, and scope admission release to its restoration owner. Finalize terminal-only update handoffs and describe the negotiated recovery policy in creation responses.
- Fence automatic updates while startup catalog inspection/reconciliation is unresolved, including malformed catalogs. Persist cancellation intent before native deletion so a failed receipt cannot authorize later recreation.
- Distinguish clean native quiescence from deletion evidence when cancelling or expiring persistent schedules. Resume clean update restoration on Router reconnect only after installation finalization; reject update admission on destroyed handlers.

### Limitations
- Dirty-crash reconstruction remains unsupported. Claude orderly recovery is gated to Linux x64 Claude Code 2.1.311; isolated real-native acceptance uses a loopback fake API and native Cron timing, not authenticated provider traffic. No macOS/Windows native Claude recovery claim is made. DSH retains its stricter drain policy. Retained-process `/abort` and model switching remain supported.

## [1.6.237] - 2026-11-13

### Changed
- On Linux x64 with Claude 2.1.311 and verified native capabilities/process identity, interrupt foreground work without restarting Claude or losing future native schedules. Join acknowledgement, input UUID results and lifecycle terminals, retire old interactive authority, and stop only background tasks with observed foreground tool lineage.
- Reconcile interrupted native CREATE/DELETE mutations under a cancellation-owned lease on the same host. Keep unconfirmed cleanup fenced and retryable with `/abort`; `/clear` provides explicit destructive recovery that loses session-only schedules. Never recreate jobs or claim atomic cancellation of already-fired scheduled work or all external effects.

### Fixed
- Cancel Claude requests still queued during startup, fence late startup dispatch, and keep uncertain shutdowns blocked until explicit retry confirms process exit. Startup and unsupported native hosts retain the explicit process-stop fallback.
- Retire interactive input waiters and detection timers on abort, context reset, and destruction so old callbacks cannot change a later turn's input state.
- Give managed tool activations owner-checked retirement so an older finalizer cannot deactivate a newer turn; keep the Claude endpoint registered across a verified retained abort while preserving deliberate disposal on reset/destroy/backend changes.
- Reconcile late accepted Claude schedule creation only under fresh owner authority on the existing idle host. Preserve the native handle and a retryable cleanup error when admission is unsafe, without recreating jobs or reviving an expired foreground scope.

## [1.6.236] - 2026-11-12

### Changed
- Refine scheduled-task and queue cards with task-first content, compact status and context, readable timestamps with explicit timezones, and consistent action and receipt layouts.
- Keep full schedule identifiers in secondary details while preserving existing ownership, confirmation, pagination, and retry controls.

## [1.6.235] - 2026-11-12

### Changed
- Execute Claude and DSH managed schedules in their original foreground native conversation, preserving earlier discussion, subsequent messages, and recurring-turn history without copying transcripts.
- Authorize Claude Cron actions in the active model turn, serialize card/slash management on that session, and use native DSH host CRUD with occurrence-aware output routing.
- Cancel future firings without terminating the shared conversation; retain already-started results and label native combined answers. Process-restart job restoration remains unsupported.
- Require recurring Claude timing to match the native session timezone and reject ambiguous one-shot clock-rollback times without changing session settings.

## [1.6.234] - 2026-11-12

### Added
- Add backend-neutral managed scheduling tools for natural-language creation, listing, cancellation, and bounded operation receipts, independently of delegation settings. Retain Claude and DSH native-provider admission and reject unsupported execution backends explicitly.
- Deliver model-requested management cards separately from foreground answers with negotiated compatibility, captured ownership, replay fencing, and cleanup of newly created jobs when their turn context retires.

### Fixed
- Surface terminal failures after pending scheduling receipts, preserve scoped tools across authorized Codex model recovery, and reclaim completed receipt capacity without dropping pending operations.

## [1.6.233] - 2026-11-12

### Added
- Add interactive native schedule management cards with on-demand status refresh and confirmed cancellation through the CLI, retaining the original task owner and thread.
- Negotiate schedule card controls separately, preserve text commands for older peers, and keep scheduling dormant until used.

### Fixed
- Treat timed-out card operations as unknown outcomes and retain cancellation retry when native process cleanup is unconfirmed.

## [1.6.232] - 2026-11-11

### Added
- Add capability-based `/schedule` commands for native one-shot and recurring Claude and DSH tasks, with an isolated native process per schedule, explicit timezone handling, native create/list/cancel receipts, and lifecycle-correlated completion.
- Persist task ownership, interrupted state, and bounded pending results; deliver acknowledged result cards to the original thread and retry after reconnect without adding a Router scheduler or model polling.
- Add DSH native scheduler composition and an ACP event adapter with private job storage, correlated native terminal outcomes, and explicit cleanup. Preserve backend identity through catalog recovery and result delivery.
- Report explicit scheduling eligibility for all eight backends and return version-specific reasons when native timing or existing-transport result delivery is unavailable. Keep list/cancel available after backend switches, and reject unavailable native capabilities, restricted sandbox configurations, and incompatible Routers explicitly.

### Fixed
- Keep scheduling initialization and delivery subscriptions dormant when no catalog exists. Recover persisted results after reconnect without creating schedule state for ordinary chat users; serialize first-use and recovery initialization and guard shutdown races.
- Preserve already completed pending results when native processes report shutdown; distinguish service shutdown from ownership invalidation so offline recurring results can be delivered after restart.

## [1.6.231] - 2026-11-10

### Added
- Let the existing inline Get file button request device file approval when approval is missing, without adding a second button. Keep automatic enrollment reminders separate from explicit user requests.
- Carry only the explicitly selected unverified reply across first-key approval, and prepare bounded process-local attachment intent after authenticated reconnection. Keep stale contexts, unavailable proof, revoked keys, and unknown delivery outcomes held without widening file access.

## [1.6.230] - 2026-11-10

### Changed
- Simplify the inline Files panel to a single heading, show page numbers only for multiple pages, and separate filenames from subdued size, status, and absolute UTC expiry details.

## [1.6.229] - 2026-11-07

### Changed
- Open inline Files panels expanded by default, with a clear heading and total attachment count above completion details and thread controls. Preserve ordering through continuation cards, streaming and selection refreshes, pagination, late offers, and saved-body recovery without changing retrieval authorization or expiry.

### Fixed
- Serialize automatic file approval, manual key enrollment, and unbinding across binding managers sharing one store, preventing stale approvals from restoring revoked access or overwriting a newer manually approved key.
- Rotate bounded failed-worker cleanup retries across candidates so persistent safety holds do not indefinitely block later eligible checkouts, while retaining all existing disposal guards.

## [1.6.228] - 2026-11-07

### Changed
- Retire standalone native background-task terminal notifications. The CLI stops forwarding Claude Code hooks and Codex completion callbacks, and the Router quietly drops legacy `task_notification` frames without cards, text fallback, reply associations, or task/recipient logging. Legacy notification options cannot restore this presentation.
- Preserve native background execution, completion consumption and deduplication, main response/tool flow, actionable approvals and input prompts, managed worker progress and closeout, and inline file retrieval. Keep the generic card sender and legacy wire types for their remaining callers and compatibility.

## [1.6.227] - 2026-11-07

### Changed
- Show new output files, manual retrieval, transfer state, and valid retries inside the original assistant execution card. Bind controls to its actual final continuation, preserve the full card body through serialized updates, and retain bounded private parent-body receipts for late offers and restart recovery. Paginate file rows without dropping selections.
- Display negotiated, basename-only unavailable controls when file retrieval is disabled, unapproved, or unsupported, without reading or snapshotting candidate files. Existing approved offline references retain queueing and cached-copy delivery; hints never authorize bytes or prove file existence.
- Suppress count-only preparation alerts, including legacy discovery frames. Keep bounded internal reason codes and hashed request/path correlations, and guide assistants to prepare visible deliverables in the approved workspace or an explicitly authorized export root. Preserve path guards, original device ownership, quotas, expiry, legacy published cards, and unknown-send protections.

## [1.6.226] - 2026-11-07

### Changed
- Require the exact Markdown link title `attachment` for newly selected output files. Ordinary source citations no longer produce Get file cards or unavailable notices, while deliberate source-file attachments remain supported.
- Discover public attachment intent only from trusted assistant text, including native final-only replies, rather than aggregate backend diagnostics. Teach the selection syntax on each capability-enabled coordinator request without changing saved configuration.
- Keep ordinary worker links as private snapshots for explicit coordinator selection after workspace reclamation. Existing published receipts, transfer permissions, quotas, and expiry remain compatible.

## [1.6.225] - 2026-11-07

### Fixed
- Automatically dispose of verified, terminated worker checkouts when artifact capture fails, persist completion receipts, and stop repeating unavailable-artifact closeout errors. Pending deliverables and external symlink targets retain their existing protections.

## [1.6.224] - 2026-11-06

### Added
- Automatically request file-key approval for eligible initialized devices and let the existing bound owner approve from a Feishu card. Skip approved devices, retain manual enrollment, and persist an explicit CLI automatic-enrollment opt-out.

### Changed
- Keep worker file snapshots internal until explicit coordinator selection, suppress worker-only export notices, and preserve hidden publication state across reconnects and restarts.
- Restyle output-file entries and standalone transfer cards with status-colored headers, primary actions, readable file sizes and absolute UTC expiry times, and clear delivery confirmations. Preserve callback payloads, transfer state, retry boundaries, and uncertain-send protection.

## [1.6.223] - 2026-11-06

### Added
- Make `remote-cli init` request device binding and file-key approval by default with one Feishu binding code. Keep `--with-files` as a compatibility alias and require explicit `--without-files` for legacy text-only initialization; conflicting flags are rejected before initialization.
- Reuse locally persisted device identities for retries and forced initialization; require an explicit secure-enrollment response without redirect or credentialless fallback.

### Fixed
- Persist an authentication requirement before first-device key enrollment, retain failed approvals for owner retry, and reject credentialless connections during enrollment and after restart. Sync approved keys before clearing the requirement and exclude sockets whose authentication outlives their connection.

## [1.6.222] - 2026-11-06

### Fixed
- Include Linux arm64 native helpers in the CLI package so output-file retrieval can create snapshots on that architecture.
- Build and test Linux arm64 helpers on a native CI runner, retain the minimum Node.js compatibility check, and require all six platform/architecture artifacts with matching source and binary hashes before publication.

## [1.6.221] - 2026-11-05

### Added
- Capture bounded immutable output-file snapshots from explicit assistant Markdown links, with native handle-relative reads and managed worker disposal fencing.
- Add authenticated CLI-to-Router HTTP streaming, durable original-device references and transfer receipts, separate file-entry and progress cards, and native Feishu file delivery.
- Preserve retryable failures and uncertain external send outcomes across restarts without replaying delivered files; enforce fixed expiry, storage quotas, and transfer concurrency limits.

### Fixed
- Keep inconclusive macOS process-group permission probes pending within the existing exit-confirmation deadline; require kernel absence before cleanup and report only recognized error codes.
- Give multi-operation delegation fixtures independent phase deadlines and drain timed-out work before teardown.

## [1.6.220] - 2026-11-05

### Changed
- Add bounded, metadata-only diagnostics for Feishu card delivery, including serialized UTF-8 sizes, delivery outcomes, and changes since the last successful update.
- Correlate task-result acknowledgements, recovery timers, and WebSocket closure events to distinguish card delivery failures from connection interruptions.
- Redact SDK delivery error logging so diagnostic events do not include card contents or request credentials.

## [1.6.219] - 2026-11-05

### Added
- Add Windows Job containment and macOS native process identity checks for managed worker and cleanup-process shutdown.
- Add handle-relative native history deletion and bounded artifact reads on Windows and macOS, preserving recorded ownership, generation, retry, and deliverable checks.
- Build and test bundled Node-API helpers on native x64 and arm64 runners; package validation requires matching platform binaries without install-time compilation.

### Fixed
- Enable compatible managed history capture on Windows and macOS and honor the private AGY user profile on Windows.
- Record confirmed managed-tree exit in the ownership journal while retaining interrupted launches whose native evidence was lost.

## [1.6.218] - 2026-11-05

### Fixed
- Preserve bounded card-to-thread routing associations across Router restarts within their original seven-day lifetime.
- Validate thread-switch destinations against the connected device's current catalog and retain ownership checks and durable invalidation.
- Keep asynchronous thread validation cancellable through timeout and disconnect, and avoid invalidating fresh cards after delayed device-switch notifications.
- Remove all active continuation-card routes on interruption, retry failed removals, and preserve queue confirmations when route persistence fails before dispatch.
- Distinguish cancellation before selection-save admission from pending or uncertain persistence, and report late durable outcomes without replaying a switch.

### Tests
- Cover persisted Router recreation, card expiry, ownership changes, invalidation, and ordinary thread routing with isolated fixtures.

## [1.6.217] - 2026-11-05

### Added
- Extend managed child-session retirement to OpenCode, AGY, DSH, and ZCode using recorded creation ownership and backend-specific history or protocol checks, without pinning installed package versions.
- Preserve native deliverables independently before ZCode history deletion and isolate new managed DSH history storage while retaining normal authentication and configuration sources.

### Fixed
- Persist maintenance-writer fences for Codex cleanup and retain them when process-group shutdown cannot be confirmed.
- Persist deletion preparations for backend-native session identifiers rather than requiring every backend to use UUIDs.
- Preserve ordinary AGY execution in legacy shared-cache lanes while holding cleanup, and reject case-only aliases of adopted native identities.

### Tests
- Cover native creation, reused worker contexts, durable cleanup recovery, retained outputs, and synthetic filesystem boundaries.

## [1.6.216] - 2026-11-04

### Fixed
- Prevent provably unrelated non-native Codex pointer IDs from blocking eligible managed-worker cleanup while preserving target identity, alias, filesystem, shutdown, and retry checks.
- Report bounded cleanup validation stages without exposing private paths or raw backend errors.

### Tests
- Isolate activity fixtures from real backend homes and cover unrelated pointers, ambiguous ownership, and cleanup recovery with synthetic data.

## [1.6.215] - 2026-11-04

### Fixed
- Determine managed Kimi and Claude session cleanup compatibility from deletion capabilities and validated history formats instead of exact installed backend versions.
- Preserve existing owned-session identities and immutable deletion receipts across compatible backend upgrades; retain ownership, shutdown, path, and retry safeguards.

### Tests
- Cover compatible version labels, incompatible capabilities and history layouts, and recovery with legacy deletion records using isolated synthetic fixtures.

## [1.6.214] - 2026-11-04

### Fixed
- Determine managed Codex session cleanup compatibility from native protocol behavior and validated metadata instead of rejecting every server version except 0.166.0.
- Preserve exact ownership and shutdown checks, and retain existing deletion preparations when retrying cleanup after an upgrade.

### Tests
- Cover compatible version labels, unavailable methods, invalid acknowledgements, legacy receipt recovery, and ambiguous deletion failures.
- Verify Codex 0.165.0 list/read/delete and exact missing-target responses using isolated synthetic histories without model calls or real user history access.

## [1.6.213] - 2026-11-04

### Fixed
- Preserve managed worker metadata durability with file handles that support flushing on Windows, without suppressing write or synchronization failures.

### Tests
- Keep host-native storage and ownership behavior in cleanup fixtures, and verify quarantined initialization before any worker is constructed.

## [1.6.212] - 2026-11-04

### Changed
- Extend parent-reset cleanup to newly owned Kimi, Pi, and Claude delegated sessions, retaining context reuse until `/clear` or `/new` and preserving task artifacts and recovery records.
- Use backend-specific native deletion or exact owned history paths, with durable ownership receipts and retry state instead of archiving or deleting shared session stores.
- Keep unsupported platforms, unconfirmed shutdown, adopted sessions, and ambiguous ownership outside automatic deletion.

### Tests
- Cover managed creation receipts, parent-reset generations, adopted-history conflicts, partial deletion recovery, and maintenance exit fencing with isolated synthetic fixtures.
- Reproduce parent-directory substitution and detached-pointer file conflicts; verify descriptor-anchored removal, procfs failure handling, and handle cleanup.

## [1.6.211] - 2026-11-04

### Changed
- Initially support newly recorded Codex 0.166.0 sessions on Linux with confirmed process-group exit and no native descendants. Preserve explicit holds for legacy identities, unsupported versions/platforms/backends, and uncertain ownership.
- Request permanent deletion of owned delegated-worker native sessions when the parent conversation is cleared with `/clear` or `/new`, while preserving context reuse before reset and retaining task artifacts and recovery records.
- Track deferred cleanup separately from conversation reset; require confirmed shutdown and supported native deletion, and retain explicit failure or unsupported state instead of archiving or claiming pointer removal deleted native history.

### Tests
- Cover parent reset races, native ownership retained across worker resets, incomplete exit evidence, bounded recovery receipts, and lost deletion acknowledgements with realistic native metadata fixtures.
- Verify Codex 0.166.0 deletion and missing-target retry against synthetic histories in an isolated native home without model calls or real user history access.

## [1.6.210] - 2026-11-04

### Changed
- Send fixed delegated-worker instructions once per confirmed native conversation while refreshing task objectives, workspace/checkpoint details, external-link warnings, and export requirements on every task.
- Restore full instructions for fresh or unconfirmed contexts, including missing-history fallback and failed initialization, without disabling worker conversation reuse.

### Tests
- Cover prompt initialization across executor recreation, manager restart, context reset, missing pointers, native fallback, and refreshed Git task metadata.

## [1.6.209] - 2026-11-04

### Changed
- Admit ordinary external symbolic links in new managed Git tasks without requiring per-link grants. Preserve original link text in checkpoints and the original external target in worker checkouts without copying target contents.
- Keep external target edits outside artifact review, integration, and rollback. Retain link identity, protected-target, and automatic write and cleanup checks, including recorded policies for existing artifacts.

### Tests
- Cover automatic external-link admission, target-preserving checkout mapping, link-only artifacts, and guarded closeout and lane reuse.

## [1.6.208] - 2026-11-04

### Fixed
- Read shared-symlink grants from the current local configuration before each new managed Git task without requiring a CLI or conversation restart.
- Keep running tasks and saved artifacts pinned to their recorded policy, and reject invalid or unreadable policy without falling back to stale grants or rewriting configuration.
- Preserve current on-disk grants during unrelated configuration saves, including additions, revocations, and invalid policy, instead of restoring stale runtime grants.
- Allow ten minutes of post-upload registry confirmation polling for npm publish-time scanning while retaining single uploads, integrity checks, and immediate failure on lookup errors.

### Tests
- Cover same-instance grant addition and removal, missing and malformed configuration, sanitized failures, and unchanged in-memory settings and configuration files.

## [1.6.207] - 2026-11-03

### Fixed
- Preserve native symbolic-link semantics using Git-compatible Windows separators in checkpoint indexes and checkout verification, retaining alias components, canonical containment, and link-identity checks.

### Tests
- Cover native link-text conversion, replacement during opaque index insertion, and internal-link collection, reclamation, and lane reuse.
- Bound each large-repository lifecycle test phase separately and drain unfinished work before removing its fixture.

## [1.6.206] - 2026-11-03

### Added
- Add exact local grants for shared external symbolic links, preserving original link text in artifacts and mapping owned worker links to their original targets without copying target contents.
- Snapshot link policy with worker artifacts and disclose that shared-target edits occur directly outside artifact collection and rollback.

### Fixed
- Preserve repository-local symbolic links when a tracked directory is replaced, without traversing stale indexed child paths or modifying the source index.

### Tests
- Cover symbolic-link replacements, ignored tracked replacements, unchanged source state, and rejected external targets.
- Verify explicit shared-link grants, direct content edits, logical artifact trees, restart and lane reuse, protected cleanup, bounded policy records, and typed configuration repair.
- Reject shared-link directory races without staging payload blobs or enumerating shared paths, and keep unrelated project grants independent.

## [1.6.205] - 2026-11-03

### Security
- Remove device identifiers from public health responses and retire the unauthenticated HTTP card callback; Feishu card actions continue through the native long connection.
- Bound binding requests and unregistered WebSocket admission while retaining legacy device registration and existing enrolled-device proofs.

### Tests
- Cover health redaction, rejected HTTP callback ingress, bounded admission, registration deadlines, resource release, and legacy reconnect compatibility.

## [1.6.204] - 2026-11-03

### Changed
- Show Claude Code model aliases alongside their native resolved model IDs, preserving provider prefixes and falling back to native names when resolution is unavailable. Keep direct/default labels, selection values, native metadata, and other backends unchanged.

### Tests
- Cover alias labels, provider preservation, fallback and bounds handling, and unchanged model selection and native metadata.

## [1.6.203] - 2026-11-02

### Changed
- Preserve native Codex app-server User-Agent construction during initialization instead of adding the remote-cli client identity. Keep product metadata and global Codex configuration unchanged.

### Tests
- Cover native-preserving initialization, inherited process settings, Codex version detection, and rejected-handshake cleanup/retry without model requests.

## [1.6.202] - 2026-11-02

### Changed
- Apply Kimi native Never Ask mode before new and restored automatically approved sessions receive a task; preserve explicit manual approval behavior and reject unconfirmed mode setup.
- Disable the OpenCode question tool for automatically approved managed processes without changing global backend configuration or other backends.

### Tests
- Cover native mode configuration, resumed sessions, initialization failures, and process-local question policies with synthetic ACP fixtures.

## [1.6.201] - 2026-11-01

### Fixed
- Handle Windows filesystem and Git path representations without relaxing canonical-path, symbolic-link, or ownership validation on Linux and macOS.
- Apply POSIX permission-bit checks only where those bits represent filesystem permissions, retaining structural validation of private Router storage.
- Use Windows named pipes for approval IPC tests and short private Unix socket paths, with cleanup and retry after failed listener startup. Native Windows Claude sandboxing remains unsupported.

### Tests
- Use native temporary paths, explicit symbolic-link types, and platform-appropriate executable and permission fixtures across the CLI and Router suites.
- Keep native Linux, macOS, and Windows build/test jobs as the release gate.

## [1.6.200] - 2026-11-01

### Changed
- Automatically publish both npm packages when a push to GitHub main increases the synchronized root package version. Compare against the push event's prior revision so multi-commit pushes are handled correctly.
- Retain manual release recovery, skip unchanged versions, and reject invalid versions, downgrades, or unreadable prior revisions before publishing.
- Bypass registry caches and poll for bounded post-publish visibility so a temporarily missing version does not immediately abort a successful upload; retain exact integrity matching and never automatically repeat the upload.

## [1.6.199] - 2026-11-01

### Added
- Add a manually triggered GitHub Actions workflow for npm trusted publishing of both public packages, with locked dependencies, build/test gates, synchronized release-version checks, and exact package-integrity checks before skipping an already published version.
- Reconcile uncertain publish outcomes against the registry without automatically repeating a publish request; reject conflicting versions and ambiguous registry failures.

### Changed
- Correct package repository attribution to the public GitHub repository and document one-time trusted-publisher setup and partial-release recovery.

## [1.6.198] - 2026-11-01

### Fixed
- Allow fresh worker allocation despite unreadable or incompatible individual historical lane records. Preserve excluded records and native history, report incomplete inventory, and retain ownership, live-writer, and destructive-cleanup safeguards.
- Reject attempts to delete the default thread before cancelling work, closing bridges, removing worker records, or deleting native session data.

### Tests
- Cover fresh allocation beside incompatible history, preservation and reuse boundaries, and default-thread deletion rejection through the command entry point without cleanup side effects.

## [1.6.197] - 2026-11-01

### Fixed
- Complete requests cancelled during admission exactly once, without waiting for attachment initialization or leaving a late attachment claim behind.
- Isolate unreadable thread-generation metadata in thread listings and result summaries. Healthy threads keep working, while affected threads remain unavailable for execution and global backend changes.
- Allow fresh delegation when historical dirty lanes lack newer shutdown fields. Keep native ownership and live-writer checks, preserve dirty metadata, files and sessions, and never reuse those lanes automatically. No offline migration is required.
- Include the underlying ownership failure in managed-delegation errors.

### Tests
- Cover admission cancellation, sibling and default-thread recovery failures, unchanged historical records across restarts, and fresh-worker admission without relaxing native ownership checks.

## [1.6.196] - 2026-11-01

### Fixed
- Separate ordinary execution admission from historical managed-worker storage recovery. Legacy or unavailable metadata no longer blocks existing chats, unrelated threads, supported native commands, or compaction after `/clear` and `/new`.
- Preserve live-worker conflict checks and strict ownership requirements for managed-worker storage, artifact integration, lane reuse, and cleanup. Preserve historical records and files without claiming uncertain workers have exited.

### Tests
- Cover conversation recovery with retained legacy metadata, sibling threads, delegation enabled and disabled, native commands, and active worker conflicts using isolated temporary homes.

## [1.6.195] - 2026-11-01

### Fixed
- Separate managed-worker conversation recovery from process shutdown and artifact cleanup. `/clear` and `/new` detach historical worker context and closeout obligations while preserving recovery files, archives, ownership evidence, and unfinished cleanup.
- Interrupt the coordinator independently of worker finalization, bound conversation-facing cancellation waits, and fence late output and completion against newer requests. Preserve direct-backend shutdown checks and restrictions on execution that conflicts with uncertain workers, including when delegation is disabled.
- Keep recovery commands available without requiring healthy historical worker inventory. Upgrade the local CLI; native provider-resume behavior and the Router protocol are unchanged.

- Restore one terminal cancellation response when the CLI shuts down an active request, while fencing late completions and retaining worker shutdown checks.
- Return unsupported native-command errors before checking worker ownership; retain execution checks for supported native commands and compaction.

### Tests
- Cover interrupted worker cleanup, durable reset and restart, historical context separation, late callbacks, resource conflicts, failed persistence, and direct-executor shutdown safeguards with isolated fixtures.
- Isolate backend and message-flow fixtures from real home directories and worker state; cover recovery, shutdown responses, and directory/session reset semantics in the full CLI suite.

## [1.6.194] - 2026-10-31

### Fixed
- Verify supported Git LFS pointers and local payloads during disposable worker finalization instead of rejecting every LFS-managed path. Preserve checkout recovery holds for missing or mismatched payloads, unsafe object storage and unsupported transformations; keep child-exit and artifact-disposition requirements unchanged.
- Keep LFS verification local and leave historical failed worker records untouched. Upgrade the local CLI; Router protocol and native backend configuration are unchanged.

### Tests
- Exercise real local Git LFS payloads, unchanged and changed output, empty files, pointer-only checkouts, conservative reclamation, custom storage, corrupted or missing objects, unsafe paths, file replacement, and successful manager closeout. Keep the new fixture suite in the bounded real-Git process pool.

## [1.6.193] - 2026-10-30

### Fixed
- Disconnect and drain failed nested Git transfer pipes before waiting for child closure. Preserve the original failure, SIGTERM/SIGKILL escalation, and the requirement that both children close before removing this transfer's quarantine; leave unrelated temporary directories intact.

### Tests
- Reproduce backpressure with real subprocesses, including a producer that exits before a receiver ignoring SIGTERM. Verify deadline rejection, forced receiver exit, both-close cleanup ordering, and isolation of another quarantine. Bound fixture cleanup waits with process and stream diagnostics.

## [1.6.192] - 2026-10-30

### Fixed
- Replace existence-only delegation exclusion with persistent native kernel gates for storage and shared repositories. Record hashed host, boot, PID namespace and owner process identity, and durably journal managed backend and Git child launches before spawn. Recover dead idle owners and same-host rebooted owners without unlink races or PID-age heuristics; retain live or uncertain child groups and legacy ownership metadata. Keep normal execution outside ownership scopes unchanged and preserve disposal checks independently of lock recovery.
- Restore delegation backend discovery and task admission in the published CommonJS runtime by avoiding a local name collision with module exports. Preserve required artifact-export validation and task closeout behavior.
- Handle SIGTERM and SIGINT through a shared asynchronous shutdown path registered before worker inventory initialization. Await client, executor, and delegation teardown before exiting; release storage ownership only after verified cleanup. Clean up partial startup failures, preserve uncertain-exit recovery state, and share teardown with automatic updates.
- Canonicalize worker-context reset test roots, isolate their home directories, and cover temporary-directory aliases without weakening runtime path checks. Surface reset initialization failures directly rather than leaving a test waiting for a callback that cannot run.

### Tests
- Exercise real process contention, SIGKILL and concurrent recovery, surviving child groups, interrupted metadata publication, legacy locks, PID reuse, reboot/namespace identity, durable launch failures and ordinary spawn compatibility. Native Linux execution does not establish native macOS/Windows acceptance.
- Compile the CLI with its shipping TypeScript configuration and run backend discovery, export validation, and a complete synthetic delegated task in a separate Node process. Cover worker reset and reuse through a filesystem alias while retaining rejection of noncanonical storage paths.

## [1.6.191] - 2026-10-29

### Changed
- Treat new Linux managed Git worktrees as disposable execution storage after confirmed managed process-group exit and durable artifact closeout. Reclaim delivered and retained output, including recoverable failed tasks and temporary dependencies, while preserving native conversations and Git artifact references.
- Coordinate storage ownership and shared repository operations, resume eligible cleanup, and rediscover pending artifacts independently of expiring task diagnostics. Preserve explicit recovery holds for uncertain exit, unsafe identity, uncaptured content and unresolved parent application.
- Add explicit offline delegation storage inventory and historical disposal with frozen identity checks, including receipt-backed integration scratch. Preserve lane/native recovery metadata when reclamation fails, and fence shutdown admission while allowing teardown retries. Bind completed offline discard to its original obligation and keep bounded inventory diagnostics separate from task closeout. Keep macOS/Windows on conservative checkout policy. Existing worktrees are never swept or silently opted into disposal on reuse after upgrade; Router protocol and native backend settings are unchanged.

### Tests
- Cover disposable success/failure closeout, pending delivery after restart, failed/retained recreation, ownership exclusion and scoped historical cleanup with isolated filesystem/Git fixtures. Require kernel-confirmed group absence across fork races and preserve group obligations during missing-session retries; retain imported disposable receipts on unsupported platforms.

## [1.6.190] - 2026-10-27

### Fixed
- Serialize shared Kimi and OpenCode permission decisions with the nested ACP v1 outcome for approvals, rejections, cancellations, and error paths. Preserve fail-closed validation, manual approval settings, interactive questions, and existing backend session bindings; native permission modes and the Router protocol are unchanged.

### Tests
- Exercise real Kimi/OpenCode executors and ACP NDJSON transport against a schema-validating synthetic agent, covering automatic approval, manual allow-once/allow-always, denial/cancellation, and interactive question selection/skip. Retain DSH interoperability checks and malformed-selection regression coverage.

## [1.6.189] - 2026-10-26

### Fixed
- Persist each Feishu user's selected thread per bound device with prompt FIFO durable writes, so Router restarts and A→B→A device switches restore selection without changing native sessions or the protocol-v1 CLI contract. Keep known replies independent, reject expired parent routes and stale card controls, and fence selection intents against late New Thread responses and ownership changes. Bind thread controls on actual delivered continuation cards and require a validated complete catalog before adopting a New Thread selection.
- Reset a deleted selection only after a fresh authoritative catalog or an exactly correlated legacy missing-thread response; notify the user and never replay the failed message. Quarantine malformed optional preferences without disabling valid bindings or silently overwriting raw data, and preserve the previous selection when persistence fails. A narrow `/thread list` recovery path uses the existing legacy status response to refresh selection controls without executing a prompt.

### Tests
- Cover real Router/store reconstruction with legacy registration, per-user/device isolation and A→B→A restoration, `/clear` and reconnects, unbind/rebind, FIFO preference commits, stale intents and catalogs, card provenance, exact deletion handling without replay, durable uncertainty, malformed preferences, actual continuation finalization and replies, and New Thread creation versus selection persistence failures.

## [1.6.188] - 2026-10-26

### Fixed
- Apply each device unbind in one durable snapshot, covering the user record, reverse ownership mapping, active-device fallback, and last-device deletion. A failed replacement now preserves both ownership representations instead of leaving a listed device without its mapping.

### Tests
- Cover active, inactive, and last-device unbinds, pre-replacement failure coherence in memory and after reload, and queued storage mutations that must not resurrect removed ownership.

## [1.6.187] - 2026-10-26

### Fixed
- Validate binding-file structure and supported versions before adopting data, migrating legacy records, or removing expired codes. Preserve malformed files without replacement and block reads and writes on the rejected instance instead of silently publishing empty bindings.
- Retain valid version-1 records and versionless single-device migrations, including empty legacy stores and opaque dictionary keys. Keep parser input out of reported errors and preserve protocol-v1 CLI compatibility.

### Tests
- Cover malformed roots, collections, nested records, timestamps and versions, byte-preserving failure, blocked post-failure access, valid legacy/current reloads, private parser diagnostics, and recovery through a fresh instance after repair.

## [1.6.186] - 2026-10-26

### Fixed
- Make the Pi inactivity watchdog the `ExecuteOptions.inactivityTimeout` window (10 minutes by default), re-armed by every Pi event so a long tool chain no longer fails exactly 10 minutes after the prompt. An extension-UI prompt suspends the watchdog until the user answers while a positive hard limit stays armed, and a dialog that Pi resolves on its own timer re-arms the watchdog. A positive `ExecuteOptions.timeout` is a one-shot hard limit and a non-finite one arms nothing, while `inactivityTimeout: 0` / `timeout: 0` each disable only their own deadline, matching the Agy and Codex executors.
- Claim remote-cli's own failure reason before Pi settles its aborted turn, so a deadline or an explicit `/abort` no longer surfaces Pi's raw `Request aborted`. A turn already failing is never failed twice, overlapping deadline and `/abort` paths send a single `abort`, `/abort` waits for the in-flight cleanup instead of releasing the turn early, and cleanup of a settled turn no longer aborts, recycles, or cancels the input dialog of a turn started afterwards.

### Tests
- Cover the deadline-versus-abort ordering, continuous tool activity that outlasts the watchdog window, the hard limit that events cannot extend, a single abort while the failure is in flight, a waiting input dialog that suspends the watchdog without cancelling the hard limit, a dialog that Pi resolves itself, a dialog still open when the turn settles, concurrent `/abort` cleanup, an `/abort` still clearing the queue when a successor starts, the cleared watchdog after a settled turn, the disabled, non-finite and default deadlines, and cleanup ownership after settlement.

## [1.6.185] - 2026-10-26

### Fixed
- Validate Router task-output recipients against current device ownership while retaining protocol-v1 registration, legacy response shapes, background notifications, and owner-validated result recovery.
- Serialize competing device binding operations and binding-code consumption to prevent one device from being assigned to different users concurrently.
- Publish binding changes only after serialized atomic persistence succeeds; reject failed drafts, block uncertain replacements, preserve damaged input, and drain accepted writes early during shutdown while propagating failures after resource cleanup.
- Cancel ACP permission requests when the approval callback fails or returns an invalid selection instead of selecting the first option.
- Keep Codex execution fenced after an ambiguous turn-start failure until transport termination is confirmed, without automatically replaying uncertain work; allow an explicit `/abort` retry to recover after an unconfirmed stop.

### Tests
- Add regressions for recipient ownership, bound legacy clients, binding and storage races, failed approvals, and ambiguous native-turn cleanup.

## [1.6.184] - 2026-10-25

### Fixed
- Recover from a persisted Router PID equal to the new startup process, including Docker PID 1 after container recreation, while retaining ordinary stop/status process checks and rejecting another live PID.
- Register shutdown handling before asynchronous startup and use bounded cleanup for initialization failures and termination. Preserve replacement PID records and prevent interrupted initialization from continuing into a new server start.

### Tests
- Cover self-PID recovery, duplicate-process refusal, initialization failures, early signals, bounded shutdown, and ownership-safe cleanup with isolated fixtures.

## [1.6.183] - 2026-10-25

### Added
- Add two Easter-egg Tips explaining the passive Codex weekly-quota and banked-reset-credit increase notices, including their sampling limits and the distinction from resetting context or granting, claiming, or consuming credits.
- Expand the bundled catalog, native-card-based SVG/PNG illustrations, preview gallery, contact sheet, and download archive to 27 tutorials while preserving existing content and progress.

### Tests
- Cover passive notification copy and artwork, complete packaging, and preserved reading progress and opt-outs when upgrading from the 25-tip catalog.

## [1.6.182] - 2026-10-25

### Added
- Add eight illustrated tool-operation Tips for directory selection, named project threads, tool details, delegation controls and targeted worker resets, Codex speed and native goals, and backend-specific command sandboxing. Preserve the existing 17 topic IDs and reading progress.
- Expand the bundled catalog and editable SVG/PNG gallery to 25 tutorials, with a complete dynamically sized contact sheet and downloadable bundle.

### Tests
- Cover the expanded catalog, operation-specific prerequisites and illustrations, complete gallery coverage, and byte-identical packaged assets.

## [1.6.181] - 2026-10-25

### Changed
- Remove the separate example button from illustrated Tips. Show copyable example instructions directly below usage, alongside the illustration and inline usage notes, with only Next, Mastered, and Settings controls.
- Refresh previously delivered example and detail controls into the current card after normal ownership and expiry checks.

### Tests
- Cover inline examples, the three passive controls, and safe handling of both legacy callbacks without changing progress or preferences.

## [1.6.180] - 2026-10-25

### Changed
- Remove the extra detail button from illustrated Tips and show concise usage notes directly in the card body. Keep examples, next-tip navigation, progress marking, and subscription settings available.
- Refresh previously delivered detail controls into the simplified card after normal ownership and expiry validation.

### Tests
- Verify inline notes, the four remaining controls, example rendering, and safe handling of legacy detail callbacks.

## [1.6.179] - 2026-10-25

### Changed
- Enable daily illustrated Tips by default for new users and legacy default-off records, without requiring manual subscription. Preserve explicit opt-outs, mute deadlines, chosen frequencies, reading progress, and delivery timing protections.
- Update Tips settings and documentation to explain the default cadence and pause or stop controls.

### Tests
- Cover automatic delivery without enrollment, legacy preference migration, and preservation of explicit stops, pauses, progress, and restart behavior.

## [1.6.178] - 2026-10-25

### Added
- Bundle 17 illustrated Chinese scenario tips with deterministic manual browsing and passive Feishu cards. Each tip includes a distinct packaged PNG redrawn from the real settings or task-card UI, an editable SVG, and a copyable example that is never executed by a card action. All examples use synthetic content.
- Add Router-owned explicit daily or twice-weekly subscriptions, timezone settings, permanent opt-out, and timed mute controls. Deduplicate per user across devices; skip recent activity, observed tasks, offline users, and exhausted catalogs.
- Persist private preferences and pre-dispatch delivery intent. Suppress ambiguous sends after failures or restarts, validate card ownership and expiry, and stop scheduling before Router shutdown.

### Tests
- Cover content and packaging, subscription and delivery state transitions, failure recovery, action validation, transport isolation, and Router integration with mocked Feishu APIs.

## [1.6.177] - 2026-10-24

### Changed
- Make `/clear` and `/new` reset every direct backend session binding and managed worker continuation owned by the current thread, including inactive backends and parallel worker lanes. Preserve files, artifacts, archived transcripts, settings, and other threads.
- Persist reset intent before clearing native pointers. After intent is saved, failed or interrupted resets remain retryable and prevent old context from resuming, including after CLI restarts; running, queued, and uncertain worker activity refuses an unsafe reset.
- Reject incomplete worker inventories and unconfirmed native exits. Bound shutdown waits while preserving reset intent and process ownership for safe retries.
- Join retained reset cleanup during service shutdown, preserve conversation data and reset intent, and propagate shutdown failures before automatic restart.
- Keep single-worker card clearing and explicit `/delegation reset [backend]` available with their existing scopes. This CLI change uses the existing Router protocol.

### Tests
- Add regressions for both aliases, all-backend and multiple-worker isolation, reset failure/retry/restart handling, admission guards, and preservation of artifacts and settings. Verify that Pi workers start with a fresh native identity after pointer-only clearing while their archived transcripts remain available.

## [1.6.176] - 2026-10-24

### Added
- Add a separate Speed section to model settings when the selected Codex model exposes native service tiers. Preserve native tier names and descriptions, with explicit Standard and Follow native config choices.
- Persist speed independently per thread and backend, including future delegated workers, and apply sticky speed policy before activating native goals.
- Negotiate model speed settings independently so older peers and backends without native speed controls retain their existing model behavior.

### Safety
- Validate speed against the selected model, reject incompatible model changes, and restore native configured speed explicitly instead of retaining a previous sticky override. Untouched threads send no new speed parameters or settings requests.
- Keep speed reset available after tier removal. Require an upgrade or explicit conversation reset when a downgraded Codex protocol cannot safely clear a saved tier.

## [1.6.175] - 2026-10-24

### Fixed
- Refresh Kimi Code's native managed model catalog automatically when listing models, so newly available models can appear without opening the native terminal or signing in again.
- Bound refresh requests and local server cleanup, coalesce concurrent refreshes, and report discovery failures instead of silently presenting stale metadata as refreshed.
- Reload an idle Kimi ACP process before applying discovered aliases while preserving its conversation binding, including choices discovered by temporary settings previews.

### Tests
- Cover native refresh ordering, new model discovery, failure and timeout handling, concurrent requests, and preservation of ordinary backend execution.

## [1.6.174] - 2026-10-24

### Changed
- Restore directly visible thread-switch buttons and the new-thread button on completed cards, removing the thread folding panel while preserving reply attribution and routing behavior.
- Increase the recursive card element budget from 150 to 180 tagged nodes, retaining completion reserves and the existing size and table limits.

### Tests
- Cover visible thread controls through finalization and refresh, switching callbacks, and recursive pagination boundaries at the new limit.

## [1.6.173] - 2026-10-24

### Fixed
- Forward recognized Codex native, MCP, and dynamic-tool image results directly to response cards without requiring Markdown. Prefer inline bytes and allow explicit native saved paths only through the local directory policy; omit image bytes from tool diagnostics.
- Drain admitted image uploads before Router response finalization, including ordinary replies. Bound image work and fence late results after timeout, cancellation, disconnect, or stream replacement.
- Deduplicate images by decoded content within a reply, retain changed content at the same path, and harden local reads with canonical-path checks, regular-file verification, bounded reads, and format validation. Keep image failures separate from task success.

### Tests
- Cover structured image variants, inline/file/Markdown deduplication, read and upload limits, finalization ordering, late results, filesystem boundaries, and unchanged text and goal behavior.

## [1.6.172] - 2026-10-23

### Added
- Support Codex native `/goal`, `/goal <objective>`, `/goal pause`, `/goal resume`, and `/goal clear`, with optional explicit token budgets on activation or resume. Goal state and continuation remain owned by Codex's thread-goal APIs, without prompt-based continuation loops.
- Keep goal output, approvals, activity, and thread admission attached across native continuation turns. Status and stop controls remain available during execution; unsupported backends fail without forwarding goal text to a model.

### Changed
- Initially require managed delegation disabled and an empty queue before activating a goal. Preserve native goal state on process loss and require explicit recovery; avoid accidentally resuming goals through status queries. Threads that never use native goals retain their existing execution path.

### Tests
- Cover command parsing, explicit budgets, native lifecycle transitions, multi-turn output ownership, stop and recovery behavior, unsupported versions, queue/settings exclusion, and unchanged ordinary execution.

## [1.6.171] - 2026-10-23

### Fixed
- Use the native Feishu Card 2.0 collapsible panel for completed-card thread controls. Expanding or collapsing the list requires no application callback or message PATCH, avoiding the previous PATCH-before-callback-response path that could immediately revert the expansion.
- Keep thread selection and New controls inside the panel, with reply-source information outside it. Hidden controls remain included in recursive card budgets; existing backend execution, thread routing, and protocol behavior are preserved.

### Tests
- Cover native panel payloads, generated non-default thread selections, reply-source preservation, recursive budgets, and existing card fallback and Worker controls.

## [1.6.170] - 2026-10-22

### Reverted
- Revert the 1.6.169 thread-card presentation change, restoring the always-visible thread controls and 150-node recursive card budget from 1.6.168.

## [1.6.168] - 2026-10-18

### Added
- Open bare `/cd` as a directory-only browser when both peers negotiate `directoryCards` and `settingsCards`. Navigate child/parent/root directories without executing a backend; apply only with Use this directory and preserve text `/cd <path>` for all peers.
- Bind bounded local listings to owner, thread/configuration, allowlist, expiry, canonical roots, directory and ancestor identities. Omit symbolic-link directories, stop at the nearest allowed root, explicitly report partial listings, and reuse budgeted card rendering and exact-request receipts.

### Changed
- Serialize card and text directory changes through shared settings admission, reject active/queued/delegated work, and preserve existing all-backend context reset, same-directory no-op, and delegation workspace-generation cleanup. External filesystem races and bind mounts remain outside the application-level isolation guarantee.

### Tests
- Cover directory-only browsing, roots, busy navigation, changed identities/ancestors, symlinks, stale/forged/expired selections, duplicate Apply, text compatibility, card budgets, and optional capability negotiation.

## [1.6.167] - 2026-10-17

### Fixed
- Expand terminal Worker card summaries from 1000 bytes to 4 KiB for Router 1.6.167 or newer, retain UTF-8-safe beginning/end excerpts, and accept the full summary through Router validation and rendering. Older or unknown Routers retain the legacy budget; strict version precedence excludes 1.6.167 prereleases, and current registration metadata is rechecked after reconnect. Full delegated results and continuations retain their existing 32 KiB and 64 KiB limits.
- Render worker result excerpts containing standalone omission markers as escaped literal text with a separate explanation, preventing head/tail splices from reinterpreting orphaned Markdown fences, links, tables, or card markup. Intact result Markdown and streaming activity formatting remain unchanged.

### Tests
- Cover larger ASCII/Unicode summaries, retained conclusions, legacy omission markers, Markdown and card-tag safety, Router boundary validation, and atomic Worker pagination under node, size, and table budgets.

## [1.6.166] - 2026-10-14

### Fixed
- Normalize Claude native tool-result content blocks to text before forwarding; ignore embedded media and unknown payloads instead of passing them to string-only consumers.
- Exclude native tool-result payloads from raw stdout logging before normalization.
- Ignore non-string input in local-image detection and contain optional image-forwarding failures without terminating the CLI or failing an otherwise successful task. Preserve web-result exclusions and directory/size checks.

### Tests
- Cover mixed Claude content blocks, malformed image-detector input, asynchronous tool-result scan failures, final-output failures, and subsequent task execution.

## [1.6.165] - 2026-10-14

### Fixed
- Reserve a selected Pi session file before asynchronous startup across threads in one daemon. Failed or unknown cleanup keeps the file quarantined until recovery; this is not an OS or cross-process writer lock.
- Require successful pointer persistence before acknowledging Pi connection or detach. Failed writes retain the previous association; cancelled startup cannot commit a new connection.
- Serialize Pi session confirmations with settings admission and reject context changes during queued work, active delegated tasks, or automatic updates. Claude Code and Codex remain read-only catalogs with unchanged executor and history behavior.
- Discover default Pi sessions under `PI_CODING_AGENT_DIR`, fail closed for unresolved agent roots, and shell-quote Pi-only local reopen guidance.

### Tests
- Add concurrent-confirmation, persistence-failure, restart, cancellation, settings-conflict, custom-directory, and non-Pi read-only regressions.

## [1.6.164] - 2026-10-14

### Fixed
- Give newly created Pi foreground sessions a default name based on their independent native session ID, not the reusable remote thread ID. `/new` sessions are distinguishable in `/resume`, and reopening a persisted file no longer appends `--name` or overwrites names assigned locally. Adopted sessions and synthetic runtime naming remain unchanged. Existing duplicate names are not rewritten automatically.

## [1.6.163] - 2026-10-14

### Changed
- Pi foreground `/new` and `/clear` now remove only the current association and preserve native session history for `/resume`. Fresh conversations use independent random IDs rather than the stable remote thread ID, so retained files cannot resurrect cleared context, including after restart before the next prompt.
- Pi foreground thread-data deletion also preserves native history. Delegated-worker and temporary metadata runtimes retain their disposable cleanup and thread-ID behavior.

### Tests
- Cover foreground A to `/new` to independent B, ordinary messages remaining in B during an unconfirmed resume draft, and confirmed native switching back to A. Cover reset/restart identity separation and unchanged synthetic-runtime cleanup.

## [1.6.162] - 2026-10-13

### Changed
- Remove `/session release`, the executor release operation and the persisted released-state gate. Existing adopted pointers with an old released flag remain usable; `/session detach` still confirms association removal without deleting native history.
- Reload and verify the exact adopted Pi session before every remote prompt, including native slash prompts, so sequential local writes are visible without another remote resume or release step. Idle local Pi windows may remain open, but must resume the same file before their next turn. Simultaneous writing is unsupported and can create separate native branches; no automatic local refresh or writer exclusion is claimed.
- Reserve remote turn preparation against overlapping execution/context changes and cancel preparation before prompt dispatch on abort/reset/shutdown. Keep legacy private sessions and worker execution unchanged.

### Fixed
- Synchronize the lockfile package versions with all package manifests.

## [1.6.161] - 2026-10-13

### Added
- Reserve `/resume`, `/r` and `/session` as program-owned native session controls before executor construction, working-directory changes, queue admission or backend slash passthrough, and remove the misleading natural-language resume shortcut. Local session sharing stays disabled by default; enabling it never makes an unverified adapter available.
- Add read-only native session discovery for Pi, Codex and Claude Code: `/resume` lists the current workspace's sessions (bounded reads, no backend process, no transcript text, no symlink following), hiding synthetic, delegated-worker, sidechain and ambiguous duplicate entries and reporting incomplete coverage. Message counts stay unavailable where they cannot be read safely.
- Add paging and search to the read-only list: each list is a snapshot with an unguessable 12-character token, eight rows per page and a five-minute lifetime, bound to the requesting user, thread and workspace; `/resume page` and `/resume search` never reread native stores.
- Connect a thread to an existing Pi session and continue its history. `/resume select` or `/resume id` shows a confirmation naming the session and any binding it replaces, and `/resume confirm` connects it. The loaded identity is verified through Pi RPC state without sending a prompt, so a silently substituted session is refused and the previous conversation is restored.
- Add `/session` binding status, `/session release` (stop the owned Pi process and block remote work so a local Pi can take over) and `/session detach` (forget the association after confirmation). Adopted native history is user-owned: `/clear`, detach and `/thread delete` never delete it. A session held by another remote-cli thread, or changed locally after selection, is refused.
- Add `remote-cli session show --thread <name> --backend <key>`: a read-only, daemon-free helper printing exact native reopen guidance.

## [1.6.160] - 2026-10-14

### Changed
- Remove the backend card's Confirm section. Backend choices submit immediately using the selected scope, defaulting to Current thread, while Choose backend remains above Apply to. Scope buttons only change the next backend click's target; keep that scope within the same card after acknowledgement. Show only the acknowledged backend as selected, disable further changes while pending, and preserve exact-request retries and stale-revision validation. Follow global applies immediately to the original thread and restores the local scope to Current thread after acknowledgement. Existing CLI settings actions and text commands remain compatible.

## [1.6.159] - 2026-10-12

### Fixed
- Allow delegated `git worktree add` and `git checkout` commands up to 120 seconds so larger working trees can finish preparing. Other Git commands and nested object transfers retain their 15-second deadlines. Timeout messages identify the worktree subcommand and report elapsed time and the deadline without including paths or checkout references. Preserve child-exit waiting, kill escalation, output limits, task reservations and cancellation ordering.

## [1.6.158] - 2026-10-09

### Fixed
- Keep the completion note, optional execution metadata and thread controls with the final body item or complete worker group when they fit together within continuation-card node, size and table budgets. Avoid a preventable footer-only continuation, including replies without execution metadata; retain the body when refreshing thread controls. Oversized indivisible groups still respect capacity limits. Streaming, queue confirmations and bare settings cards retain their existing behavior.

## [1.6.157] - 2026-10-09

### Changed
- Restore colored status badges in the `/delegation` card's backend-availability section: blue for the coordinator, green for installed workers, orange for blocked workers, red for unavailable backends and neutral for unknown worker availability. Preserve literal detail escaping, card capacity accounting and acknowledged On/Off controls.

## [1.6.156] - 2026-10-09

### Added
- Add a thread-scoped `/delegation` settings card with blue checked On/Off controls and a separate backend-availability section. Clicks submit immediately, update selection only after durable CLI acknowledgement, and preserve pending/unknown states and exact-request retries. Running work and queued commands block mutation, not inspection or refresh; reset remains a separate text command.
- Negotiate `delegationCards` in addition to `settingsCards` on protocol v1. Older peers retain the existing delegation status text and parameterized commands. Reuse immutable snapshots, ownership checks, admission barriers and native cleanup for card/text toggles; distinguish the enabled preference from sandbox restrictions, installation, authentication and quota.

## [1.6.155] - 2026-10-09

### Changed
- Show all model and effort choices when the complete settings card fits its recursive node and UTF-8 JSON budgets. Paginate only oversized catalogs, packing each page by actual capacity instead of a fixed eight-choice limit. Count headers, sections, backend groups, navigation, notices and pending/retry controls, preserve every opaque choice and retain existing callback validation and single-card delivery.
- Highlight the drafted backend application scope in blue. Separate the current thread's main backend from other backends' worker preferences in model/effort cards, keeping the main role tied to the coordinator while viewing other targets. Preserve same-backend preference sharing, explicit backend confirmation and immediate acknowledged model/effort changes; no native request or protocol capability is added.

## [1.6.154] - 2026-10-09

### Changed
- Separate backend, model and effort cards into numbered functional sections with subtitles and dividers. Mark the drafted backend, applied backend and selected scope explicitly; keep Confirm separate. Model/effort cards separate the target backend, native choices and secondary actions, checking configured or known effective selections without guessing defaults. Include all new section elements in recursive node and byte accounting; retain existing validation, acknowledgements and old-peer behavior.
- Accept both tab-delimited and formatted multi-space AGY model catalogs, preserving opaque native IDs and exact current-model matching. Reject empty, unusable and oversized responses explicitly instead of silently producing an empty or truncated menu. Query native metadata only; never prompt a model to invent catalog entries.
- Bound filesystem verification to eight concurrent checks and drain all started work before propagating failure. Share complete ancestor-validation promises within each checkpoint pass, and give checkout byte readers independent buffers up to 1 MiB each. Preserve every file hash, symlink/mode check, HEAD/index recheck, both working-file passes and both reclamation audits; do not cache state across captures or relax production deadlines.
- Replace real startup/stop waits in mocked Claude executor tests with controlled clocks. Advance the nested transfer timeout only after real producer/receiver startup and a nonempty partial pack, retaining process-exit and quarantine-cleanup assertions. Generate document ZIP fixture CRCs with a lookup table while preserving identical archive bytes, full expansion-bomb payloads and the full publish test suite. Use at most four isolated Git test processes only on hosts with at least eight available CPUs; lower-core limits and ordinary test deadlines are unchanged.

## [1.6.153] - 2026-10-09

### Changed
- Keep real Git suites in isolated processes while allowing up to two Git forks on hosts with at least four available CPUs and one to four lightweight threads. Reuse only pristine test fixture templates, copying repository metadata and files into independent owned directories for every test. The publish lifecycle still runs the entire suite without changing production Git checks or ordinary deadlines.
- Fill Codex shell-call labels for absent and native unknown command actions with bounded fixed operation descriptions. Simple allowlisted programs receive labels such as Run npm command; compound or unrecognized commands stay generic. Preserve native read/search/list descriptions and every operation in compound action sets. Never copy shell arguments, complete paths, execution output, or turn-level reasoning into fallback headings, and do not claim model-authored purpose summaries.
- Forward optional public native titles and allow later action metadata to enrich a pending tool row before its first result. Suppress duplicate starts after a result so repeated completion updates retain the original invocation. Reuse existing tool metadata, compact heading limits, asynchronous status updates, and card-element accounting without a wire-version change or extra model call.

## [1.6.152] - 2026-10-08

### Added
- Negotiate standalone backend, model, and effort settings cards on protocol version 1. Backend selection defaults to the original current thread; selecting a backend or device-wide scope only edits a draft until Confirm. Model and effort choices submit immediately, including preferences for an inactive target backend without switching the coordinator. Missing backends remain disabled; unavailable native catalogs and model-specific effort controls are explicit rather than generated from prompts.
- Bind immutable choices to the original owner, device, thread, working context and configuration revision. Serialize native changes and persistence with affected command admission, invalidate stale menus, and acknowledge only confirmed changes. Bound snapshot and retry receipts, paginate choices with recursive card-node and byte accounting, and preserve parameterized text-command semantics and older-peer fallbacks. No backend installation, credential mutation, live deployment or inference is performed to build menus.

### Changed
- Use native structured model and effort metadata, including grouped ACP choices, model-specific Pi thinking levels, bounded AGY model rows, and capability-gated Claude control initialization. Keep configured selections distinct from native reports and defaults. Isolated metadata identities inherit policy resolved under the real thread ID, never share coordinator/Worker pointers, and clean up only their own confirmed-exited data. Claude model updates also maintain its legacy preference field.
- Bound ACP control requests without timing out normal inference, preserve opaque native IDs, refresh Claude capabilities per process, and reject incompatible model/effort changes rather than silently changing a second preference. Release known temporary ACP sessions before transport shutdown and defer own-pointer cleanup after a timed-out query until settlement and confirmed exit.

## [1.6.151] - 2026-10-08

### Changed
- Reduce delegated Git checkpoint subprocesses by reading paths, conflict stages, and hidden-entry flags together from each private index. Resolve the source index path once per pass and audit identical content-addressed trees once per capture; retain both full working-file passes, source HEAD/index rechecks, copied-index timestamps, nested-repository validation, and independent checkout byte audits. Reject existing zero-byte indexes instead of treating corrupt metadata as missing; legitimate missing and serialized zero-entry indexes remain supported. No state is cached across captures and Git deadlines are unchanged.
- Bound real Git integration suites to one isolated process alongside at most two lightweight test threads. Keep ordinary test and hook deadlines unchanged; give historical delivery the same explicit 30-second budget as other Git suites. Release controlled lifecycle gates in finally blocks, cover slow collection and early assertion failure, and guard subprocess counts against regressions.

## [1.6.150] - 2026-10-08

### Added
- Notify about Codex Banked Reset balance increases using the existing independent startup/hourly status read and native `rateLimitResetCredits.availableCount`. First observations and account switches are silent; compare each valid count with the previous valid count for that account, not a historical maximum. Decreases update the baseline without notifying, and missing or invalid fields remain unknown rather than zero.
- Reuse standalone, notification-only quota cards and delivery acknowledgements, with previous/current balances and the increase. Keep banked-credit events separate from weekly quota delivery suppression, cancel pending notices on observed consumption/account changes, and retry only the latest pending event. Retain up to 1,000 banked delivery receipts in Router memory until notice expiry, including in-flight reservations, so lost-ACK retries across CLI reconnects revalidate ownership and acknowledge the existing card instead of sending duplicates; action bindings remain connection-scoped. A new additive `bankedResetReminder` capability prevents old Routers from mislabeling banked-credit notices. No extra native read, model request, credit consumption, expiry warning, or persisted balance is introduced.

## [1.6.149] - 2026-10-07

### Changed
- Forward AGY's native per-call `toolSummary` and fallback `toolAction` as tool descriptions while preserving explicit descriptions and titles. Terminal results keep the original invocation identity and do not synthesize new calls or copy execution-wide activity into labels.
- Describe Codex's structured `commandActions` as file reads, searches, and directory listings. Use file basenames only, omit raw commands and search arguments, and leave absent, unknown, or partly unknown action sets unlabeled. Reserve omitted-label counts within the existing 60-character heading budget. Reuse existing description fields and compact headings without additional model calls, protocol changes, or card elements.
- Preserve Codex's native web search, open-page, and find-in-page actions and result entries instead of reporting empty output. Foreground tools show up to five bounded titles, source links, and snippets in the existing output node, with explicit omitted-entry counts and distinct missing, unsupported, and empty-result notices. An additive optional result preview retains a plaintext fallback for older Routers; source links are revalidated and result text is rendered literally. Delayed result updates keep the original invocation slot and recursive pagination limits.
- Accept AGY's native lowercase `query` as well as legacy `Query`, and preserve non-string tool outputs as JSON alongside any supplied failure explanation instead of discarding either. Add web-result passthrough regressions for Claude, shared ACP backends (OpenCode, Kimi, ZCode, DSH), and Pi without assuming unavailable native samples were verified.
- Treat structured web previews and recognized web-tool results as display data, not local-image instructions; repeated results retain their origin until an explicit new call reuses the ID. Ordinary local-tool image forwarding remains available. Prefix every native fallback field so untrusted snippets cannot close older Routers' fixed code fences.

## [1.6.148] - 2026-10-07

### Changed
- Use a consistent dot in every foreground tool heading: green after success, blue while awaiting a result, and red after failure. Preserve per-call labels, explicit expanded status text, fixed-slot asynchronous updates, and recursive card-node counts without adding elements.

## [1.6.147] - 2026-10-07

### Changed
- Prefer meaningful backend-provided per-call descriptions and titles in foreground tool headings, falling back to file basenames and omitting redundant tool-name labels. Preserve ACP call/update titles and explicit AGY/Pi parameter labels that tool mapping previously discarded; never synthesize a call to refresh a terminal-result title.
- Carry optional tool labels over the existing version-1 stream without new capabilities or model calls. Keep execution-wide activity separate, retain fixed-slot asynchronous result updates, and verify unchanged recursive card-node budgets through pagination and shrink.

## [1.6.146] - 2026-10-07

### Changed
- Use one compact foreground tool heading for Bash and other tools: a gray success dot, pending hourglass, or gray failure cross, followed by the tool name and an optional bounded public description or file basename. Keep raw commands out of headings and move full tool IDs and explicit status labels into the existing expanded details.
- Preserve input, result, diff previews, stable call identities, and existing cross-card cleanup. Verify recursive tagged-node counts at the card boundary through delayed results, activity tails, and completion controls; no multi-call aggregation, execution, or wire-protocol change.

## [1.6.145] - 2026-10-07

### Changed
- Render each foreground tool call and its matching result as one collapsed row, updating its status in place while retaining bounded input, output, and per-file diff previews. Keep later text and worker slots stable; preserve unmatched results without guessing a pairing.
- Keep independent calls separate, including adapter ID reuse after a completed invocation. Remove previous tool copies before cross-card moves, including still-active and surplus pages, preserving worker context controls and retryable updates. Backend execution, protocol version, and approval flows are unchanged.

## [1.6.144] - 2026-10-07

### Added
- Show bounded public activity at the tail of the latest active coordinator card and below each managed worker's identity. Separate explicit Codex commentary and public reasoning summaries, public assistant updates, plan steps, and safe tool descriptions from answer text; never promote raw thinking or estimate completion percentages.
- Negotiate optional activity progress without a protocol-version change. Coalesce snapshots, preserve worker-result publication barriers, prioritize input and terminal states, discard late events, and leave older peers on their existing presentation.

## [1.6.143] - 2026-10-06

### Fixed
- Increase the Codex account-usage RPC timeout from five to ten seconds for `/status`, without adding retries or changing failure handling.

## [1.6.142] - 2026-10-05

### Added
- Allow unrestricted coordinators to delegate to their own backend through independent managed worker sessions. Preserve synthetic lane identities, isolated Git checkouts, shared-directory FIFO scheduling, explicit artifact integration, context-reset ownership, and existing task/concurrency budgets.

### Changed
- Report the coordinator backend's worker eligibility in discovery and status using the same admission policy, and align injected tool instructions. Do not advertise sandbox-restricted workers as eligible in the delegation menu. Keep restricted coordinators and read_only requests ineligible; native backend subagents and the Router wire protocol remain unchanged.

## [1.6.141] - 2026-10-05

### Fixed
- Include initialized local submodules and embedded repositories in private delegated snapshots, with staged, unstaged, and nonignored files captured through their own temporary indexes. Stream local Git objects without remote fetching or a repository-size cap; workers receive ordinary files rather than nested Git metadata or histories.
- Apply nested working-file changes through explicit artifact integration while preserving all source HEADs, indexes, and gitlinks. Include nested state in delivery revisions, reject changed repository identities and boundary replacements, preserve uncertain worker-created Git metadata for manual recovery, and keep uninitialized submodules empty without blocking unrelated work.
- Allow ordinary file/directory replacements and identify unsupported filesystem entries by repository-relative path and type. Cover nested snapshots, conflicts, state preservation, streamed transfer, artifact delivery, and guarded checkout reclamation/reuse with real temporary Git repositories.
- Preserve warm index stat caches and the original index timestamp so racy-clean detection still catches same-size edits; reuse completed local object transfers within each stable capture. Reject ancestor worktrees, external nested Git metadata, nested-local command filters, and partial-clone hydration. Keep unsupported no-change metadata pending until explicit retention, and wait for deterministic Git lifecycle signals in cancellation tests.
- Receive nested packs in a per-transfer quarantine and publish complete packs with indexes last. Clean failed and timed-out transfers after both processes exit without sweeping other operations. Discover embedded repositories exposed by gitlink replacements and support initialized submodules owned by linked-worktree metadata stores.

## [1.6.140] - 2026-10-05

### Fixed
- Reject assume-unchanged and skip-worktree index entries before capturing delegated Git checkpoints. Do not silently omit hidden edits, reinterpret absent sparse files as deletions, or modify the source index; preserve unresolved worker files for manual recovery.
- Keep managed Git baseline capture, checkout preparation, and repository-lock waits outside the native worker startup deadline. Await owned mutations before releasing execution capacity, and prevent late worker startup after cancellation.
- Bound accepted Git delegation and cancellation response waits below the tool adapter's timeout. Return the existing task ID and explicit pending status for later polling without aborting owned operations, pretending cleanup finished, or encouraging duplicate submission.
- Separate confirmed process shutdown from artifact collection. Slow collection no longer quarantines the source workspace or leaks global worker slots; collection and lane-persistence failures retain the affected lane while releasing unrelated capacity after Git operations settle. Preserve native-exit quarantine, individual Git command deadlines, non-Git FIFO scheduling, and old-peer compatibility.

## [1.6.139] - 2026-10-05

### Fixed
- Remove the fixed 128 MiB repository-size and 10,000-file limits from delegated Git input snapshots, filtered trees, artifact collection, and checkout reclamation verification. Large repositories keep their complete staged, unstaged, and nonignored untracked input without a replacement size configuration.
- Preserve path and entry validation, artifact ownership and reference checks, streamed byte hashing before reclamation, parent index and branch isolation, and existing Git command deadlines and output-buffer limits. Add regression coverage for large committed and untracked files and complete artifact integration, reclamation, and reuse beyond the former limits.

## [1.6.138] - 2026-10-05

### Fixed
- Validate settled worker artifact receipts independently of source-workspace contention, avoiding spurious closeout failures and extra coordinator turns. Keep ownership, reference, recovery, cancellation, and receipt-integrity checks; history reconciliation still requires the source lease.
- Keep a superseded shared-directory lane non-reusable after a context-clear retry, without deleting another worker's conversation. Persist pooling mode for independent Git lanes and preserve ambiguous legacy duplicate contexts instead of scheduling automatic deletion.
- Return reused Git lanes to ready after failures before checkout preparation starts. Continue preserving uncertain prepared lanes, and distinguish executor setup failures from checkout failures in recovery diagnostics.

## [1.6.137] - 2026-10-05

### Added
- Add an owner-bound Clear context control outside delegated Worker card details after successful or failed execution. Reset only the exact idle lane's native continuation, retaining workspaces, artifacts, archived transcripts, authentication, and settings without replaying the task or resetting the coordinator.
- Negotiate optional workerContextReset support and require CLI acknowledgement before confirming success. Persist reset intents and context epochs, serialize reset with lane acquisition, reject stale or unsafe targets, and permit explicit retries after interrupted resets. Keep controls consistent across streaming, continuation cards, and thread-footer refreshes with a bounded ephemeral Router cache; legacy peers remain compatible.

## [1.6.136] - 2026-10-05

### Added
- Enforce artifact closeout before successful coordinator completion. Drain accepted tasks and tool calls, reconcile historical delivery under existing ownership guards, then inspect durable receipts rather than cached results. Pending changes, missing or invalid receipts, failed collection, and unretained recovery state prevent success; verified no-change, applied, and deliberately retained outcomes need no further decision.
- Resume the same coordinator session for at most two artifact-closeout rounds per request, combining unread worker results when available. Preserve attachments, result acknowledgement, approval/input, model recovery, and cancellation boundaries; new workers do not reset the budget. An unresolved final check returns bounded task IDs and artifact references as a failure, pausing queued execution while preserving recoverable output. No new wire messages, implicit merging, automatic cross-request replay, or non-Git lifecycle changes.

## [1.6.135] - 2026-10-05

### Added
- Automatically reclaim verified delegated Git checkout directories after successful no-change tasks or durable artifact application. Preserve native conversation pointers, stable lane paths, immutable artifacts, and private input/output/history references; recreate absent, unregistered owned paths from fresh delivery input when the lane is reused.
- Persist present/reclaiming/reclaimed checkout state and exact output receipts. Resolve interrupted intents only from verified intact checkouts or confirmed absent/unregistered paths; never infer ownership from a missing legacy directory, overwrite occupied reclaimed paths, prune registrations, or sweep historical workspaces.
- Recognize successful pending worker outcomes as historically delivered when their recorded artifact snapshot commit is an ancestor of delivery HEAD, including after a later revert. Persist the observed HEAD and repair interrupted pending-marker clears; reconcile guarded inspection, ready-lane admission, and idle turn closure without content-subset heuristics, automatic merges, staging, commits, or changes to patch-only apply. Keep replacement-object bypass, owner/ref checks, fail-soft errors, and independent safe-reclamation verification.

### Changed
- Independently bound and hash actual tracked bytes, modes, and symlink targets before checkout deletion, accounting for ignored files, extra directories, unknown entries, and Git index flags. Preserve pending, retained, failed/cancelled, locked, or unresolved recovery workspaces. Transformed bytes that cannot be proven equivalent fail closed.
- Serialize lane lifecycle and Git worktree metadata operations within the CLI process. Await optional reclamation outside the worker-stop deadline before marking a lane ready; cleanup failure does not change a successful task or artifact application. Native backend execution, non-Git FIFO scheduling, and Router protocol remain unchanged.
- Keep full byte verification outside the shared repository guard so independent lanes can start during a slow audit. Isolate a reused Git lane whose checkout preparation fails without discarding its existing native context; preserve lazy recovery of valid interrupted-removal receipts.

## [1.6.134] - 2026-10-04

This stage summary consolidates confirmed source changes from 1.6.90 through 1.6.133, including Git-confirmed changes whose per-version notes were missing. It replaces the available entries in that range, not Git history, and is not a complete npm publication ledger. Version 1.6.134 reorganizes release documents, synchronizes package versions, and permits up to six summary bullets in build-time and bundled-artifact validation; backend execution and Router behavior are unchanged.

### Added
- Integrate DeepSeek Harness (DSH) through its native persistent ACP server, with model and reasoning-effort controls, cancellation, permission prompts, context reporting when available, and isolated coordinator/worker sessions. Keep native capability boundaries: images require advertised support, and unsupported interactive slash commands, plan mode, and elicitation do not fall back to another backend.
- Preserve DSH session pointers across backend switches and restarts. Recover explicitly non-resumable sessions with an honest fresh-session notice; retain pointers on authentication, provider, network, rate-limit, timeout, or directory-mismatch failures. Summarize-then-reset compaction uses a private, durable handoff rather than claiming native transcript compaction, and refuses to summarize unavailable original context.
- Show DSH official recharge and bonus wallet balances in `/status` when native account authentication makes them available. Retain native precision and currency, distinguish balances from token usage or plan quota, and use a short-lived account-query process without creating a model turn or changing the ACP conversation.
- Receive file attachments up to 20 MiB through explicit device enrollment and a same-Router HTTPS download path. Transfer file bytes from Feishu to a private Router spool and CLI staging area; WebSocket messages contain only bounded references, hashes, sizes, and authorization metadata. Enforce authenticated device ownership, actual byte limits, hashes, deadlines, storage quotas, and explicit failure feedback without weakening legacy text/image support.
- Extract bounded previews from text/code, CSV, JSON, YAML, textual PDF, DOCX main-body text, and XLSX cells, retaining page/sheet/cell provenance. Keep parsing off the control event loop, bound expanded archives and output, and never execute macros or formulas. OCR, protected documents, legacy Office formats, and general archive extraction remain unsupported; saved, parsed, partial, and unsupported outcomes stay distinct.
- Stage files for a subsequent instruction or a reply to their status card, including instructions with images, rather than starting a model task on file upload alone. Pin queued attachments, bind references to the admitted device/thread/directory, expose `/files` and `/files clear`, and preserve active references during cleanup. Backend tools retain their normal permissions when reading original or preview paths outside the project.
- Persist isolated delegated-worker lanes separately from direct backend sessions, retaining only each lane's own earlier delegated context. Reuse requires confirmed process exit and valid session state; directory changes invalidate the old workspace generation, and failed lane cleanup remains retryable rather than silently freeing uncertain ownership.
- Accept multiple independent delegated tasks in one coordinator request, with individual cancellation, queued status, bounded queue waits, cumulative admission limits, and automatic collection of all results. Retain source-workspace ownership while the queue drains; queued work has no execution timestamp or progress card before it starts.
- Run Git workers in reusable per-lane worktrees with bounded snapshots of staged, unstaged, and nonignored untracked input. Refresh every detached task checkout to an explicit baseline while preserving native lane identity. Non-Git directories use code-enforced FIFO serial scheduling and are never initialized as Git repositories implicitly; worktrees are not process sandboxes.
- Preserve immutable worker artifacts under private Git references and expose revision-guarded inspection, integration, or retention. Preflight conflicts in a separate recovery worktree; applying changes never stages, commits, or pushes the delivery workspace. Pending artifacts or unknown dirty files block lane reuse. File application is not atomic: preserve before/target snapshots and a durable pending receipt for manual recovery after an incomplete apply, and validate captured tree limits after Git filters and both rename endpoints against the selected-directory scope.
- Attach bounded execution-scoped model and reasoning-effort metadata to AI responses, terminal recovery, and each delegated worker's progress/results. Distinguish backend reports, configured selections, defaults, and unavailable values without extra model requests. Keep launch preferences stable, retain final worker snapshots before cleanup, and never substitute coordinator settings or attribute a model to an unstarted queued task.
- Show compact gray model/effort notes below Completed on main replies and outside collapsed worker details. Preserve metadata through long-output splitting, thread-button refresh, and optional protocol-v1 fields, while legacy peers and local control commands retain their existing display.
- Add standalone CLI upgrade notices with cumulative bundled notes, offline delivery, negotiated capabilities, and a silent baseline on first adoption. Advance notification progress only after acknowledged delivery, retain skipped-upgrade ranges, and keep maintenance cards separate from thread selection and task routing.
- Add hourly, status-only Codex weekly-quota inspection and notification-only reminders using existing file-backed ChatGPT credentials. Do not send model prompts, create user threads, refresh credentials, or probe other backends. Missing/expired credentials, unsupported native APIs, and failed samples remain unavailable evidence; the experimental native token-handoff API is not a compatibility guarantee.

### Changed
- Enable managed delegation by default for new and existing threads with no saved preference; explicit off remains off through upgrades, context resets, backend switches, and restarts. Exposing delegation tools does not automatically launch workers.
- Restrict managed delegation to a different backend without changing native backend subagent tools. Unrestricted coordinators launch unrestricted workers; sandboxed coordinators have no eligible cross-backend targets until policy translation is supported. Discovery and launch enforce the same policy.
- Raise the shared starting/running worker limit from three to five. Git-backed requests can occupy five isolated execution slots; additional accepted tasks remain queued, non-Git requests still run one worker at a time, and the cumulative 12-task limit spans coordinator continuations without refunds for failures or cancellation.
- Use real worker tool activity for liveness timeouts, with separate idle and tool-idle deadlines, rather than treating a quiet stdout stream as proof that a worker stalled. UI text and card heartbeats do not extend execution liveness.
- Enrich the local CLI's Linux/macOS startup PATH with verified runtime and conventional installation directories, preserving inherited precedence. Use the same command resolution for startup checks, backend menus, delegation, and auxiliary queries, honor explicit executable overrides, and preserve ZCode's native empty-command discovery without falling back from a nonempty invalid override. Valid existing services do not need reinstallation; startup does not source shell profiles, install tools, or rewrite their service files.
- Render nested/live worker activity and results as rich Markdown, with independent per-worker text, elapsed/tool activity, consistent icons, and compact mobile layouts. Keep detailed activity collapsed, separate result labels from worker Markdown, preserve stable update slots and card-wide table limits, and make the delegation status menu easier to scan.
- Label standalone task notifications as Background task, retain their originating thread and task identity, collapse result/output-path details by default, and keep short failures visible. This presentation is separate from foreground replies and managed-worker cards.
- Show thread/workspace headers on initial streaming and continuation cards before final completion, preserving reply provenance rather than waiting for the terminal card update.
- Bundle concise Chinese user summaries alongside English technical details at build time. Validate matching nonempty current-version entries, one short heading and one to six single-line user bullets, stable feature tags/titles, and bounded package payloads; never fetch, translate, or summarize release notes with a model at runtime. Version 1.6.134 raises the per-release bullet limit from three to six while retaining the 2 KiB summary budget.
- Aggregate the entire pending device-upgrade range by feature, removing exact duplicate items only. Keep available summaries and technical details collapsed and paged, report bounded-overview omissions, and preserve legacy-peer fallback, first-adoption silence, and protocol version 1. This release represents the consolidated 1.6.90-1.6.133 range with the 1.6.134 stage summary rather than reconstructing a per-device subset of those changes.
- Use the title "Codex Reset" with a target emoji and "Weekly quota reset: 100%". Explain why to send Codex a normal task without verification or activation steps, remove the sampling-disclaimer footer and redundant Dismiss button, and retain passive validated legacy callbacks. Eligibility requires two roughly hourly zero-usage observations with approximately seven days remaining and a deadline that advances with the sampling interval; it is a snapshot heuristic, not confirmation of a provider reset or a guarantee that one request starts a usage window.

### Fixed
- Validate incomplete or incompatible tool parameters before specialized card formatting, using bounded text or no-parameters fallbacks without interrupting later tool events or task completion.
- Retry confirmed Feishu Markdown-parser failures as literal text, preserve that mode on later updates and thread-button refreshes, and retain table-limit fallback without treating unrelated failures as parse errors.
- Require successful recovery-notice delivery before acknowledging reuse of a surviving card, avoid duplicate notices within a recovery round, and retain originating thread information through recovery and continuation cards.
- Reset every backend's remote-cli session binding when a thread changes to a different normalized working directory, preserve backend-native history and thread preferences, and keep a same-directory selection a no-op.
- Distinguish a deleted or inaccessible selected working directory from a missing backend executable, refuse fallback execution in another directory, and cover remaining executor and passthrough startup paths with actionable errors.
- Refresh Codex's model catalog and idle app-server after a native CLI version change while preserving the conversation binding, and improve model-recovery card delivery without replaying accepted worker launches.
- Retain bounded worker results through coordinator continuations and terminal failures without replaying the original request, attachments, or completed workers. Keep execution-scoped result acknowledgement separate from worker completion, suppress premature coordinator output while results are pending, and prevent stale worker progress from overwriting unrelated cards.
- Deduplicate ACP tool updates and keep reasoning/thought chunks out of answer text, final output, and delegated summaries for Kimi, OpenCode, ZCode, and DSH, while preserving separate native reasoning handling. Generate unique, paired Pi fallback tool IDs so concurrent tool calls cannot collide or report an unrelated result.
- Filter bounded standalone Claude Code model-recognition stderr diagnostics for SDK queries and session-title generation, including delegated-worker streaming/results and slash-command error details. Preserve actual API/authentication errors, nonzero exits, assistant text, unknown sources, malformed records, and other backends; raw local stderr and telemetry behavior are unchanged.
- Refuse ambiguous plain-text input when multiple workers are waiting, retain request-specific approval routing, and require confirmed cleanup before releasing occupied slots or workspace ownership.
- Keep queued diagnostic records out of live terminal pruning, reconcile unfinished records as interrupted after restart without replaying tasks, and make retained worker-lane cleanup retryable.
- Persist acknowledged Codex reminder suppression across CLI upgrades, restarts, reconnects, and credential refreshes using a private account/bucket fingerprint ledger. Only valid non-candidate observations rearm reminders; unavailable probes do not. Wait for accepted acknowledgement writes on shutdown, preserve corrupt/unavailable storage without affecting normal messaging, and do not claim exactly-once delivery across crashes.

### Security
- Disable DSH's official extra session-log attachment and OTel telemetry paths independently with a private temporary configuration overlay and the native telemetry-disable flag. Leave existing profiles, credentials, and other backends untouched and remove the overlay after process exit. Normal model requests still send task context to the selected provider and native local history remains; this is not an offline mode or a guarantee about third-party plugins.

### Maintenance
- Require staged-change and outgoing-commit privacy checks before publication, and sanitize documentation references without changing functional behavior.
- Remove redundant presentation/fixture assertions while retaining behavioral regression coverage, clean temporary test fixtures reliably, and make ZCode discovery assertions portable across aliased filesystem paths.

## [1.6.60] - 2026-09-25

### Added
- Interactive Codex approval cards with Allow, Deny, and conditional persistent directory grants.
- Additive capability negotiation and request-scoped approval responses, with text fallback for older routers or card delivery failures.

### Fixed
- Bind approval buttons to their original user, device, thread, and request; invalidate completed requests and reject duplicate or stale clicks.
- Restore pending approvals with fresh cards after reconnecting, and show decisions only after CLI acknowledgement.

## [1.6.59] - 2026-09-25

### Added
- Opt-in Codex native sandbox policies with per-thread directory grants, network controls, and development-friendly temporary/download/cache access.
- `/sandbox` configuration commands and explicit, persistent writable-directory approval through `remember` for native Codex permission requests.

### Security
- Apply sandbox policy on thread creation, session restoration, working-directory changes, and every turn. Restricted modes relay privilege-expansion requests instead of auto-approving them.
- Retain grants across conversation resets and backend switches; revoke them when a thread is deleted. Existing defaults and other backend execution policies are unchanged.

## 1.6.55 - 2026-09-25

### Fixed
- Separated recovery acknowledgement timeouts from retry backoff so ongoing output cannot trigger early retries or count the same failure twice.
- Reset the failure budget after successful recovery and retained output isolation when a recovery round is paused; a later connection can retry bounded task metadata.
- Required a usable card before acknowledging recovery, recreated missing or finalizing cards, and retried terminal delivery failures without creating duplicate recovery cards.
- Isolated retained Markdown, the reconnection notice, and resumed plain text when reusing a card, while restoring its thread reply route.

## [1.6.53] - 2026-09-24

### Added
- Added task recovery after Router restarts or WebSocket disconnections. Compatible clients report task metadata and resume later output on new cards with a gap notice, without buffering or replaying disconnected output.
- Added bounded, in-memory completion receipts for tasks that finish offline; automatic CLI updates wait for pending results to be acknowledged or expire.

### Fixed
- Counted Markdown and nested tables during card splitting, with a conservative three-table budget and readable text fallbacks for indivisible content.
- Retried a card rejected by Feishu's table limit once as text and retained that mode for subsequent updates to the same card.
- Reduced verbose per-chunk split logging during long replies.

## [1.6.51] - 2026-09-24

### Added
- Streamed Claude Code text incrementally instead of waiting for completed content blocks, without duplicating already streamed text.

## 1.6.31–1.6.50 — Source History Summary

This summary was reconstructed from repository commits. It records merged code changes rather than a complete per-version npm publication history; the dates above are source commit dates.

- Removed the legacy Claude spawn and Codex exec transports, with configuration migration to the maintained backends.
- Added the official ZCode app-server and Pi RPC backends, then improved Pi session controls, extension interactions, and command discovery.
- Made `/new` an alias for `/clear` within the current thread.
- Improved thread button wrapping, numeric ordering, workspace labels, continuation headers, and the distinction between a reply's source thread and the selected destination.
- Moved queued tasks to fresh execution cards, preserved confirmed queue order, and reported paused queues with recovery commands.
- Allowed all backends to return local image files through paths or Markdown links, with a 2 MiB forwarding limit.
- Avoided repeatedly updating unchanged cards in long replies; allowed thread listing and creation while another task is running.
- Added Codex background task completion cards and colored, line-aware diff previews.

## [1.6.30] - 2026-09-17

### Fixed
- Continued with the first confirmed queued message when the active task ends with a backend error, including temporary model-capacity failures.

## [1.6.29] - 2026-09-16

### Added
- Added a Kimi Code backend using the official persistent `kimi acp` server, with resumable sessions, model and thinking controls, image input, slash commands, cancellation, and permission handling.

## [1.6.28] - 2026-09-16

### Added
- Added an OpenCode backend using a persistent `opencode acp` process, with resumable per-thread sessions, native model and effort controls, image input, slash commands, compaction, cancellation, tool updates, and permission handling.

## [1.6.27] - 2026-09-16

### Removed
- Removed legacy Gemini backend remnants.

## [1.6.26] - 2026-09-14

### Added
- Added automatic CLI version catch-up for installed Linux systemd services and macOS LaunchAgents after reconnecting to a newer Router.
- Added idle draining so automatic updates never interrupt active thread work; automatic updates apply whenever the client runs with `--non-interactive`.

### Changed
- Protocol incompatibility responses now trigger exact Router-version resolution and managed automatic update attempts instead of requiring unconditional manual recovery.

## [1.6.25] - 2026-09-14

### Fixed
- Forwarded images embedded in Feishu rich-text posts together with their accompanying text to Claude Persistent and Codex App Server backends.
- Preserved available images when another image in the same rich-text message cannot be downloaded.

## [1.6.24] - 2026-09-14

### Fixed
- Fixed Linux systemd user units that quoted `WorkingDirectory` and output paths with shell-style syntax, causing systemd to reject otherwise valid absolute paths.
- Correctly quoted complete `Environment` assignments and escaped paths containing spaces or systemd specifier characters.

## [1.6.23] - 2026-09-14

### Fixed
- Fixed a race where a message sent while `/abort` was still closing a backend process could remain in the Processing state indefinitely.
- Serialized per-thread abort cleanup with subsequent messages and prevented an older command from clearing a newer command's busy state.

## [1.6.22] - 2026-09-14

### Added
- Added `remote-cli service start` and `remote-cli service stop` to control an installed user service without removing automatic startup.
- Added new-file previews for `Write` tool calls in Feishu progress cards.

### Fixed
- Made `remote-cli stop` stop an active systemd user service or macOS LaunchAgent instead of only updating local configuration.
- Fixed macOS service status reporting for loaded services that have exited.
- Improved edit previews for multiple separate changes and Markdown content containing code fences.
- Made the Docker Router run with configurable host UID/GID values to prevent bind-mount permission errors.

## [1.6.21] - 2026-09-14

### Improved
- Improved code-change rendering in Feishu cards with inline diff previews for edit operations.
- Diff output uses line-aware truncation and a larger display budget instead of the generic short command-output limit.
- Preserved the existing progress card layout while keeping code changes inside collapsible sections.

## [1.6.20] - 2026-09-13

### Added
- Added `remote-cli service install`, `service uninstall`, and `service status` for macOS LaunchAgents and Linux systemd user services.
- Service installation captures the current Node.js path, CLI entry point, HOME, PATH, and log paths so automatic startup uses the same user context.
- Automated service startup uses non-interactive version checks and restarts on failure.

## [1.6.19] - 2026-09-13

### Added
- Added Codex app-server generated image forwarding from the CLI to Router.
- Added Feishu Card 2.0 image rendering for generated images.
- Added regression coverage for Codex image events, Feishu uploads, and Router forwarding.

## [1.6.18] - 2026-09-13

### Fixed
- Updated the Docker health check to follow the configured `ROUTER_PORT` instead of always probing port `3000`.

## [1.6.17] - 2026-09-13

### Fixed
- Made the Docker Compose Router port configurable through `ROUTER_PORT`.
- Kept the host port and container port synchronized so changing the setup port no longer leaves Compose bound to port `3000`.

## [1.6.16] - 2026-09-13

### Changed
- Renamed the Router container data home from `/data` to `/router-data` to make the container path distinct from host data directories.
- Changed the host-side bind mount from `./data` to `./router-data` for a clearer deployment layout.
- Existing deployments should move their `data` directory to `router-data` before restarting.

## [1.6.15] - 2026-09-13

### Fixed
- Fixed Feishu image downloads by using the SDK resource `writeFile` API before forwarding images to supported backends.
- Added a Router regression test for the Feishu image resource download path.

## [1.6.14] - 2026-09-13

### Added
- Docker and Docker Compose deployment for the shared Router server.
- Interactive container setup that persists Feishu credentials and device bindings in `./data`.
- Docker health checks and documented container log management.

### Changed
- Recommended running the Router in Docker while keeping local clients on their host machines so they can access local project files and AI CLI binaries.

## [1.6.12] - 2026-09-12

### Added
- Queue confirmation cards now update after a queue request is processed.
- Repeated clicks on the same queue confirmation are detected and do not resend the command.

## [1.6.11] - 2026-09-10

### Fixed
- Replaced the unsupported Card 2.0 `action` container in queue confirmation cards with supported button layouts.
- Queue confirmation cards no longer remain stuck in the Processing state because of invalid card payloads.

## [1.6.10] - 2026-09-09

### Added
- Added `/status`, `/context`, and `/skills` commands across supported backends.
- Added queue diagnostics to status and context output.

## [1.6.9] - 2026-09-09

### Added
- Added per-thread backend overrides using `/backend <index> @`.
- Added `/backend default @` to return a thread to the global backend.
- Threads using different backends can execute concurrently.

## [1.6.8] - 2026-09-08

### Fixed
- Enabled the experimental Codex app-server APIs required for native model, reasoning effort, compaction, and interruption controls.

## [1.6.7] - 2026-09-08

### Added
- Added Codex reasoning effort controls and prioritized Codex in the backend list.
- Added AGY reasoning effort support.

### Fixed
- Coalesced streaming card updates and improved final thread-switch card refresh behavior.

## [1.6.1] - 2026-09-07

### Added
- Added the persistent Codex app-server backend with session resume and streaming support.
- Added backend-aware model selection and per-thread reasoning effort storage.

### Fixed
- Removed the global Claude Code security hook that caused repeated PreToolUse errors.

## [1.1.39] - 2026-03-20

### Added
- **Multi-session Threads**: True parallel multi-thread support with per-thread executors
- Feishu Card 2.0 integration for thread switching and creation
- **Gemini CLI Support**: Alternative AI backend via ACP (Agent Client Protocol)
- Gemini automatic quota fallback to Flash models
- **Remote Machine Management**: SSH and Docker control via chat commands
- **Redacted Thinking Handling**: Support for safety-filtered reasoning in Claude 3.7 Sonnet
- **Security Hooks**: Directory-based security via Claude Code native hooks

### Fixed
- Fixed Gemini session persistence after `/abort` commands
- Improved test isolation on macOS by mocking `os.homedir()`
- Fixed memory leaks in thread management
- Resolved race conditions in busy lock and session cleanup

## [1.1.0] - 2026-03-10

### Added
- Initial support for multiple devices per user account
- Switch between active devices via `/device` command
- Device ID collision protection in Router

## [1.0.3] - 2026-02-18

### Fixed
- Fixed failing tests by updating mocks
- Prevented process crash when working directory doesn't exist
- Validated working directory exists before spawning Claude process
- Fixed `/clear` command from stopping Claude process

## [1.0.2] - 2026-02-17

### Added
- Persistent Claude process with stream-json I/O for better performance
- Git worktree integration for session isolation
- Worktree slash commands (`/worktree list`, `/worktree cleanup`, `/main`)
- Auto-detection of nested Claude sessions

### Fixed
- Improved error handling for WebSocket connections
- Fixed session resumption logic

## [1.0.1] - 2026-02-16

### Added
- Feishu message formatting with rich text cards
- Progress indicators for long-running operations
- Directory whitelisting security feature
- Command filtering for dangerous operations

### Fixed
- WebSocket reconnection logic
- Configuration persistence issues

## [1.0.0] - 2026-02-15

### Added
- Initial release of Remote CLI
- Local client package (`@yu_robotics/remote-cli`)
- Router server package (`@yu_robotics/remote-cli-router`)
- WebSocket-based communication between client and router
- Device binding mechanism with Feishu
- Basic CLI commands: `init`, `start`, `stop`, `status`, `config`
- Security features: DirectoryGuard, command filtering
- Message handling with slash command support
- Claude Code integration via Agent SDK
- Comprehensive test suite (80%+ coverage)

[Unreleased]: https://github.com/Yu-Robotics/remote-cli/compare/7822b5a857c134fb5790e84be69526a81891bec9...main
[1.6.53]: https://github.com/Yu-Robotics/remote-cli/commit/7822b5a857c134fb5790e84be69526a81891bec9
[1.6.51]: https://github.com/Yu-Robotics/remote-cli/commit/2db07de81b88c866d29def2ad6b9b44b8a44fe51
[1.6.30]: https://github.com/Yu-Robotics/remote-cli/commit/29a5d4a9b787f77e15a68d3f21b6da492c934f01
[1.6.29]: https://github.com/Yu-Robotics/remote-cli/commit/f7173bc6240cfd5fd68cccfc17390bac23681591
[1.6.28]: https://github.com/Yu-Robotics/remote-cli/commit/786943a43d7970ebe01847576664c4bfa46e9398
[1.6.27]: https://github.com/Yu-Robotics/remote-cli/commit/5141df2879d785842cd47d241e16d4d26406433a
[1.6.21]: https://github.com/Yu-Robotics/remote-cli/compare/v1.6.20...v1.6.21
[1.6.14]: https://github.com/Yu-Robotics/remote-cli/compare/v1.6.12...v1.6.14
[1.6.12]: https://github.com/Yu-Robotics/remote-cli/compare/v1.6.11...v1.6.12
[1.6.11]: https://github.com/Yu-Robotics/remote-cli/compare/v1.6.10...v1.6.11
[1.6.10]: https://github.com/Yu-Robotics/remote-cli/compare/v1.6.9...v1.6.10
[1.6.9]: https://github.com/Yu-Robotics/remote-cli/compare/v1.6.8...v1.6.9
[1.6.8]: https://github.com/Yu-Robotics/remote-cli/compare/v1.6.7...v1.6.8
[1.6.7]: https://github.com/Yu-Robotics/remote-cli/compare/v1.6.1...v1.6.7
[1.6.1]: https://github.com/Yu-Robotics/remote-cli/compare/v1.1.39...v1.6.1
[1.1.39]: https://github.com/Yu-Robotics/remote-cli/compare/v1.0.3...v1.1.39
[1.0.3]: https://github.com/Yu-Robotics/remote-cli/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/Yu-Robotics/remote-cli/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/Yu-Robotics/remote-cli/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Yu-Robotics/remote-cli/releases/tag/v1.0.0
