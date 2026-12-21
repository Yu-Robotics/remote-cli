# @yu_robotics/remote-cli-router

Router server for [remote-cli](https://www.npmjs.com/package/@yu_robotics/remote-cli) — manages message forwarding between Feishu (Lark) and local CLI clients via WebSocket.

From Router 1.6.205, public `/health` responses expose health and connection counts without device identifiers. The unauthenticated HTTP `/api/feishu/card-callback` endpoint is retired; card actions use the existing Feishu long connection. Binding requests and unregistered WebSocket connections have bounded admission. Existing CLI registration, enrolled-device proofs, and protocol version 1 remain supported. This does not introduce message encryption or require device rebinding.

Rate-limited binding requests return HTTP 429 with `Retry-After`. Admission uses the direct socket peer and ignores `X-Forwarded-For`; devices behind a shared proxy or NAT share a peer budget. Unregistered connections have a fixed 30-second registration deadline that heartbeats cannot extend, a 16 KiB message limit, and limits of 64 pending connections per peer and 512 globally. Registered WebSocket messages have a 16 MiB limit, including cumulative fragmented messages. Existing monitoring should use the health status and connection count instead of the removed device list.

From CLI 1.6.347, AGY threads and workers link the available login files
in `~/.gemini/antigravity-cli/` before startup and when listing models in
an existing profile. This includes `antigravity-oauth-token`,
`antigravity-oauth-token-unified` and the `antigravity-oauth-token-unified-session`
marker. AGY uses the marker to select unified login even when the credential
is in the system keyring. If a thread has a local credential or a live link
to another profile, the CLI leaves its login intact and adds no new login
links. Check the selected account before reconciling divergent profiles.
The default storage preference is unchanged.

From CLI 1.6.210, managed workers receive fixed delegation instructions once per confirmed native conversation. Follow-up tasks keep their own objective, current workspace and checkpoint, external-link warnings, and required outputs. Fresh or unconfirmed contexts receive the full instructions again. Worker conversation reuse is preserved; this does not archive or delete sessions.

From CLI 1.6.204, Claude Code model aliases show the alias name followed by the native resolved model ID, preserving provider prefixes. If the resolved ID is unavailable, the native display name is used. Direct model and Default labels, selection values, and other backends remain unchanged.

Backend executable discovery is local-client behavior. CLI 1.6.119 supplements Linux/macOS startup PATH and honors configured backend commands across detection and execution, preserving ZCode's native unset/empty-command lookup. Upgrade and restart the client to obtain this fix; upgrading only the Router does not repair an older client's environment. Valid client services need no reinstallation. The Router runtime, wire protocol, and existing compatibility requirements are unchanged. See [Backend Executable Discovery](../../README.md#backend-executable-discovery).

From CLI 1.6.314, Linux service commands accept systemd output that omits empty stop-command lists, avoiding false shutdown-policy errors on generated units. Custom stop commands and incompatible signal or timeout settings still block the operation. Update the CLI to receive this fix; a Router-only update does not activate it.

## Model settings recovery

Model discovery and settings controls can use native defaults without replaying obsolete
remote-cli startup preferences. Ordinary commands, workers and timers keep their configured
model; `/clear` preserves preferences. Saved offline ACP and Pi controls load the exact
selected conversation, preserving history, approval policy and scheduling identity. A missing
or mismatched session is an error; settings never allocate a replacement to evade recovery.
AGY also retains its guarded deferred model-confirmation path.

A model change confirms the native final model and effort. A compatible retained effort stays
saved. If the native model selects another valid effort, the model and removal of the obsolete
effort override are saved together, with an explicit notice; no separate effort-reset command
is required. Claude and Codex retain their existing compatibility rules. `/effort auto` can
also clear an idle saved offline effort without starting a model. Active work or uncertain
ownership still blocks controls. Known non-mutating refusals preserve healthy hosts;
unconfirmed partial changes block execution without deleting history or inventing rollback.

Settled previews release supported native metadata sessions and remove only captured owned
local metadata after confirmed exit. Existing backend cleanup limitations and uncertain
resources remain retained; there is no history or shared-HOME sweep. Timeouts remain bounded,
including when native promises do not settle. When every settings-card update fails, a current
user request can receive a separate confirmation notice. A timeout is not proof of failure.

## Public Activity

From Router 1.6.158, completion pagination keeps the final body item (or complete worker group) with the completion note, optional model metadata and thread controls when they fit together. This avoids preventable footer-only continuations, including replies without model metadata. Indivisible oversized groups still split according to node, size and table limits; thread-button refreshes preserve the final body. This does not change streaming completion timing or the wire protocol.

From CLI 1.6.153, Codex shell calls no longer lose their label when native command actions are absent or unknown. Native reads, searches, and directory listings remain preferred. Other calls use fixed operation labels such as `Run npm command` or `Run Git command` for simple allowlisted programs, and `Run shell command` for compound or unrecognized commands. These are deterministic operation labels, not model-authored purpose summaries: installed Codex 0.160.0 command items have no per-call description field. Arguments, full paths, output, and execution-wide reasoning are never copied into these fallback labels. Late native action metadata can enrich a pending row before its first result; repeated results retain one row. Existing description fields, heading limits, and card-node counts are unchanged; upgrade the CLI, with no new Router capability required.

From Router 1.6.145, a foreground tool result updates its original collapsed tool row rather than adding a second disclosure. Input, output, and per-file diff previews remain inside; later text and worker slots stay stable. Unknown IDs and orphan results are not guessed into another call. Existing CLI peers are compatible, and worker cards and approvals are unchanged. See [Code Change Previews](../../README.md#code-change-previews).

From Router 1.6.146, Bash and other foreground tools share a compact heading with a gray success dot, pending hourglass, or gray failure cross, plus the tool name and an optional public description or file basename. Full tool IDs and explicit status labels remain in the expanded details. Raw commands are not fallback headings. Recursive card-node accounting and cross-page replacement continue to preserve activity tails and completion controls.

CLI and Router 1.6.147 prefer meaningful per-call descriptions or titles over file basenames, including ACP call/update titles and explicit AGY/Pi labels forwarded by the CLI. Redundant tool-name titles are omitted. Terminal-only titles never synthesize calls; results update status/output and preserve the existing label. Missing summaries are not generated from commands or execution-wide activity. Labels remain literal and bounded in the existing heading, without extra card nodes or a protocol-version change. Older clients keep input-label and basename fallbacks; older Routers ignore the new optional fields.

From Router 1.6.148, the status symbol is always a dot (`•`): green for success, blue while awaiting a result, and red for failure. This replaces the pending hourglass and failure cross without changing per-call labels, expanded status text, asynchronous in-place updates, or card-node counts. The color change alone does not require a CLI protocol update.

CLI and Router 1.6.144 negotiate optional `activityProgress` without a protocol
version bump. One mutable status row sits at the tail of the newest active main
card, after tools and workers, and moves when the reply paginates. Historical
pages do not retain a live Running row. Each worker shows its own bounded activity
below its identity. Input requests and final results win over progress; completion
preserves the terminal status, model/effort note, and thread controls. Raw thinking
is not displayed as activity and progress is not a percentage. Older clients keep
their existing cards. See [Public Activity](../../README.md#public-activity).

## Settings Cards

CLI and Router 1.6.152 negotiate `settingsCards` on protocol version 1. Bare `/backend`, `/model`, and `/effort` replace their command placeholder with a standalone interactive settings card. From Router 1.6.160, backend choices submit immediately using the selected scope, defaulting to Current thread, without Confirm. Scope buttons only change the next click's target; scope persists within the same card after backend acknowledgements and defaults to Current thread on reopening. Follow global submits immediately for the original thread and restores Current thread scope after acknowledgement. Model and effort buttons submit immediately, including an inactive target backend, without switching the coordinator. The CLI remains authoritative for native validation and persistence; the Router shows pending or unknown state until a matching result confirms application.

From 1.6.154, numbered headings, subtitles and dividers distinguish backend selection above application scope (Confirm removed in Router 1.6.160), or target backend, its model/effort choices and secondary actions. Explicit checks identify the acknowledged backend, selected scope and known preferences without guessing unknown values. Section elements participate in recursive node and byte accounting and still render as one bounded settings card. AGY catalog-format compatibility is handled by the CLI; no new Router capability is required.

From 1.6.155, the selected application scope is highlighted in blue. Model/effort selectors separate the current thread's main backend from other backends' worker preferences; the main role remains bound to the coordinator even while viewing another target. Same-backend worker preferences remain shared with the main backend.

From CLI and Router 1.6.156, `delegationCards` additionally gates a thread-scoped `/delegation` menu with On/Off controls and a separate, non-selectable availability section. The selected option stays unchanged while a request is pending or unknown and changes only after a matching CLI acknowledgement. Busy/queued work disables toggles; Refresh remains available. The Router does not launch workers or bypass sandbox restrictions. Both capabilities are required for the new menu; older peers and parameterized text commands retain their behavior.

Backend availability uses colored status badges: blue for the coordinator, green for installed workers, orange for blocked workers, red for unavailable backends and gray for unknown worker availability. Text labels and version or restriction details remain visible; these badges do not prove authentication or quota.

Choices use opaque stored tokens rather than command text or stale ordinals. Callback ownership includes the delivered card, original user/device/thread, connection, snapshot and page revision. Show all model/effort choices when the complete card fits its recursive tagged-node and serialized-byte budgets; only oversized catalogs paginate, using the capacity of each page rather than a fixed eight-choice limit. Include headers, groups, navigation, notices and pending/retry controls when packing and updating cards. Missing backends are disabled, native-unavailable states remain explicit, and expired or stale controls require a fresh menu. Socket changes invalidate action bindings. No native settings, credentials, installations or model inference run on the Router. Older peers retain text lists. See [Model and Reasoning Effort](../../README.md#model-and-reasoning-effort).

## Scheduled tasks

From CLI 1.6.337, use `/cd <path>` or the directory browser to select an
accessible project outside your home directory, including mounted drives.
No directory registration is required. Filesystem roots are for browsing only.
Protected system directories remain blocked. The optional
`security.allowedDirectories` list still supplies browser shortcuts, recovery
candidates and roots for guarded local image reads. It can be empty.
Changing directories does not grant additional sandbox or attachment permissions.

From CLI 1.6.336, background maintenance on supported local Linux volumes
reclaims uv, Go, npm and node-gyp caches from retired AGY workers covered by
a previous parent `/clear` or `/new`. Upgrades include existing workers, even
when native session deletion has already finished. No cleanup command is needed.
For older workers without exit receipts, the CLI records directory identities
and checks them again after the next system reboot on the same machine.
Active workers and uncertain ownership are skipped. Cache cleanup leaves main
chats, native history, credentials, schedules and workspaces alone.

From CLI 1.6.335, AGY can take up to 60 seconds to load a saved conversation.
Use `/abort` to interrupt a pending load. If loading times out, retry in the
same thread. The CLI does not automatically replay the message. New session
creation and individual settings requests retain their 10-second limits.

From CLI 1.6.334, cancelling a reused Git worker after checkout preparation
and before executor startup no longer blocks later delegations when the CLI
can verify the previous worker exited and the checkout still matches its input.
Changed files or uncertain startup evidence still require recovery.

From CLI 1.6.334, `/queue` and queue confirmation prompts show how many
scheduled occurrences are waiting even when the executor is idle. To keep all
waiting work in order after a failure, use `/queue continue`. For an idle paused
queue, `/abort` and `/queue clear` discard waiting chat messages and lift the
pause. They report the retained scheduled occurrences, which can then run.

From 1.6.333, match the CLI and Router stream counts and result receipts
using the same hashed task ID. The Router keeps delivery timing, card status,
error codes and recovery events in `delivery.jsonl` beside its configuration.
The current file and its previous copy (`.1`) each hold up to 4 MiB. Mount
this directory persistently to retain records across container replacement.
The journal excludes message bodies and raw identifiers. Heavy load, disk
errors or abrupt exits can cause gaps. Recovery does not replay lost text.

From CLI 1.6.332, an AGY thread uses the model selected with `/model <name>`
on its first prompt. If AGY explicitly rejects an unknown model, you can
select another model in the same chat. Resetting a resumed session uses
the recorded original default. If it is missing, select a model explicitly.

From CLI 1.6.331, Linux can automatically archive merge conflicts and remove
their temporary worktrees when a tracked `.env.example` matches the same
path in the original input, both merge trees and the Git index. Modified
or unverified samples and private environment files still block cleanup.

From CLI 1.6.331, an AGY worker keeps its saved session record if process
startup, initialization or transcript checks fail before loading. A new
assignment can also resume an older interrupted load after multiple denied
retries when the manager verifies prior process exits and the original
session identity. Unverified exits or changed session files still block reuse.

From CLI 1.6.330, a confirmed native task-management refusal can leave
later timers eligible. On the first turn after recovery, an authenticated
background command exit can settle the original running receipt. Tool
progress on the active AGY session refreshes its inactivity timeout.
After a reconnected main process exits, a fresh authenticated message
can resume the original chat once its process group is retired.
If loading a worker session fails, a new assignment can reuse the original
session after confirmed group exit and verification of the session pointer,
database identity and ownership. The failed assignment stays unsettled.
Live hooks and saved sessions read AGY history in chunks. Histories over
8 MiB can resume without deleting old messages. The limits are 64 MiB per
snapshot, 8 MiB per JSON line and 20,000 records. A limit error preserves
the original history.

From CLI 1.6.329, a rejected native `schedule` attempt no longer permanently
blocks later CLI-owned timers. Existing histories and live parallel calls accept
the exact native hook-denial terminal in its assigned tool slot, without a new
historical nonce. Independent native scheduling stays denied. Successful, running,
missing or ambiguous native schedule results, unsafe later history, and existing
session, binding, command-ownership and cleanup checks still prevent admission.
This trusts the native terminal rejection as a failed attempt; it does not prove
all other history safe or repair prior outcomes. No missed occurrence is replayed.
Update the CLI to apply this change; a Router-only upgrade does not activate it.

The command menu includes `/schedule show <id>` for the full stored instruction.
The CLI returns state, backend, rule, UTF-8 byte count and any stored error before
a dynamically sized code fence that preserves the prompt as literal text.
List and scheduled-result cards retain previews; the existing result-card layout
is unchanged. This requires CLI 1.6.310. A Router-only upgrade does not register
`remote_cli_schedule_get` on an older CLI. The query returns stored instructions,
not the full conversation or backend runtime context; it does not create a card
menu, operation receipt or native action.

After upgrading, scheduling is enabled by default for Claude Code, Codex,
DeepSeek Harness (DSH), AGY, OpenCode, Kimi, Pi, and ZCode. In an established
conversation, ask for a one-shot or recurring task, for example, “Every weekday
at 9 AM America/New_York, summarize my open tasks.” The local CLI stores the
rule and submits the prompt to that same conversation when due. The result
belongs to the user and Feishu thread that created the task.

Upgrade both the CLI and Router to 1.6.265 or later. A compatible Router
confirms the device's current user binding before a task can be created or
dispatched. Rebinding the device invalidates tasks from the previous binding.

The CLI handles timing, cancellation, restart recovery, and result retries
locally. A model interprets a natural-language request and performs the
scheduled work. The slash commands below also work directly.

```text
/schedule after 5m -- Check the build and summarize failures
/schedule cron "15 9 * * 1-5" --tz Asia/Shanghai -- Summarize open tasks
/schedule list
/schedule show <id>
/schedule cancel <id>
```

From Router 1.6.309, scheduled result cards prioritize output and place the available
task preview in a collapsed Task details panel. Thread and working directory remain
in the existing header. Complete standalone output disclosures become native panels;
unsupported or incomplete markup and code examples remain literal. The 1.6.309 card change itself added no full-prompt
lookup; CLI 1.6.310 added the separate lookup described above.

From CLI 1.6.355, a bound AGY timer can resume the original conversation even
when older step numbers have gaps, a text reply failed or was cancelled, or
the wording of a reminder without a sender changed. A confirmed model, effort
or mode change in the same idle conversation also preserves eligible timers.
The CLI still checks the session owner, tool and task identities, and pending
work. It never fills gaps or replays missed runs. Update the CLI on the device
that runs the timer to apply this fix.

From CLI 1.6.326, archived and live owned background-command completions also
accept optional native `Duration` metadata before the exit status, including the
exact truncation preview and negative exit codes used by newer AGY versions.
Eligible bound timers can cold-recover this history after restart without a
preliminary human message. Duration alone never proves completion or grants
scheduling authority; task identity, log, ownership and terminal checks still
apply. A nonzero exit is not command success. This requires the updated CLI.
From CLI 1.6.327, an authenticated still-running notice for an owned scheduled
command remains pending until its verified exit and native terminal; the notice
itself does not grant scheduling authority.
Recovered pinned hosts also defer new timers while owned notification evidence
is pending, and recheck the original session binding before accepting results.

From CLI 1.6.313, archived AGY background-command completion notices accept the
native truncation-preview banner while retaining exact sender and final task-log
checks. Referenced preview files are never opened. Recovery still requires a
verified context prefix, a verified live terminal suffix and a fully idle native
Stop; this fix does not reset an already-latched unsafe host or establish why an
earlier timer was missed. Updating only the Router does not enable this CLI fix.
The restored 1.6.310 Router rendering and full stored-prompt lookup are unchanged.

Router 1.6.312 restores the scheduled-result renderer from 1.6.310, removing
1.6.311's label/value table groups and heading separation. Pipe tables remain
ordinary Markdown for native rendering; native table cells may still clip long
content, and ambiguous inline hashes remain literal. The compact result heading,
collapsed Task details preview and full-prompt lookup remain available. Stored
output and task execution are unchanged; no model formatting call is made.

For a one-shot at a specific time, use `/schedule at <ISO timestamp with Z or offset> -- <prompt>`.
Cron takes five fields and an explicit IANA timezone. Month and weekday names
are supported. You can also ask
the agent in this thread to create, list, or cancel tasks.

Keep the CLI running when a task is due. Starting with CLI 1.6.265, it saves
new definitions locally and reloads them after restart. Cron resumes at the next
scheduled time and skips firings missed while the CLI was offline. Each run
requires the original thread and a backend that can safely use its conversation.
If the CLI cannot tell whether a prompt reached the backend, it does not send
that occurrence again.

Use the managed ID from `/schedule list` to cancel future runs. Work already
dispatched may still finish. Results awaiting Feishu delivery can be retried
when a compatible Router reconnects. After an upgrade, existing native tasks
remain available for manual cleanup. The CLI does not migrate them to its timer.

## Illustrated Tips

Use `/tips` to browse 30 short Chinese scenario cards, each with its own bundled
illustration based on the actual settings panels or task cards, a benefit, and a copyable example. Examples are educational text;
card buttons never execute them or change backend, model, effort, device, or thread.
Browsing works for bound users even while their CLI is offline.
Copyable examples appear directly below the usage instructions, followed by usage
notes. Cards offer only Next, Mastered, and Settings controls.

The library includes directory browsing, named project threads, tool-row details,
managed delegation controls and worker resets, Codex speed and goals, and native
command sandbox settings. Backend-specific tutorials explain their prerequisites;
examples and illustrations never activate those features themselves.
Two Easter-egg tutorials explain the Codex weekly-quota and banked-reset-credit
notifications. These are passive status snapshots: remote-cli does not grant,
claim, or consume reset credits, and reading a tip never starts a model task.

| Command | Result |
| --- | --- |
| `/tips next` / `/tips list` | Read another tip or browse the library |
| `/tips settings` | View subscription, mute, and timezone settings |
| `/tips daily` / `/tips weekly` | Explicitly subscribe daily or on Tuesday and Thursday |
| `/tips mute 7` | Pause automatic tips for seven days (1-365 supported) |
| `/tips unmute` | Remove the pause without enabling a disabled subscription |
| `/tips off` | Disable automatic tips permanently until explicitly subscribed again |
| `/tips timezone Asia/Shanghai` | Select the IANA timezone for this user's schedule |

Automatic delivery is **daily by default**. Tips are due at 10:30 in the
user's timezone (default `Asia/Shanghai`), within 10:30-19:00 only, at most once per
local day and at least 20 hours apart. Delivery requires a bound online device,
bot activity within seven days, two minutes of quiet, and no task currently visible
to the Router. This check cannot observe every backend-local operation or queue.
Offline periods create no backlog; device registration never triggers tips.
Settings cards offer 1/3/7/14-day mute controls. Seen or mastered tips are skipped.
Existing default-off records adopt daily delivery; explicit opt-outs, mute deadlines,
chosen frequencies, reading progress, and delivery cooldowns are preserved.

The Router stores private per-user preferences and delivery intent beside its
configuration. A send with an uncertain result is suppressed rather than replayed.
Run one Router process per storage directory; this is not multi-replica delivery.
Optional Router configuration `tips.enabled: false` disables automatic delivery
globally while retaining browsing; `tips.timezone` sets the default IANA timezone.
Tips use reviewed bundled content and static PNGs, with no model calls or catalog
probes. Some examples require a compatible CLI; the backend tip includes the text
command alternative for clients without settings cards.

### Background Task Notifications

From CLI and Router 1.6.228, standalone native background-task terminal cards are retired. The CLI no longer publishes Claude Code hook or Codex callback completions as `task_notification` frames, including with legacy notification settings or explicit enable calls. The Router quietly discards these frames from older clients without creating cards, text fallbacks, or new reply associations. Existing main replies and their thread routing continue normally; no new setting or migration is required.

Native background work and internal completion processing continue. Codex still consumes and deduplicates terminal items so late background output does not enter another turn. Authorization and waiting-for-input prompts, device/file approval, maintenance cards, managed worker progress and closeout, and inline attachment retrieval retain their existing behavior. This change does not delete native history, task results, or previously published messages.

## Maintenance Notices

From CLI and Router 1.6.127, upgrade notices use concise Chinese summaries from `RELEASE_NOTES_ZH.md`, with one short title and bounded user-visible changes per release. `CHANGELOG.md` remains the English technical record. The CLI build requires matching current-version entries in both documents and bundles both, without online translation or model calls. New Routers show summaries directly and collapse technical details. Earlier maintenance-capable Routers show the summary in their existing collapsed panels; new Routers keep older CLI notes collapsed when no technical-details field is present. Cumulative ranges, silent first adoption, delivery acknowledgements, and protocol version 1 are unchanged.

From CLI and Router 1.6.128, upgrade cards group changes by stable feature tags across each device's full pending version range, not just the current detail page. Exact duplicate items are removed within a feature; distinct changes remain available in paged version records. Feature tags are stripped from display Markdown and never shown to users. The overview is bounded to 6 KiB, six features, and 12 items, with explicit omission counts; all bundled summaries and technical records remain in collapsed version details. Older metadata or insufficient overview space falls back to the existing per-version display. The optional overview preserves protocol version 1 and old-peer behavior, without model calls or changes to first adoption, notification progress, or acknowledgements.

CLI and Router 1.6.134 consolidate the available 1.6.90-1.6.133 release records and confirmed source history into one stage summary. Upgrade notices for devices with an existing notification baseline show that complete summary, not an exact per-device subset; some changes may have been delivered before. The old version sections in this range are no longer bundled or available through package-backed detail paging, but remain in Git history. Earlier changelog records are unchanged, first adoption stays silent, and subsequent releases resume normal incremental entries. From 1.6.134, each release may contain one to six summary bullets within the unchanged 2 KiB budget. This release changes release documents, package versions, and summary validation only; backend execution and Router behavior are unchanged.

Router and CLI 1.6.123 negotiate optional upgrade-notice and subscription-inspection capabilities without changing protocol version 1 or old-client traffic. Upgrade cards show cumulative bundled release-note ranges; first feature adoption is silent. The Router resolves the original device owner and acknowledges only after successful delivery and a private durable receipt. Receipt retention is 30 days and 1,000 entries; deduplication cannot guarantee exactly-once delivery across a Feishu-success/storage-write crash. View more requests the same bundled range from the connected compatible CLI, without external changelog fetches or persistent paging sessions.

Codex inspection and account state belong to the local CLI, not the Router. Its experimental native login API may change; unavailable inspection does not affect messaging. Subscription reminders are independent, notification-only cards, never user-thread output or routing controls. Backend-specific copy is selected by an optional backend identifier; legacy messages without it retain Codex handling, and unsupported identifiers are rejected. Codex explains possible reset-countdown drift and tells the user to send a normal task to start the next usage window, without verification steps. Its 100% weekly availability is a snapshot from the qualifying checks, not a live balance, confirmation that a reset occurred, or a guarantee about when a usage window starts. New reminder cards have no buttons; validated legacy Dismiss callbacks remain passive. There is no Send Hi button or automatic activation, and reminder actions never send model requests. Older peers remain usable. See [Maintenance Notices](../../README.md#maintenance-notices) for first-start, offline, privacy, and opt-out behavior.

From Router 1.6.125, quota reminder cards use the title **🎯 Codex Reset** and summary **Weekly quota reset: 100%**, without the sampling-disclaimer footer. From Router 1.6.126, new quota cards have no buttons; validated legacy Dismiss callbacks remain passive. Normal-task guidance and inspection criteria are unchanged.

From CLI 1.6.126, acknowledged quota-reminder suppression survives upgrades and restarts in a private local ledger under `~/.remote-cli/subscription-reminders/`, scoped to the Router and device. It stores only hashed account/bucket fingerprints, not tokens, raw account identifiers, credential metadata, reset timestamps, or quota observations. Credential refreshes do not clear suppression; only a valid non-candidate observation rearms that account. Missing/failed probes retain suppression. Sampling baselines remain in memory. Accepted acknowledgement writes finish before graceful shutdown; corrupt, unsafe, or unavailable storage pauses quota inspection and reminder delivery without erasing the ledger or affecting normal messaging.

Deduplication is not exactly once: a crash between card delivery and local acknowledgement persistence can still produce a duplicate. Earlier clients retain process-only suppression, and their delivery history cannot be recovered on first adoption of the ledger; one additional qualifying reminder is possible. The Router presentation change alone does not give an older CLI restart-safe suppression.

From CLI and Router 1.6.150, the same startup/hourly status read also checks native `rateLimitResetCredits.availableCount`. A **Codex Banked Reset** card is sent only when the current valid count exceeds the previous valid count for the same account. The first sample, account switches, and service restarts establish silent in-memory baselines. Equal counts and decreases do not create notices; decreases update the baseline (for example, 5 → 3 is silent, then 3 → 4 notifies). Missing or invalid counts are unknown, not zero, and retain the last valid count for that account. Credit details may be absent or capped and are not used to infer the count. Pending increases are replaced by newer increases and canceled after an observed decrease or account switch; ACKs stop retries for that event only, never suppress later growth. Banked delivery receipts stay in Router memory until notice expiry, bounded to 1,000 including in-flight creations. Lost-ACK retries after a CLI reconnect acknowledge the existing card after revalidating ownership instead of creating a duplicate; socket/action bindings remain invalidated. Router restarts or ambiguous creation outcomes can still duplicate delivery. Delivery is best effort, and the card shows the previous/current counts and increase at the latest check, not a live balance. The additive `bankedResetReminder` capability requires both peers to opt in, so older Routers never render the new notice as a weekly reset. The existing `maintenance.subscriptionInspection` setting controls both quota notices. No extra status request, model prompt, automatic reset-credit consumption, or expiry notice is added.

Claude tool-result content blocks are normalized to text by the CLI; embedded media and unknown payloads are not scanned for local files. Local image detection and forwarding are best-effort: failures do not fail the task or terminate the CLI. Web-result excerpts remain excluded from local-file scanning.

From CLI and Router 1.6.328, incoming Feishu images are labeled from their PNG, JPEG, GIF, WebP, TIFF, BMP, or ICO signatures without transcoding. AGY and shared ACP executors also correct stale MIME labels from older Routers before dispatch. Empty, malformed base64, or unrecognized ACP image input is rejected; the Router rejects the whole message if any image cannot be downloaded or recognized, so text is never submitted alone after an image failure. Signature recognition is not full decoding, and native model format, capability, and size limits still apply. Output images keep their separate strict MIME matching and 2 MiB limit.

CLI and Router 1.6.173 add direct forwarding for recognized successful Codex native image results, MCP image blocks, and dynamic-tool inline images. These images do not require a Markdown link. Native saved-file references use the same local directory policy as Markdown images. Structured extraction does not traverse arbitrary JSON path fields or publish image-view events, and remote URLs are not fetched. Ordinary tool-result text retains local-path detection; shell tools that return only text still need a local path or Markdown image link.

Each reply accepts up to 32 image candidates and displays up to 8 distinct images, with a 2 MiB decoded limit per image. Supported raster formats are checked from their bytes. Local files must pass canonical directory and regular-file checks; denied, missing, invalid, oversized, or timed-out images produce a bounded omission notice while text can still complete. Identical bytes are deduplicated within the reply, including native and Markdown copies; changed bytes at the same path can be displayed again. Reads and uploads have bounded concurrency and waiting times, and late results cannot be attached after cancellation or replacement.

Upgrade both CLI and Router for the complete fix: the CLI discovers and validates images, while the Router waits for admitted uploads before completing the card. The image wire format remains compatible with older image-capable peers, but an older Router retains its upload/finalization race. Delivery is best-effort with no image replay across disconnects; a model saying it sent an image is not a delivery acknowledgement.

## Overview

From CLI 1.6.211, `/clear` and `/new` request permanent deletion of managed worker native sessions from the previous parent conversation. Worker context reuse remains available until that reset. Cleanup waits for confirmed worker shutdown and never substitutes archiving. From CLI 1.6.212, the Linux cleanup queue also supports newly recorded Kimi, Claude, and Pi sessions with the audited version-3 JSONL format. Kimi uses its native ACP deletion capability; Claude and Pi remove exact owned history paths using durable deletion manifests and verified directory descriptors; Linux procfs must be available. Parent-directory replacement cannot redirect those deletion operations. This is not an OS sandbox, and leaf identity checks and deletion are not atomic against another process running as the same user. New managed Pi lanes use separate session directories. From CLI 1.6.214, Codex cleanup checks the native list/read/delete protocol and returned metadata instead of requiring one CLI version. Compatible releases retain the same ownership, confirmed-exit, and no-native-descendants checks; unavailable methods and incompatible responses leave cleanup pending. Saved cleanup receipts remain usable after an upgrade. From CLI 1.6.215, Kimi cleanup checks ACP protocol and deletion capabilities, while Claude cleanup validates the owned history layout and session identity instead of requiring an exact installed backend version. Unsupported protocols or history formats remain held; existing deletion receipts remain immutable and retryable. From CLI 1.6.216, provably unrelated non-native Codex pointer IDs no longer block eligible worker cleanup, and failures identify a bounded validation stage. Ambiguous records and references to the target still prevent deletion; unrelated pointer files are preserved.

Only sessions with recorded creation ownership and confirmed process-group exit are eligible. Adopted or pre-upgrade histories without receipts, conflicting identities, changed storage roots, unsupported protocols/layouts, and oversized manifests remain held or unsupported. Deletion failures retain their recovery state. OpenCode, AGY, DSH, and ZCode managed-history adapters are available from CLI 1.6.217. Pi compatibility is based on its version-3 JSONL session format, not a native Pi installation version check. The adapters have synthetic fixture coverage. Codex 0.165.0 list/read/delete and exact missing-target retries were also checked with synthetic histories in an isolated native home, without model calls or real user histories. Authenticated native-backend acceptance on macOS/Windows remains separate from fixture validation. Task results, code artifacts, exports, and recovery records are retained. Cleanup removes resumable native history; it does not promise forensic erasure of shared diagnostic logs or caches. This is local CLI behavior; updating only the Router does not enable it.

From CLI 1.6.219, managed child-session cleanup uses bundled Node-API helpers on Windows and macOS. Windows starts the backend only after a private Job admits its launcher, and deletion waits for the retained Job to report zero processes. macOS verifies the managed process group with native process identities and kernel absence checks. History deletion and artifact reads use held directory/file handles instead of re-resolving absolute paths. The package includes x64/arm64 helpers for Windows/macOS and Linux x64. From CLI 1.6.222 it also includes Linux arm64, enabling native output-file snapshots on that architecture. Installation does not compile or download helpers. Native Windows arm64 requires Node.js 22 or newer; other bundled targets retain Node.js 18 compatibility. Building helpers from source uses Node.js 24 and the platform C toolchain. Missing helpers, incompatible history layouts, unresolved writers, and interrupted launches without exit evidence retain their history. Existing Linux behavior is preserved. macOS/Linux process groups do not contain deliberate group escape or writers launched through external services. Workspace disposal is a separate feature and retains its existing platform policy. Native fixture CI executes deletion, writer shutdown, recovery, and artifact preservation on Linux x64/arm64, macOS x64/arm64, and Windows x64/arm64. A separate packaging job verifies all six required platform/architecture helpers before publication, including their source and binary hashes. Real backend authentication and live messaging acceptance are separate from native fixture CI.


The router server acts as a bridge between Feishu messaging and developer machines running the remote-cli client. It handles:

- **User-device binding** via Feishu bot commands
- **Message routing** between Feishu and connected CLI clients
- **Code-change rendering** with collapsible, line-aware diff previews inside streaming cards
- **Image message forwarding** for Feishu images to supported backends, plus Codex native image output and local image files returned by any backend
- **Client service management** is handled by the local CLI; the Router remains a separate long-running server process
- **Queued task cards** appear at execution time for capable clients, with the thread, workspace, task preview, and remaining queue count; older clients retain waiting cards
- **Delegated task progress** uses the existing reply and approval cards. With a supporting local CLI, Claude Code, Codex, Pi, AGY, OpenCode, Kimi Code, ZCode, and DSH can work within the selected thread; the Router does not run or select workers. From CLI 1.6.142, managed delegation accepts any eligible installed backend, including the coordinator backend through independent worker sessions. An unrestricted coordinator launches unrestricted workers; sandboxed coordinators have no eligible workers, including on the same backend, until scope-aware worker sandbox preservation is supported. Native backend task/subagent tools are unchanged. Other backend approval options still apply. This policy is enforced on the local CLI and requires upgrading it; the wire protocol remains unchanged. See [Cross-backend Delegation](../../README.md#cross-backend-delegation).
- **WebSocket connections** from local clients
- **Feishu long connection** for receiving and sending messages
- **Task recovery** with compatible clients: resume output on a usable surviving card or create a new one, with an independent gap notice and plain-text handling of resumed fragments; failed card creation or recovery-notice updates are not acknowledged as successful recovery
- **Table-aware card splitting** and a single text fallback retry for a card rejected by Feishu's table limit or Markdown parser

Router 1.6.91 extends the text fallback to confirmed Markdown parse errors
(`11311`). It retries the affected card once with Markdown shown as literal code
text, and retains that format for later updates and thread-button refreshes.
Other cards keep their normal formatting. Older CLIs remain compatible;
this fallback requires only a Router upgrade.

Router 1.6.348 keeps the usual response card limits. When Feishu rejects a page with `230099` and `ErrCode 200800`, the Router first tries to split that page. If needed, it removes duplicate diff coloring while keeping the copyable preview, then simplifies the formatting. If earlier details still fail, it tries to send the final answer on a separate card with a notice about the omitted details.

Router 1.6.92 requires successful recovery-notice delivery before acknowledging
reuse of a surviving card. A failed update can retry within the same recovery
round without duplicating the notice. Update-failure logs correlate affected cards using pseudonymous identifiers
and report Feishu error and trace codes without logging the card body. Older recovery-capable CLIs remain compatible.

Version 1.6.220 adds bounded card-delivery and task-recovery diagnostics. Update both CLI and Router to correlate result acknowledgement waits, recovery attempts, and socket closure events. Router diagnostics include serialized UTF-8 sizes and component-change metadata without card contents or request credentials. A recovery card does not by itself prove a socket disconnected. Inspect service logs (or `docker logs` for the Router), and redact logs before sharing them.

Router 1.6.90 checks tool parameters before using specialized card formatting.
Missing or incompatible fields fall back to a bounded parameter summary;
missing input shows a no-parameters placeholder. Later tool events and task
completion continue normally. Older CLIs remain compatible; backend execution
and the wire protocol are unchanged.

Supporting CLIs enforce delegated task completion locally: they suppress stale
coordinator prose while results are missing from the active execution and keep the parent request busy
until those results have reached the coordinator. Early returns trigger a
continuation in the same session, without replaying the original request or
attachments. The Router displays the existing task progress and reply events;
no new protocol capability is required for this completion barrier.

From CLI 1.6.347, a coordinator can set `parallelReview: true` on each
independent research or review task that makes no changes. In a non-Git
directory, consecutive reviews can run together, up to 12 per request within
the CLI-wide limit of 20 active slots. They use separate conversations in
the same directory. All other tasks run alone, in order. A queued build,
for example, waits for earlier reviews and holds back later ones.
The coordinator includes the no-write instruction in each objective.
Workers inherit OS permissions, so this instruction provides no filesystem
protection. Keep builds, tests, submissions and edits exclusive. No user
setting or Git initialization is required. When reviewers cite an unchanged
file in the same request, matching private snapshots can be reused. The
coordinator still needs to select attachments explicitly.

Git workers can run concurrently in isolated worktrees under the same limits.
Queued tasks are independently cancellable and have no started progress card.
Their bounded status notices use the existing text channel, not a new wire phase;
old Routers remain compatible and old CLIs keep their existing behavior. The
12-task cumulative limit and one-hour queue deadline are enforced locally.
Other overlapping requests are rejected rather than globally queued. This does
not add peer communication or modify native backends or Router execution.
Sibling results are not explicitly forwarded; a reused same-backend lane retains
its own earlier task context. Uncertain native startup or exit retains the occupied
global slot until safe exit is confirmed.

From CLI 1.6.139, Git delegation has no fixed repository size or file-count
limits during snapshots, artifact collection, or checkout verification. Git
command deadlines and buffered-output limits still apply. Path, ownership,
artifact-integrity, and unknown-file checks remain in place. This is local CLI
behavior; upgrading only the Router does not remove an older CLI's limits.

From CLI 1.6.141, local initialized submodules and embedded repositories also
contribute staged, unstaged, and nonignored working files. Their Git metadata and
history are not copied into the worker; explicit integration preserves every
source HEAD, index, and gitlink. Uninitialized submodule paths stay empty without
fetching a remote. Worker-created nested repositories or changes to those empty
paths require manual recovery and explicit retention, even with unchanged files.
Nested worktrees sharing an ancestor, external metadata pointers, partial clones,
and nested-local filter commands require recovery or exclusion. System/global
Git configuration remains trusted; the existing Git transfer deadline still applies.
A hard kill can leave a transfer quarantine requiring manual cleanup after its
processes exit. Tracked submodules also matched by outer ignore rules currently
fail admission; reconcile those rules before delegating.

From CLI 1.6.151, checkpoint index queries are combined and identical trees are
audited once within a capture. Both working-file passes and source HEAD/index
checks remain; no state is cached across tasks and Git deadlines are unchanged.
From CLI 1.6.153, real Git fixture suites use at most two isolated processes
(one on hosts with fewer than four available CPUs), alongside one to four
lightweight test threads. Pristine test repositories are copied into independently
owned directories instead of rebuilt for every case. Publish still runs the full
suite; ordinary test deadlines and production Git safety checks are unchanged.
From 1.6.154, filesystem checks run in batches of at most eight and drain before
failure; checkout readers still hash every byte with independent buffers up to
1 MiB each. Test-only clocks remove mocked startup/stop and transfer-deadline
waits after readiness gates; real Git streams, partial packs, cleanup assertions,
129 MiB files and 10,001-file stress coverage remain. ZIP fixtures use faster
CRC generation without changing archive bytes. Hosts with at least eight
available CPUs use at most four isolated Git processes plus at most four
lightweight threads; lower-core pool limits and ordinary deadlines are unchanged.

From CLI 1.6.140, managed Git preparation, repository-lock waits, and artifact
collection are awaited separately from native startup/stop deadlines. Slots and
source reservations remain held until owned operations settle, even on cancellation;
no late worker is launched. Failed collection after confirmed exit preserves only
the affected lane and files for recovery rather than quarantining the source.
Individual Git command deadlines remain; cancellation may wait for Git to settle.
From CLI 1.6.159, delegated `git worktree add` and `git checkout` commands have a 120-second deadline per command. Other Git commands, including worktree listing/removal and nested object transfers, retain their 15-second deadlines. Git command timeout errors show the operation, elapsed milliseconds and deadline without paths or checkout references. Preparation remains pending until the Git child exits; cancellation can wait for this bounded cleanup, and the existing task ID remains available for polling.

From CLI 1.6.193, a failed or timed-out nested Git transfer disconnects its input pipe and drains pending output before awaiting both child exits. This prevents a full pipe from keeping delegation cleanup pending after the processes have exited. Partial transfer data is removed only after both children close; unrelated temporary directories remain untouched. Upgrade the local CLI for this fix; a Router-only upgrade does not change local Git handling.
Slow launch/cancel tools return the accepted task ID and a pending status before
the adapter timeout; poll that ID with `remote_cli_result`, not a new delegation.
The response does not claim cancellation cleanup or workspace release is complete.
Checkpoints reject `assume-unchanged` and `skip-worktree` entries rather than
omitting hidden edits or treating missing sparse files as deletions. Resolve those
flags and sparse checkouts explicitly; the source index is never modified.
These changes require a CLI upgrade; Router protocol and native backends are unchanged.

CLI 1.6.192 fixes a CommonJS runtime error introduced in 1.6.191 that prevented
delegation backend discovery and task admission. Upgrade the local CLI to apply
the fix. Router-only upgrades do not repair the installed CLI. Artifact export
validation and canonical storage-path checks retain their existing behavior.
On Linux and macOS, SIGTERM and SIGINT await client and worker teardown before process exit,
including during startup. Verified normal shutdown releases the delegation storage
owner before restart; failed or unconfirmed worker teardown retains recovery state
and exits unsuccessfully.

Ownership now uses a native OS lock held on a stable `.ownership.guard` file,
plus checksummed owner identity and a durable `.ownership.children` process
journal. Completed history is compacted atomically; unresolved launches remain
recorded, and failed lock releases can be retried without restarting. The
empty guard file intentionally remains after release: its existence does not
mean the storage is busy. Never remove or rename it while a CLI may be running.
Native binaries are bundled for supported Linux, macOS and Windows architectures;
unsupported native-lock platforms fail explicitly rather than falling back to an
age-based lock. Use local filesystems; shared/network storage is not supported.

A crashed idle owner can be recovered automatically. On the same host after a
reboot, old process evidence no longer blocks acquisition. On the same boot,
recovery validates PID/start identity and checks each recorded POSIX process
group with the kernel; surviving children, unknown launches, foreign hosts/PID
namespaces and incomplete journals remain protected. No process is killed by
recovery, and no worktree, artifact or conversation is deleted just to regain
ownership. Recovery does not authorize workspace disposal; existing artifact
and checkout checks still apply. Groups escaped via `setsid`/`setpgid` are outside
the existing managed-process-group guarantee. Windows crash recovery with recorded
children remains conservative because process-tree exit cannot be proved from a
PID alone. A crash between spawning a child and saving its identity also remains
protected until a proven reboot or controlled recovery.

Version-1 lock files from 1.6.191 lack boot and child evidence. They require a
one-time quiescent recovery if the old process did not shut down cleanly; the CLI
never steals them based only on PID or age. Upgrade the local CLI to activate
these changes; updating Router alone is insufficient.

From CLI 1.6.191 on Linux, newly created managed Git worktrees are disposable
execution storage. After confirmed native process-group exit, successful delivered output and failed
no-change output can release the entire checkout, including ignored dependencies
and temporary extras. Captured failed changes are retained as immutable Git
artifacts for recovery without merging; explicit retention also permits checkout
cleanup. Native conversation pointers, artifact records and private Git refs stay
available. The next task recreates the same lane path from fresh delivery input.
Pending successful changes wait for apply or retain. Uncertain process exit,
uncaptured source edits, incomplete deliverables, unsafe paths and unresolved
parent-application recovery remain explicit holds. Unknown legacy records do not
silently inherit the disposable policy. Reusing a pre-upgrade checkout also
keeps its original policy and ignored files; adoption requires strict reclamation
and creation of a fresh checkout, or explicit offline historical disposal.
On macOS and Windows, ordinary delegation keeps the existing conservative
checkout policy; the new whole-checkout disposal is not enabled. Linux delegated
workers use isolated process groups, including Codex, Claude and Pi. Group
confirmation remains separate from transport exit and holds the checkout on
uncertain identity, inventory or termination. Kernel-visible unreaped zombies
also hold cleanup until the group disappears; an empty process snapshot alone
is never sufficient. It covers members of that group;
background processes that escape using `setsid` or `setpgid` are not covered and
must not write into disposable worker checkouts.

From CLI 1.6.194, disposable worker finalization verifies supported Git LFS
files against their saved pointers and locally available payloads outside the
worker checkout. Unchanged LFS files no longer fail solely because they use
`filter=lfs`. The same byte checks support conservative checkout reclamation
without changing its stricter cleanup policy. Missing or mismatched payloads,
unsafe storage paths and unsupported
transformations retain the checkout for recovery. Verification does not download
LFS objects or automatically repair previously failed worker records. Keep the
shared local LFS objects needed for recovery: private Git artifact refs are not
a separate payload backup, and external LFS pruning can remove those objects.
Upgrade the local CLI to use this behavior; a Router-only upgrade does not enable it.

Cleanup uses durable intent and receipt records. Failed removals are retried on
startup and while idle; cleanup failure does not undo integration or turn a
successful task into a failed task. Failed/retained receipts support reconstruction
as well as deletion. Required reports and images must be captured or durably
exported before cleanup; merely returning a path in the temporary checkout does
not deliver the file. Declare required relative file paths in the delegation
tool's optional `exports` array (up to 16 files, 16 MiB each, 64 MiB total).
Artifact inspection returns verified durable local file locations. Missing or
changed exports hold cleanup instead of silently dropping the deliverable.
Unsupported transformed or nested checkouts remain held.

One owner coordinates mutable local delegation storage. Lane admission excludes
cleanup, and cooperating CLI processes serialize shared Git metadata operations
by canonical Git common directory. Independent workers still run concurrently.
Unmanaged writers and old CLI versions do not participate in this ownership
protocol. A stale owner or uncertain child exit requires a confirmed quiescent
maintenance handoff; age or a missing parent PID alone never authorizes deletion.
Historical disposal is an explicit offline operation, not an automatic upgrade
sweep. It preserves parent projects, existing artifact refs and native sessions.

Inspect locally with `remote-cli delegation storage scan`. Freeze a cleanup plan
with `remote-cli delegation storage plan --out ./discard-plan.json`. After
stopping the daemon, supervisors and all native workers, run
`remote-cli delegation storage discard --plan ./discard-plan.json --discard-contents --confirm-workers-stopped`
from an independent terminal. This permanently discards checkout contents,
including unsubmitted and ignored files. The command never stops or restarts a
service. Retained session records receive scheduler exclusion markers so a
removed historical checkout is not resumed automatically. This explicit discard
can lose uncaptured state even for a lane labelled ready; it preserves native
history, not automatic continuation. Ordinary new-policy reclamation still
recreates the same lane and preserves continuation.

The inventory includes integration scratch and its receipts. Registered scratch
with matching ownership evidence can enter the explicit frozen discard plan;
unknown, conflicting-identity or unregistered directories stay listed with their
exclusion reasons. Discarding scratch leaves its originating lane and native
session unchanged. Conflict scratch is never deleted automatically. Completed discard
markers bound to the original task and workspace retire unavailable checkout
obligations without claiming successful delivery. Older, unbound or pending
markers remain conservative. Incomplete inventories warn about unseen records;
known pending tasks still require closeout and incomplete scans never authorize
automatic deletion.

The scan defaults to 100,000 entries, 1 GiB of hashed content and 120 seconds;
use `--max-entries`, `--max-bytes` and `--max-seconds` to increase explicit budgets.
An incomplete inventory cannot authorize deletion. Local output contains paths
and identities and should not be forwarded to chat. Offline deletion currently
requires Linux mount inspection; unsupported platforms refuse deletion. Ownership
uncertainty, stale locks and ambiguous partial removal require manual quiescent
recovery. Neither this command nor automatic cleanup prunes Git objects or refs.

This lifecycle requires a local CLI upgrade. Router messages and the protocol
remain unchanged; older CLIs keep their existing lifecycle with a newer Router.
The upgraded CLI also recognizes successful worker snapshot commits already in
delivery HEAD's ancestry. A later revert does not reopen historical delivery.
Inspection, ready-lane admission, and idle closure reconcile only that thread's
owned lanes; safe file-reclamation checks remain independent. This is local CLI
behavior, not a Router-side merge, content comparison, or new protocol requirement.
From CLI 1.6.136, the CLI checks durable artifact disposition before successful
coordinator completion. From CLI 1.6.317, each unresolved artifact permits at most
two offered closeout rounds, with a request-wide safety cap of 26 closeout continuations.
Sequential disposed stages leave fresh artifacts their own allowance; spent attempts
remain keyed by task ID across status changes, reappearance, and new workers.
Result-only continuations and model retries do not spend attempts. Checks repeat after
backoff. Exhaustion identifies exhausted versus blocked artifacts while preserving
files; manual recovery and quarantine retain their separate stops. A deliberate retain
settles the decision without claiming delivery.
The Router renders existing progress/error messages; no new protocol, automatic
merge, or old-request replay is introduced. Older CLIs keep their current behavior.

On Linux hosts with the existing disposal proofs, CLI 1.6.225 automatically
discards verified temporary checkouts of terminated workers whose artifact capture
failed. Completion is
recorded durably so a missing artifact does not repeatedly block later replies.
This can discard unsubmitted worker files; rerun the worker if its output is
needed. Valid pending artifacts retain the ordinary review and integration flow.
Cleanup is limited to the exact owned checkout and its Git registration; external
symlink targets, the coordinator checkout, and native conversation history are
preserved. Active workers, conflicting ownership, and unsafe filesystem boundaries
remain excluded from automatic removal. macOS and Windows retain their existing
conservative workspace policy. This behavior requires a CLI upgrade.

From CLI 1.6.324 on supported Linux filesystems, background maintenance reclaims
confirmed disposable leftovers across repositories, including retired workspaces,
verified interrupted removals and empty failed exports. Exact worker-group exit,
source identity, durable output and exclusive ownership remain required; a collection
timestamp alone is not exit proof. Native history and permanent retirement are preserved.
Failed merge scratch is compactly archived before removal, preserving original artifacts,
conflict stages and independent bytes. Pending Apply retries create fresh scratch;
retained/applied Apply semantics are unchanged. Historical or interrupted archives are
not evicted merely because an artifact was applied. Only freshly generated, unexposed
failed-merge evidence may expire after 30 days or after confirmed application/delivery;
original worker output remains durable. Bounded quotas and automatic backoff retain
uncertain or valuable data, and supported-platform restrictions remain in force.
A Router-only upgrade does not perform this local CLI maintenance.

From CLI 1.6.322, startup schedules background recovery of eligible failed
checkouts across all repositories, threads and workspace generations, without a
conversation or manual command. It does not wait for deletion before connecting, and long removals do not block
unrelated worker admission.
Large generated files and credential-like filenames in the disposable checkout
no longer block removal; file contents are not read for failed-output disposal.
Source files, external link targets, valid pending artifacts and parent integration
recovery remain protected. Missing ownership or process-exit proof still holds
older checkouts. Transient failures retry with capped backoff, including after
restart, without a permanent attempt limit.

Failed capture remains a failure. Output from a successful worker interrupted during capture is preserved. Only an
observed failure can authorize discarding that output. Newly staged partial
exports from failed capture may be discarded and must be recomputed if needed; existing delivered
exports are preserved. Successful artifacts keep their ordinary inspect/apply/retain
flow. Background startup also resumes previously authorized lane cleanup and native
history deletion, without replaying conversations or schedules. Workspace disposal
itself removes the disposable checkout, not retained Git objects or native history. Explicit offline cleanup plans still fingerprint file contents and enforce
their configured limits.

A local operator can retry one eligible failed worker without stopping unrelated
workers or the daemon:

```bash
remote-cli delegation storage discard-failed --task <task-id> --lane <lane-id>
```

The command verifies the same target, exit and filesystem evidence as automatic
cleanup. It does not discard normal pending artifacts. The separate historical
`scan`, `plan` and `discard` maintenance flow retains its offline requirements.

From CLI 1.6.138, already settled artifact receipts are validated without requiring
an idle source workspace; another busy thread does not reopen completed delivery.
Pending or unverifiable outcomes still require closeout, and history reconciliation
still requires the source lease. Reused Git lanes remain reusable after confirmed
failures before checkout preparation starts; uncertain checkout or executor setup
continues to preserve the lane for manual recovery.

From CLI and Router 1.6.137, finished Worker cards expose **Clear context**
outside folded details, including failed tasks that established a worker lane.
The button disconnects only that worker's native conversation continuation.
It keeps the coordinator, other workers, workspace files, artifacts, login, and
settings intact; archived native transcripts are not erased. The next delegation
starts fresh, with no automatic retry of the failed task.
Only the original user can operate the control on its original device. Running
workers, unconfirmed shutdowns, and stale cards after lane reuse are rejected.
**Context cleared** appears only after CLI acknowledgement; timeouts and failures
allow explicit retry. An interrupted clear stays non-resumable until a retry
finishes. From CLI 1.6.138, retrying an old shared-directory lane's clear after a
replacement has been created clears only the old continuation, without reviving
that lane or scheduling the replacement for deletion. Ambiguous duplicate lanes
are preserved for manual recovery; independent Git worker lanes remain reusable.
Controls require both peers to advertise `workerContextReset`; old
peers retain their existing behavior. Card controls expire on Router restart,
after 24 hours, or when their bounded cache is evicted; use a newer card or the
existing thread-scoped `/delegation reset [backend]` command when idle.

CLI 1.6.94 and newer show each finished worker as a result block in the existing
reply card, with a colored status label, backend name, short task description,
and elapsed time. Failed, timed-out, cancelled, and interrupted tasks include a
bounded reason; the coordinator still receives the existing task result. This
uses the existing text stream and works with older Routers. It adds no probes,
cooldowns, retries, or changes to ordinary non-delegated sessions.

CLI 1.6.95 no longer aborts workers because their intermediate text or tool
results exceed a cumulative output threshold. Individual results remain bounded
to 32 KiB and combined result continuations to 64 KiB. Oversized result text
keeps its beginning and end with an explicit truncation marker and flag;
truncation does not change the task's success or failure status. These limits
bound retained delegation results, not backend output buffers. Worker timeouts,
cancellation, and cleanup still apply. This requires a local CLI upgrade and
works with existing Routers.

With CLI and Router 1.6.167 or newer, terminal Worker card excerpts retain up to
4 KiB of UTF-8 text. Excerpts containing standalone omission markers are shown
as escaped plain text with a separate explanation rather than interpreting
contextless Markdown fragments. Intact result Markdown is preserved. Upgrade
both peers for the larger preview; newer Routers also safely display older
CLI omission markers. Older or unknown Routers keep the legacy 1000-byte
head/tail summary, including after reconnect. The 32 KiB result and 64 KiB
continuation limits stay unchanged.

CLI 1.6.89 can compact/retry result continuations that launched no new workers.
Results remain retained until the coordinator execution succeeds. If its reply
still fails, bounded completed worker results appear as plain text alongside the
failure; no new wire capability is required. Abort/shutdown suppress this fallback.
It does not provide automatic recovery on a later request or guarantee delivery
across disconnects/restarts.

Router 1.6.117 and newer explicitly label standalone background-task notifications **Background task**. The status, originating thread name (or thread ID when no name is provided), and abbreviated task ID remain visible, while **View details** is collapsed by default and contains the rich Markdown result and optional output path. Failed tasks also show a short, literal failure summary outside the panel. This changes only the Router presentation: the CLI protocol, foreground replies, delegated-worker cards, and reply-to-thread routing remain unchanged.

## Prerequisites

Image uploads require the bot application's `im:resource` permission. Publish
permission changes in the Feishu developer console before retrying an upload.
Router 1.6.85 and newer render local and URL-based Markdown image references as
captions, with uploaded images in separate card image components. Code examples
and inline Feishu `img_` keys are preserved. Older CLIs remain compatible.
Router 1.6.89 also recognizes Markdown list and quote boundaries, so images
inside those containers are filtered while actual code examples stay unchanged.

- A server reachable by your local CLI clients, with outbound access to Feishu
- **Node.js** >= 18.0.0
- For public deployments, a **domain name** and TLS reverse proxy for client connections; internal deployments can use HTTP on a trusted network
- A **Feishu bot** with messaging permissions

## Installation

```bash
npm install -g @yu_robotics/remote-cli-router
```

## Quick Start

### 1. Configure

```bash
remote-cli-router config
```

You will be prompted for:
- Feishu App ID (required)
- Feishu App Secret (required)
- Feishu Encrypt Key (optional)
- Feishu Verification Token (optional)
- Server Port (default: 3000)

Configure the bot's **Long Connection** event mode with `im.message.receive_v1` and `card.action.trigger`. The Router opens the connection to Feishu; no inbound Feishu webhook URL is required. Encrypt Key and Verification Token are retained in the configuration wizard but are not used by the current long-connection handler.

### 2. Start the Server

```bash
remote-cli-router start
```

### 3. Deploy with PM2 (Production)

```bash
pm2 start remote-cli-router --name router -- start
```

### Docker Compose (Recommended for Shared Routers)

From the repository root, build the Router image and run the interactive setup once:

```bash
docker compose build
# Optional: copy .env.example to .env and set ROUTER_PORT first
mkdir -p router-data
docker compose run --rm router config setup
docker compose up -d
```

The `./router-data` bind mount stores Router data under the container's `/router-data` home directory (`/router-data/.remote-cli-router/`). On Linux, set `ROUTER_UID` and `ROUTER_GID` in `.env` to the output of `id -u` and `id -g`; they must match the directory owner. Set `ROUTER_PORT` before setup if port `3000` is unavailable; it must match the server port entered in the setup wizard. The Compose service uses `restart: always`, so Docker starts the Router again after unexpected exits and Docker daemon restarts; `docker compose down` still removes the container. Use `docker compose logs -f router` to inspect logs and `docker compose down` to stop the service. Run local clients directly on their host machines rather than in Docker so they can access project files and local AI CLI binaries.

From Router 1.6.184, startup accepts a stale PID record that points to the new
startup process itself, including PID 1 after Docker recreation. Startup failures
and shutdown attempt bounded cleanup of the current instance's PID record.
Abrupt termination can still leave a record; successful cleanup is not required
for this self-PID recovery. Run only one Router per storage directory. This does
not provide concurrent-start locking or identity checks for unrelated reused PIDs.

Clients automatically install a newer Router's exact published npm version when their tasks and queues are idle. Manual clients continue running the old version until their next start; clients launched with `--non-interactive` exit for their supervisor to restart. A rejected CLI protocol requires a restart after installation. Publish the matching CLI package when upgrading the Router.

## Commands

| Command | Description |
|---------|-------------|
| `remote-cli-router config` | Interactive configuration |
| `remote-cli-router config show` | View current configuration |
| `remote-cli-router config reset` | Reset to defaults |
| `remote-cli-router start` | Start the server |
| `remote-cli-router stop` | Stop the server |
| `remote-cli-router status` | Check server status |

In Feishu, `/skills` opens the command card and `/skills list` lists the active backend's skills. See the root [README](../../README.md) for the command and backend reference.

CLI 1.6.93 makes `/cd` to a different directory start fresh conversations for all backends in that thread, including inactive ones. Returning to the old directory does not restore its old conversations. Same-directory `/cd` and backend-only switches preserve context. Thread settings and native history files remain intact. The CLI enforces this behavior without a protocol change; upgrading only the Router does not change an older CLI's directory behavior.

From 1.6.168, `directoryCards` is an optional capability requiring `settingsCards` on both peers. Bare `/cd` becomes a directory-only browser; older peers retain text `/cd <path>`. Router reuses settings-card owner/device/delivered-card/revision binding, pending suppression, and exact-request confirmation. Child, Parent, roots, and refresh actions query the original CLI with opaque tokens; Router never reads the CLI filesystem. Only Use this directory applies a cwd change; Cancel closes locally. Navigation leaves context unchanged. The CLI checks policy, snapshot, directory/ancestor identity, busy/queue state, and shared mutation admission at Apply. Large lists use budget-driven paging and bounded scans with explicit omissions. Directory symlinks are omitted, and Parent can navigate above configured shortcuts. These checks are not an OS sandbox or complete protection from concurrent filesystem changes or bind mounts. Protocol version remains 1.

With CLI 1.6.84 or newer, `/status` also shows `Delegation: on/off (current thread)`.
The CLI reads this effective setting without initializing delegation or starting workers.

From CLI 1.6.209, new managed Git tasks automatically preserve ordinary external symbolic links without requiring a per-link whitelist. Git artifacts retain the original link text, while worker checkouts map external links to their original canonical targets so relative links do not change meaning after relocation. Target contents are never copied. Changes through a shared link affect the original target directly and are not captured, merged, reverted, or backed up by delegation artifacts. Concurrent workers may access the same shared target. Worktrees are not an OS sandbox, and these checks do not restrict arbitrary filesystem access by a full-permission backend. This is a local CLI change; the Router protocol remains unchanged. Repository-local links, including links replacing tracked directories, still retain their existing checkpoint behavior without traversing stale indexed children or changing the source index.

CLI 1.6.206 through 1.6.208 require explicit grants through the local setting `delegation.sharedSymlinks`. The setting remains supported for compatibility; ordinary external links on CLI 1.6.209 no longer need new entries. `remote-cli config set delegation.sharedSymlinks <json-array>` accepts the array below the `sharedSymlinks` key. Use your host's absolute canonical paths for `root` and `target`, and a Git-relative path with forward slashes for `path`:

```json
{
  "delegation": {
    "sharedSymlinks": [
      {
        "root": "/path/to/project",
        "path": "skills/shared-resource",
        "target": "/path/to/shared-resource"
      }
    ]
  }
}
```

Automatic discovery includes tracked and nonignored external link nodes in the outer repository, including links replacing tracked directories. Unrelated ignored links remain ignored. File and directory targets must exist and resolve to canonical locations; dangling links, cycles, external links inside nested repositories, Git administrative data, repository-root targets, managed worker storage, and targets overlapping the project root remain unsupported. At most 64 external bindings and 16 KiB of serialized target records are admitted; recorded link bindings are limited to 32 KiB so tasks retain readable recovery records. Discovery inspects link and target metadata without enumerating external directories or reading external file contents.

Existing explicit grants remain exact consistency checks for their repository, link path, and target. Wildcards and directory-prefix grants are not supported. Remove or repair stale entries when links move; malformed or unreadable policy still prevents new managed admission instead of reusing stale grants. Removing a grant on CLI 1.6.209 does not disable automatic admission of that ordinary external link. Each new managed Git task reads current settings without restarting the CLI or conversation, as introduced in CLI 1.6.208; CLI 1.6.207 needs a restart to reload grants. The example paths are placeholders. Windows JSON paths require escaped backslashes, native symlink privileges, and Git `core.symlinks=true`; no regular-file or junction fallback is created.

Running tasks and saved artifacts retain their recorded link bindings for execution and closeout; collection does not discover additional external links. A policy change cannot revoke access already held by an active process. Shared-target content remains live and outside artifact review and rollback. Changing or staging a shared link node holds the checkout for recovery. Automatic integration and cleanup retain their path and link checks; conservative cleanup can retain a mapped checkout when safe removal cannot be confirmed.

From CLI 1.6.121, new and existing threads without a saved delegation preference
default to on. Explicit `/delegation off` choices remain off across upgrades,
context resets, backend switches, and restarts; `/delegation on` re-enables it.
There is no historical thread migration or automatic worker launch. Upgrade
and restart the local CLI, not just the Router, to obtain the new default.
The Router protocol is unchanged, and older CLIs retain their existing default.

From CLI 1.6.118, `/status` shows DSH's official recharge and bonus wallet balances when available. Native official-account sign-in is required; API-key-only or custom-provider setup does not supply these wallets. Amounts retain their native decimal precision and currency; balances are not token usage or plan quota. The query does not create or change an ACP conversation. Its owned process uses the same log-upload and telemetry suppression as the DSH executor, is stopped after the query, and omits the balance section on failure or timeout. No other backend or Router protocol changes are required.
From CLI 1.6.120, Claude SDK `[claude-code:unrecognized_model]` diagnostics are omitted from Feishu streaming/results and Claude slash-command error details. CLI 1.6.124 also filters the `generate_session_title` source, including delegated Claude workers. Matching requires a bounded, standalone valid JSON record containing only a nonempty `model` string and a recognized `query_source` (`sdk` or `generate_session_title`); model names are not hard-coded. Unknown sources, additional payload fields, malformed records, actual API/authentication errors, exit status, and assistant reply text are retained. The persistent Claude process's raw stderr remains in local CLI logs; this presentation filter does not disable Claude Code telemetry or change the configured model, other backends, or the Router protocol.

Older CLIs keep their existing status output.

## Architecture

![Remote CLI architecture](../../docs/images/remote-cli-architecture.png)

## Nginx Reverse Proxy

```nginx
server {
    listen 443 ssl http2;
    server_name your-domain.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
    }

    location /ws {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "Upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 86400;
    }
}
```

## Health Check

```bash
curl https://your-domain.com/health
# {"status":"ok","timestamp":1234567890,"connections":0}
```

## Advanced Usage

From CLI 1.6.190, Kimi and OpenCode permission decisions use the standard nested ACP v1 response, so automatic or explicit approvals and cancellations can be interpreted correctly by the backend. Upgrade the local CLI; a Router-only upgrade does not apply this fix.

From CLI 1.6.203, Codex integration uses the native app-server handshake path that preserves its default User-Agent instead of adding a remote-cli identity to that header. Native Codex still determines the version, platform details, and inherited environment behavior; remote-cli does not replace the header or change global Codex configuration. This is app-server behavior, not a promise to match the interactive TUI. The native exemption was checked against Codex 0.166.0. Missing User-Agent metadata or an unexpected backend identity rewrite stops startup before a task is sent; upgrade native Codex if this check fails. Upgrade the local CLI; a Router-only upgrade does not apply this change.

From CLI 1.6.202, default automatic approval enables Kimi native Never Ask mode after creating or restoring a session and disables the OpenCode question tool for the managed process. Native mode setup must succeed before a Kimi task starts. Explicit manual approval retains interactive behavior. These policies do not prevent ordinary questions in assistant text, change other backends, or require a Router upgrade.

From CLI 1.6.175, opening or refreshing Kimi's `/model` list also refreshes the native OAuth-managed model catalog through Kimi's authenticated loopback server. Manual terminal refresh and repeated sign-in are not required. Kimi must expose the native model-refresh endpoint; account permissions and upstream availability still determine the returned choices. Failed or timed-out refreshes are reported rather than treated as a successful refresh of an old list. Upgrade the local CLI to use this behavior; the Router protocol is unchanged. Applying a discovered model to an idle Kimi thread reloads the native ACP process and resumes the same conversation binding, so its process-local catalog cannot reject the new alias.

From CLI and Router 1.6.176, the `/model` card includes a separate **Speed** section when the selected Codex model advertises native service tiers. Choose a native tier, explicit **Standard**, or **Follow native config**. Native names and descriptions are preserved; Fast is a processing tier, not an invented model ID, and availability and usage depend on the native backend and account. Speed is saved per thread/backend and applies to future delegated workers and native goal continuations. Model changes that conflict with a saved speed are refused until Follow native config is selected. Untouched threads keep native behavior without extra speed settings requests. Both peers must negotiate model speed settings; older peers, Kimi Highspeed model IDs, and OpenCode models/variants keep their existing paths. If a saved speed disappears, a recovery-only Speed section retains Follow native config. Older native protocols that cannot safely clear a saved conversation's tier require a Codex upgrade or `/clear` before that conversation resumes.

Use one Router for multiple trusted clients. Each client connects from the developer's machine, while the Router owns Feishu configuration, device bindings, routing, and thread switch state. Feishu thread buttons show automatic names such as `thread-2` as their sequence number, such as `2`, while callbacks retain the full internal name. Continuation cards repeat the thread and working-directory header of the original card. A thread can override its backend with `/backend <index> @`; `/backend <index>` changes the global backend and clears per-thread overrides.

Thread switch panels show `Reply from:` with the reply's full thread name and workspace. Under `Switch thread`, a check mark (`✓`) and primary button styling identify the destination of new top-level messages when the card is finalized or clicked. Selected buttons remain clickable. Switching updates only the clicked card; other historical cards retain their last displayed selection.

From Router 1.6.174, completed cards show thread-switch buttons and **+ New** directly, without a folding panel or an extra expand click. The reply-source caption remains visible, and thread selection keeps the existing routing and permission checks. Cards use a 180-tagged-node budget, including nested controls and reserved completion elements; size and table limits still apply. This presentation change requires a Router upgrade and does not change the CLI wire protocol. Previously sent cards are not automatically rewritten by an upgrade.

From Router 1.6.189, the selected thread for new top-level messages is stored per Feishu user and bound device, so Router restarts and device A→B→A switches restore it without resetting native sessions. A device with no saved selection keeps the existing default behavior. Replies to known cards remain independent of that selection; unknown or expired parent cards return an error instead of silently using selected/default. A confirmed deleted selection resets with a Feishu notice, and the failed message is never replayed. If a saved preference is corrupt, `/thread list` is a narrow read-only recovery path that refreshes selection controls from the bound CLI; arbitrary work still blocks. Continuation-card thread controls and replies retain the same provenance, and New Thread adoption requires a validated complete catalog. This requires only a Router upgrade and remains compatible with older CLIs over protocol v1.

From Router 1.6.218, saved card-to-thread associations let thread-switch buttons and replies to those cards survive a Router restart within their original seven-day lifetime. Retention is bounded to 10,000 cards overall and 2,000 per device, with older cards evicted first. Thread-switch clicks verify the destination against the connected device's current thread list. Requests rejected before persistence leave the saved selection unchanged. Once persistence starts, a timeout or connection loss requires confirmation of the final outcome instead of implying that the switch was cancelled. User and device ownership checks still apply, and invalidated, evicted, or expired cards require a fresh `/thread list`. Cards whose associations were lost before this upgrade cannot be recovered; generate a new card after upgrading to use restart recovery. After a restart, the success toast confirms a switch, while the old card's selection highlight may retain its last rendered state. This requires a Router upgrade and preserves protocol-v1 compatibility.

From CLI 1.6.172, Codex threads support native goals through `/goal` (status), `/goal <objective>` (start), `/goal pause`, `/goal resume`, and `/goal clear`. Start or resume only when the thread and queue are idle, with managed delegation explicitly disabled using `/delegation off`. This initial restriction does not disable Codex's native subagents. Optional `--budget <tokens>` on start or resume sets an explicit positive token budget; omitting it does not invent a budget. For example:

```text
/delegation off
/goal --budget 40000 Fix the failing tests and verify the public API stays compatible
/goal
/goal pause
/goal resume
/goal clear
```

Codex owns the persisted goal and automatic continuations; remote-cli keeps the execution card, approvals, and busy-state reservation across native turns. Status, pause, clear, and `/abort` remain available during work. Pause and clear stop current goal work; `/abort` pauses the goal, while clear removes the goal without clearing the conversation. After process loss, inspect with `/goal` and explicitly recover with `/goal resume`; status queries do not load or start the goal. Send attachments in an ordinary message before starting a goal. Use a Codex build exposing the native thread-goal APIs (verified with 0.163.0); unavailable APIs or disabled goals report an error. Other backends reject `/goal`. See [the native goal API](https://learn.chatgpt.com/docs/app-server#manage-a-thread-goal).

When a client thread is busy, the Router sends a confirmation card before accepting another message into its queue. `/queue` shows queue state, `/queue clear` discards queued messages, and `/abort` stops the active task and clears that thread's queue. Messages received while abort cleanup is in progress wait for the client backend to become safe before execution starts.

## Expert Usage

The recommended production layout is Docker Compose on an internal server with persistent `./router-data` storage:

```bash
git pull --ff-only
docker compose build --pull
docker compose up -d
docker compose logs --tail=100 router
```

Back up `./router-data` before upgrades and do not use `docker compose down -v` for routine updates. Restrict the Router port to the trusted network. When diagnosing routing issues, inspect `/health` and the Router logs before restarting clients.

From CLI 1.6.177, `/clear` and its `/new` alias reset the entire current
thread's conversation context: all direct backend session bindings and every
managed worker conversation, across backends and parallel worker lanes. The
working directory, files, Git artifacts, archived native transcripts, login,
backend/model/effort selections, delegation preference, and sandbox grants are
preserved. Other threads are unaffected. A later backend switch starts fresh
instead of restoring a pre-clear binding. Direct-backend shutdown must be
confirmed before clearing; managed-worker recovery follows the rules below.
Reset intent is saved
before any session binding changes. A persisted reset intent blocks old
conversations until clearing succeeds, including after a CLI restart. If
clearing fails, resolve the reported problem and retry `/clear` or `/new`.
Service shutdown waits for retained cleanup and reports unconfirmed native exits
before acknowledging completion.
Single-worker **Clear context** controls still reset only the selected worker.

From CLI 1.6.195, `/clear` and `/new` separate conversation recovery from
managed-worker cleanup. A fresh worker conversation generation excludes old
worker contexts and artifact obligations from subsequent turns. Old files,
artifacts, native history, and pending cleanup records remain available for
recovery; an uncertain worker is never treated as stopped or made reusable.
Worker cleanup may continue after cancellation without holding the conversation
open. Conflicting execution remains restricted while a worker may still write,
including when delegation is disabled. From CLI 1.6.196, historical, missing,
or unreadable worker metadata alone does not block ordinary chat, supported
native commands, or compaction. Existing conversations and conversations after
`/clear` or `/new` can continue without deleting recovery records. This does not
confirm that historical workers exited or make their lanes reusable: managed
worker storage, artifact integration, and cleanup retain their ownership checks.
Identified live workers and current-process workspace conflicts remain protected.
Direct-backend shutdown and durable reset storage must succeed before clearing
is acknowledged. Upgrade the local CLI; a Router-only upgrade does not enable
this recovery path.

From CLI 1.6.198, unreadable or incompatible individual worker records no longer
prevent fresh delegation. Those records and their native history are preserved
and excluded from reuse. While inventory is incomplete, every delegation uses a
fresh lane and historical reset/cleanup remains unavailable. Repairing the old
records and restarting the CLI restores reuse; new delegation needs neither.
Ownership and live-writer checks continue to apply. Attempts to delete the default thread are rejected before
worker cleanup, executor shutdown, or session-data deletion.

From CLI 1.6.197, historical dirty worker records without newer shutdown fields
no longer block fresh delegation. Native ownership locks and recorded live-worker
checks still apply. Old dirty lanes remain excluded from reuse; their metadata,
files, and native sessions are retained. No offline migration is required.
Cancellation during request admission sends one terminal response and releases
attachment claims. An unreadable thread-generation file marks that thread as
unavailable without failing other threads' results; execution on the affected
thread remains blocked until its recovery state is repaired.

Shutting down an active request reports cancellation once.
Unsupported native commands return their backend-specific error even while
worker recovery is pending. Commands that execute backend work still honor
the worker shutdown and workspace checks.

## Session Resume

CLI 1.6.164 supports confirmed Pi native session connections and read-only Pi/Codex/Claude Code discovery. Adopted Pi history reloads before every remote turn; `/session detach` preserves it and `/session release` is removed. Foreground Pi `/new` and `/clear` also preserve old history and start independent IDs; new default names use native session IDs and persisted names are not overwritten on reopen. Worker/metadata cleanup is unchanged. Resume drafts keep ordinary messages in the current conversation until confirmation succeeds. Use only one side at a time. Local Pi windows may stay open but must use native `/resume` before their next local turn; automatic local refresh and writer locking are not provided. Existing Router command/response envelopes support the text workflow without a new wire capability. See the [session resume specification](../../SESSION_RESUME_SPEC.md).

From CLI 1.6.165, Pi connection and detach confirmations exclude simultaneous settings/context mutations and reject queued work, active delegated tasks, and automatic updates. One daemon reserves a selected Pi file before startup; successful connection/detach requires pointer persistence. Failed writes keep the previous association. Uncertain process cleanup keeps the selected file reserved; confirm Pi has exited before restarting the client to clear that quarantine. Discovery respects `PI_CODING_AGENT_DIR`, and Pi local reopen commands quote file paths. These guards do not lock unmanaged terminals or other CLI instances. Claude Code and Codex catalogs remain read-only; their executor, settings, and history behavior is unchanged.

## Documentation

For full documentation, see the [project README](https://github.com/Yu-Robotics/remote-cli#readme).

## Upgrade compatibility

Router 1.6.185 retains protocol-v1 compatibility with existing CLIs, including
legacy registration and response formats. Task output must belong to the
connected device's bound user; binding requests and heartbeats remain available
before binding. Device binding changes are serialized and persistence failures
are reported rather than acknowledged as saved. Existing binding records keep
their JSON format. Malformed binding files are preserved and stop initialization
instead of being replaced with empty records. If a file replacement succeeds but
its durability cannot be confirmed, binding reads and writes stop until the
storage issue is resolved and the Router restarts to reconcile the saved file.

The ACP permission-error and Codex turn-start cleanup fixes are CLI-side changes:
upgrade the CLI to receive them. Older CLIs can continue using the updated Router
while retaining their previous local behavior. Legacy credentialless device
identification keeps its existing trust limitations; this release does not
require every older CLI to enroll a signed device key.

If Codex cannot confirm that its previous process stopped, the thread stays busy
and does not start queued work. Retry `/abort` to confirm termination and release
the thread. An unsuccessful retry reports the uncertainty and keeps the thread
blocked; it does not replay the failed prompt.

From Router 1.6.187, binding files must have a supported version and valid record
structure before they are loaded or migrated. Invalid files are preserved
without replacement, and the rejected store instance blocks reads and writes.
Correct or restore the file before restarting the Router. Valid version-1 files
and versionless single-device files, including empty legacy collections, remain
supported. The binding schema and protocol-v1 flow for existing CLIs are unchanged.

## Publishing

Every main push and pull request targeting main builds and tests both packages
on native GitHub-hosted Linux, macOS, and Windows runners with Node.js 24.
A failed platform does not cancel the others, and all three must pass before the
Linux publishing job can run. These checks do not exercise real AI provider
sessions or every supported Node.js version.

Windows filesystem operations use native paths. POSIX permission bits do not
establish Windows ACL privacy; keep Router and client data in a user-protected
directory. Symbolic-link, regular-file, and canonical-path checks remain
applicable on every platform. Platform-specific process and mount features
retain their documented limits.

Both packages are released together automatically when a push to GitHub `main`
increases the root package version. The GitHub Actions workflow `npm-publish.yml`
uses npm Trusted Publishing instead of a stored npm token. Configure each package's trusted publisher for `Yu-Robotics/remote-cli`,
workflow `npm-publish.yml`, no environment, and direct publishing. Normal releases
need no manual button or Git tag; manual triggering remains available for recovery. It builds,
tests, and checks both packages before publishing; a partial release can be
retried from the original run only when already published content matches.
Confirmation requests fresh registry metadata with up to ten minutes of polling
delays for npm publish-time scanning, without repeating the upload; registry
request time is additional.
See the [release setup and recovery instructions](../../README.md#publishing-with-github-actions).

## License

MIT

## Changelog

See the project [CHANGELOG.md](../../CHANGELOG.md) for release notes and user-visible changes.

## Approval Cards

When supported by the connected CLI, Codex and Claude Code permission requests appear as standalone cards with Allow once, Deny, and (for explicit directory grants) Always allow buttons. Buttons use the same column layout as thread-switch controls. Each button targets the original user, device, thread, and request. The card shows success only after the CLI confirms the decision. Completed requests cannot be approved again, and pending approvals receive fresh cards after reconnecting. After a Router crash, buttons on old cards may remain visible but are rejected as expired. Both CLI and Router must be upgraded to use this feature; unsupported peers and failed card delivery retain text approvals.

When the Router reports that an approval card could not be delivered, CLI 1.6.88 and newer show the requested action in a code block above the text reply instructions. This also applies to delegated worker approval requests, which never offer persistent grants.

Restricted Claude Code threads use the same approval card flow, titled Permission request, for outside writes, protected files, read-only-mode edits, and commands outside their native sandbox. Ordinary workspace and explicitly authorized directory edits in workspace-write mode do not create approval cards, unless a native ask rule requires one. If card creation fails, Claude accepts text replies without starting a new model turn; completed or expired requests cannot be approved later. The CLI enforces file boundaries before native allow rules; native deny and ask rules still apply. Sandboxed command networking is enabled by default, subject to native domain denials and administrator-managed restrictions; `/sandbox network off` disables it without changing the approval card flow. Missing sandbox dependencies stop execution on the CLI; the Router cannot override that startup failure. See [Claude sandbox configuration](../../README.md#optional-claude-code-sandbox).

## Retrieve Output Files

From Router 1.6.344, only the last card of a completed reply reserves room for Files. Attachments that arrive during a long task no longer cause earlier tool records to be sent again. File actions, queue confirmation and thread controls stay on the cards that display them.

From Router 1.6.229, the Files panel opens expanded by default with a clear heading and total file count. It appears below the answer and above completion details and thread controls, including long replies, late offers, pagination, restart recovery, and thread-selection refreshes. Get file, progress, retry, and disabled approval hints stay compact in the same card; all selected attachments remain reachable. Retrieval remains manual and retains the existing ownership, authorization, capacity, and expiry checks.

Router 1.6.229 serializes automatic file approval, manual key enrollment, and device unbinding across managers sharing one store. Completed revocation and newer manual key replacement cannot be overwritten by a stale approval callback. Existing ownership and authentication checks remain enforced.

CLI 1.6.229 rotates bounded failed-worker cleanup attempts so persistently held candidates do not prevent later eligible checkouts from being considered. Ownership, stopped-worker and recovery protections still determine whether removal is allowed; CLI 1.6.322 supersedes the credential-filename veto for proven disposable failed checkouts.

From CLI and Router 1.6.227, new attachments use a compact Files panel inside the original assistant execution card, with four rows per page when space allows. All selections remain reachable through pagination. Retrieval starts only on a manual Get file click; transfer state and valid retries update that same card. The Router binds controls to the actual final card in a long reply and privately journals the complete body and owner/device/thread boundary for late offers and restart recovery (100 parents, 8 MiB total). Hint-only parents expire 24 hours after admission. A parent with verified owned references is retained through their latest fixed snapshot expiry, measured from capture; clicks and restarts never renew that expiry. Recovery checks durable source/reference ownership, and only a matching unpublished pending binding may move to a recovery card. Orphaned references with a missing parent journal stay held rather than being attached to a replacement card. Capacity pressure evicts dormant reply bodies without verified file references first. If the complete body or binding cannot be recovered safely, controls remain held; no replacement standalone file card is created. Existing published standalone cards and transfer receipts remain usable without retargeting. Unknown send outcomes never trigger blind replay.

A negotiated display-only hint can show a grey unavailable control when file retrieval is disabled, approval is pending, or the CLI lacks file support. Hints contain sanitized basenames only, do not prove file existence, and never authorize file reads. The CLI does not snapshot candidate files while file capability is disabled. Approved offline references can still queue or use a verified Router copy. Preparation failures stay quiet rather than producing standalone count-only alerts; an unprepared attachment remains unavailable rather than being marked delivered. Internal diagnostics contain bounded reason codes and hashed request/path correlations, without filenames, paths, contents, or raw errors.

Prepare intended deliverables in a visible path within the current approved workspace, such as `output/report.csv`, or an already explicitly authorized export root. Continue using the exact Markdown title `attachment`. Hidden directories, application state, and unapproved temporary locations retain their existing guards; do not copy protected files elsewhere to bypass them. Ordinary citations and private worker discoveries remain silent.

From CLI 1.6.226, a newly offered attachment requires a trusted assistant link with the exact Markdown title `attachment`, for example `[Report](./report.md "attachment")`. Ordinary untitled source citations, line-position links, tools, thinking, stderr, web links, and code examples create neither Get file offers nor unavailable notices. Attachments select whole files without fragments or line positions; source files can be deliberate attachments too. Capability-enabled coordinator requests receive this syntax as per-request guidance, including continuations, without modifying saved settings. Worker links remain private snapshots even when marked; only explicit coordinator selection promotes an authorized snapshot or verified export after reclamation. Existing published cards and receipts retain their permissions, transfer behavior, and expiry. In CLI 1.6.226, missing or denied deliberate attachments could still produce bounded notices; 1.6.227 suppresses these preparation alerts. Upgrade the CLI to activate selection; the existing Router capability and text/image presentation remain unchanged.

Worker file links are captured as private snapshots before temporary workspaces are reclaimed. Worker output does not directly create file cards or export-failure notices. A file becomes visible only when the coordinator explicitly selects it in its reply; selection uses the existing snapshot or a verified export instead of rereading a removed worker path. Unselected worker snapshots stay hidden across timers, reconnects and restarts, and retain the same quotas and expiry. Preparation failures now remain quiet; unavailable attachment hints do not claim delivery. Previously published receipts remain usable so existing file cards are not withdrawn. New worker receipts use a private filename format that older clients do not load; a hidden snapshot does not become public merely by downgrading the CLI.

From CLI and Router 1.6.224, existing initialized devices automatically request file-key approval over a supported HTTPS connection when Router files are enabled. Feishu sends the existing bound owner one approval card; no terminal enrollment command or copied binding code is needed. Devices that already authenticate with an approved key do not show another card. Preparing a local key alone does not approve it. Text operation remains available while approval is pending; successful approval reconnects the CLI with its saved key.

CLI `files.autoEnroll` defaults to `true`; set it to `false` to suppress automatic enrollment requests. This is separate from Router `files.enabled` and does not revoke an already approved identity. New `init --without-files` setups persist this opt-out; older releases did not record that choice. Explicit `remote-cli files enable` remains available for manual approval or recovery. Automatic requests expire after 24 hours. Expired requests, uncertain card delivery, or admission limits remain held instead of creating replacement cards; use the manual enrollment command for recovery.

Router 1.6.224 presents file entries and transfer tasks with colored status headers, prominent filenames, compact file metadata, and primary Get file or Retry actions. Expiry times use a readable absolute UTC format. Completed transfers show a delivery confirmation; uncertain sends remain clearly marked and are never retried automatically. This changes presentation only; retrieval still requires the existing button click and device authorization.

With CLI and Router 1.6.223, plain `remote-cli init` requests device binding and file-key approval together by default:

```bash
remote-cli init --server https://router.example.com
```

Send the printed `/bind CODE` to the Feishu bot once, then run `remote-cli start`. That approval binds the device and approves its public key together; no separate `remote-cli files enable` step is needed. The private key stays on the CLI machine. Files become available after the authenticated connection negotiates the supported capabilities; output retrieval also requires a compatible native helper.

**Multiple Linux users on one host.** From CLI 1.6.345, each Linux user with a distinct UID and home directory can run `remote-cli init` and approve their own binding code. New device IDs use the machine identity and the effective UID. Both CLIs can connect to one Router and bind to the same or different Feishu accounts. Use `/device alias <device-id> <alias>` to distinguish identical hostnames. Keep each user's `~/.remote-cli` private and separate.

Upgrades and `init --force` preserve the saved Linux device ID. If two old profiles share an ID, leave the working device bound. Once the second user's tasks have finished, stop that user's CLI and move their entire `~/.remote-cli` directory to a private backup. Run `remote-cli init` as the second user and verify the ID differs before approving the new code. The new profile starts without the old threads, keys or schedules. Rotating a key alone cannot separate the devices.

Default enrollment requires HTTPS (loopback HTTP is permitted for development), an upgraded Router, and enabled Router file transfers. Unsupported enrollment, insecure URLs, redirects, and failed requests stop initialization without a silent legacy fallback. Retry with the same key; `init --force` does not rotate it. `--with-files` remains a compatible alias for the default. For text-only setup on an older Router or non-loopback HTTP, explicitly use `remote-cli init --server http://router.example.com:3000 --without-files`. This skips key enrollment; it does not delete or revoke an existing identity. `--with-files` and `--without-files` cannot be combined. Existing devices can still use `remote-cli files enable`; explicit key replacement uses `remote-cli files enable --rotate` and a new owner approval.

CLI and Router 1.6.221 add explicit local Markdown link retrieval using immutable 20 MiB snapshots with a fixed 24-hour expiry. A stable file entry opens a separate transfer task card, followed by a native Feishu file message. Progress, safe retries, offline waiting, original-device ownership, restart receipts, and unknown-send handling are independent of the assistant reply and model task. Approved device enrollment and HTTPS are required; Router `files.enabled` also gates retrieval. CLI `outputFiles.allowedRoots` adds specific export roots, and `outputFiles.maxBytes` can lower the limit. Existing 16 MiB delegated exports and incoming attachments retain their contracts. See [Retrieve Output Files](../../README.md#retrieve-output-files) for permissions, limits, proxy configuration, and failure behavior.

## Interactive device picker

Send `/device` or `/device list` to open a Device settings card on desktop or mobile Feishu. From Router 1.6.319, it shows the current device and selected mark, existing names, stable ID suffixes, full ID details and online/offline status without separate Switch buttons. Use **Manage threads** or `/thread` to select a device and thread together. **Refresh**, **Next** and **Previous** browse five devices per page without changing selection. A disconnected selected device does not prevent opening the list.

Device-list controls expire after one hour or a Router restart; changed ownership, revocation or an external device/thread selection requires reopening `/device`. Unknown or expired old controls cannot grant a new target. Slow updates acknowledge pending work; unconfirmed card updates require checking a fresh `/device` card. Card creation failure retains the text list and `/thread` guidance.

Typed `/device <index|id>` and `/device switch <index|id>` remain compatibility fallbacks, including selection of offline devices. **Devices / Threads** opens the unified manager. This Router-only UI change requires no CLI upgrade, changes no authentication or storage schema, and does not migrate tasks, files or sessions. Switching preserves original reply routes.

**Upgrade the Router to 1.6.348 before using `/unbind`.** Older Routers immediately remove every binding for your account, even for `/unbind 2`. The updated Router removes the bulk action and rejects arguments to `/unbind`. Open `/unbind` or **Devices / Your devices / Unbind one device** in `/skills` to choose a device by name. You can also use `/device unbind 2` for device number 2 or supply its full ID. Check the device name and confirm within five minutes. Unbinding stops that device's scheduled tasks. Rebinding does not resume them. Other devices keep their bindings and schedules.

## Unified devices and threads

From CLI 1.6.327, a file rejected for exceeding the configured size limit is reported as unavailable without blocking the next ordinary message. Explicit references to the failed file still fail; other transfer failures retain their existing behavior.

Use `/thread`, `/thread list`, or **Manage threads** to open the Router manager, including when the selected device is offline. Browse five devices or ten threads per page. Devices with 11–20 threads use a second manager detail page. Reply cards show up to twenty thread buttons for the current device, including the default thread; when an expanded device does not fit alongside them, the same card shows that device and Collapse restores the original buttons. Unknown, stale and unavailable inventories never mean an empty device. Refresh only queries status; it does not start a model task.

With CLI and Router 1.6.349 or later, a small gray line above each expanded device's buttons lists **Running** and **Waiting** threads. Waiting takes priority for a pending question, approval, or queue confirmation, including requests from delegated workers. Idle threads are omitted. The line disappears when all threads are idle. The time is the Router's last observation in UTC. Long lists show how many more threads are active.

Only the newest reply with thread buttons in the chat receives automatic activity updates while its controls are live. Each task still updates its own progress. Older replies keep their snapshots until you use their controls. Open **Manage threads** or `/thread` and choose **Refresh** for a fresh view, especially after a restart. Missing activity on older clients or an offline device does not establish that it is idle.

From Router 1.6.321, ordinary reply cards keep thread-selection buttons and **+ New**, with one **Manage threads** entry at the bottom. Per-device refresh and management controls remain in `/thread`; collapsed, offline and overflow navigation stay available.

With one or two online devices, reply cards and the manager expand each device's thread group and its own **+ New** control. At three or more online devices, the source/current group stays expanded and other devices offer **Expand**. **Offline devices (N)** opens a separate list. Expand, Refresh and pagination change only the view, never the active device/thread. Long results and file controls take priority: remote details may move behind Expand or **Manage threads**. A remote **+ New** verifies that device's live inventory and selects its created thread only if no newer selection superseded the request.

From 1.6.318, expanded groups use the same compact layout on reply cards and in `/thread`: up to three auto-width buttons per row, numbered threads in numeric order, workspace/backend labels, and **+ New** beside the threads. Related navigation and management controls share rows. Overviews retain online, offline, loading, stale and unknown status; device details retain the inventory receipt time. If explicit expansions exceed the card budget, open that device's details to browse all its threads.

Slow controls acknowledge pending verification before reporting the outcome. If the Router saves a selection but cannot refresh the original card, it tries to open a fresh thread list automatically. Check **Send next to** there or use `/thread` if delivery fails. Earlier checkmarks can reflect a previous selection. Avoid repeating a saved action. Long multibyte results split within complete UTF-8 card limits while retaining source controls and file access.

Selecting a thread saves its device and exact thread together for future top-level messages. Replying to an existing result still addresses its original device/thread, even after switching devices. Expired or revoked origins fail explicitly. Each online device keeps its own tasks, schedules, files, sessions and 20-thread limit (including the default thread, from CLI and Router 1.6.325). Scheduled results from several devices can arrive independently in the same chat without changing selection.

Device details offer **Edit alias**, **Clear alias**, **+ New**, and per-thread **Manage** controls. Use `/device alias <selector> <alias>` or `/device alias-clear <selector>` with a full device ID or the stable suffix displayed in device details. Aliases contain 1–48 plain characters. They do not rename the OS host or a thread. Legacy `/device <index>` selection remains supported. Clear/delete confirmations retain CLI ownership and history checks; older peers use explicit CLI commands when safe manager deletion is unavailable. Scoped command menus apply only to their original device. The **+ New** button creates and selects a thread; typing `/thread new <name>`, including in a quoted reply or scoped menu, creates a thread without changing selection. Reply to its result card to continue there.

From Router 1.6.346, ordinary thread buttons on new manager and reply cards can work for up to seven days, including after a Router restart. Each switch verifies the card, binding and exact thread on the connected device. The optional `thread-selection-cards.json` file retains only selection metadata for up to 2,000 cards per user and 10,000 overall within a 32 MiB limit. Older manager and remote-device buttons, evicted entries and unavailable recovery data may require a fresh `/thread` list. Manager navigation, **+ New** on managed device rows and management confirmations still expire within one hour or on restart. Original reply controls keep their existing source checks.

Quota and banked-reset notices are separate observations from each reporting device, labeled **Received at**. Different devices may refer to the same provider account; reports are not deduplicated and balances must not be added together. Notices do not issue, activate or use reset credits. Tips retain one user-level subscription and seen history; upgrade notices remain per device.

Existing devices need no rebind or mandatory CLI upgrade. Display aliases and catalog snapshots are optional sidecars beside `bindings.json`; binding/card formats remain version 1. From Router 1.6.320, shutdown waits for pending device and thread metadata saves; save failures are reported instead of claiming successful shutdown. Before a binary downgrade, stop the Router and retain the derived `output-files/state.json` and `inline-file-cards/parents.json` caches outside their active paths if they contain duplicate message IDs from different devices. Keep source artifacts; retained download and inline controls are not guaranteed on the older binary. Never overwrite newer ownership/key state with an old binding backup.
