# @yu_robotics/remote-cli

Remote control Claude Code, AGY CLI, Codex CLI, OpenCode CLI, Kimi Code CLI, ZCode, or Pi from anywhere using your mobile phone through Feishu (Lark) messaging.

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

![Remote CLI architecture](../../docs/images/remote-cli-architecture.png)

From CLI 1.6.314, Linux service commands accept systemd output that omits empty stop-command lists, avoiding false shutdown-policy errors on generated units. Custom stop commands and incompatible signal or timeout settings still block the operation. Update the CLI to receive this fix; a Router-only update does not activate it.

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

## Features

- **Remote Control**: Control your local development environment from anywhere via mobile
- **Access Controls**: Protected system directories and user-device binding
- **Mobile-Optimized**: Simplified commands and rich text formatting for Feishu
- **Illustrated Tips**: Browse Router-owned tutorials with `/tips`; copyable examples appear directly below usage instructions, with only Next, Mastered, and Settings controls. See [Illustrated Tips](../../README.md#illustrated-tips).
- **Readable Code Changes**: Edit operations show collapsible, line-aware diff previews inside the existing progress card
- **Multi-Backend Support**: Supports Claude Code, AGY CLI (Antigravity), Codex CLI (OpenAI), OpenCode CLI, Kimi Code CLI, ZCode, and Pi
- **Image Input and Output**: Forward Feishu images to supported backends and return Codex native image output. All backends can return local images through file paths or Markdown image links; files must be inside an allowed directory and no larger than 2 MiB. AGY ACP forwards image input; support depends on the selected native model.
- **Multi-session (Threads)**: Create independent chat threads to parallelize tasks
- **Persistent Process**: Long-running AI process with bidirectional streaming
- **Automatic Updates**: Install the newer Router's exact version when idle. Manual clients keep running and use the update on their next start; supervised non-interactive clients exit for an immediate restart.
- **Task Recovery**: With a compatible Router, running tasks resume output on a usable surviving card or a new card with an output-gap notice. Recovery retries use bounded backoff; disconnected output is not buffered or replayed, even after recovery is paused.

Router 1.6.117 and newer explicitly label standalone background-task notifications **Background task**. The status, originating thread name (or thread ID when no name is provided), and abbreviated task ID remain visible, while **View details** is collapsed by default and contains the rich Markdown result and optional output path. Failed tasks also show a short, literal failure summary outside the panel. This changes only the Router presentation: the CLI protocol, foreground replies, delegated-worker cards, and reply-to-thread routing remain unchanged.

## Public Activity

From Router 1.6.158, completion pagination keeps the final body item (or complete worker group) with the completion note, optional model metadata and thread controls when they fit together. This avoids preventable footer-only continuations, including replies without model metadata. Indivisible oversized groups still split according to node, size and table limits; thread-button refreshes preserve the final body. This does not change streaming completion timing or the wire protocol.

Router 1.6.348 keeps the usual response card limits. When Feishu rejects a page with `230099` and `ErrCode 200800`, the Router first tries to split that page. If needed, it removes duplicate diff coloring while keeping the copyable preview, then simplifies the formatting. If earlier details still fail, it tries to send the final answer on a separate card with a notice about the omitted details.

From CLI 1.6.153, Codex shell calls no longer lose their label when native command actions are absent or unknown. Native reads, searches, and directory listings remain preferred. Other calls use fixed operation labels such as `Run npm command` or `Run Git command` for simple allowlisted programs, and `Run shell command` for compound or unrecognized commands. These are deterministic operation labels, not model-authored purpose summaries: installed Codex 0.160.0 command items have no per-call description field. Arguments, full paths, output, and execution-wide reasoning are never copied into these fallback labels. Late native action metadata can enrich a pending row before its first result; repeated results retain one row. Existing description fields, heading limits, and card-node counts are unchanged; upgrade the CLI, with no new Router capability required.

Router 1.6.145 combines each foreground tool call and its matching result into one collapsed row, retaining input, output, and diff previews. Independent calls, workers, and approvals remain separate. This uses the existing CLI protocol; the client does not need a new capability. See [Code Change Previews](../../README.md#code-change-previews).

Router 1.6.146 gives Bash and other foreground tools one compact heading with a gray success dot, pending hourglass, or gray failure cross, plus the tool name and an optional public description or file basename. Full tool IDs and explicit status labels remain inside the expanded details. Raw commands are not fallback headings; the existing CLI protocol is unchanged.

CLI and Router 1.6.147 preserve ACP call/update titles and explicit AGY/Pi parameter descriptions or titles as optional tool-use metadata. Meaningful call labels take precedence over file basenames, without copying execution-wide activity into tool headings or generating missing summaries. Terminal-only titles never synthesize calls; results update status/output and preserve the existing label. Labels remain literal and bounded inside the existing heading and add no card nodes. Upgrade both peers to show newly forwarded labels; older peers retain their existing tool data and presentation.

From Router 1.6.148, the status symbol is always a dot (`•`): green for success, blue while awaiting a result, and red for failure. This replaces the pending hourglass and failure cross without changing per-call labels, expanded status text, asynchronous in-place updates, or card-node counts. The color change alone does not require a CLI protocol update.

CLI and Router 1.6.144 add optional `activityProgress` snapshots. Public text,
explicit Codex commentary and public summaries, plan steps, and safe tool labels
remain separate from answers and raw thinking. The latest main card shows a
mutable tail row; each worker shows its activity below its identity. Input and
terminal states take precedence. Snapshots are bounded to 240 Unicode code points,
coalesced at 2.5 seconds, and do not extend liveness deadlines or bypass worker
result barriers. Worker activity also requires `delegationProgress`. Older peers
keep their existing behavior; no percentage, model call, or prompt is added. See
[Public Activity](../../README.md#public-activity) for provider coverage limits.

### Background Task Notifications

From CLI and Router 1.6.228, standalone native background-task terminal cards are retired. The CLI no longer publishes Claude Code hook or Codex callback completions as `task_notification` frames, including with legacy notification settings or explicit enable calls. The Router quietly discards these frames from older clients without creating cards, text fallbacks, or new reply associations. Existing main replies and their thread routing continue normally; no new setting or migration is required.

Native background work and internal completion processing continue. Codex still consumes and deduplicates terminal items so late background output does not enter another turn. Authorization and waiting-for-input prompts, device/file approval, maintenance cards, managed worker progress and closeout, and inline attachment retrieval retain their existing behavior. This change does not delete native history, task results, or previously published messages.

## Maintenance Notices

From CLI and Router 1.6.127, upgrade notices use concise Chinese summaries from `RELEASE_NOTES_ZH.md`, with one short title and bounded user-visible changes per release. `CHANGELOG.md` remains the English technical record. The CLI build requires matching current-version entries in both documents and bundles both, without online translation or model calls. New Routers show summaries directly and collapse technical details. Earlier maintenance-capable Routers show the summary in their existing collapsed panels; new Routers keep older CLI notes collapsed when no technical-details field is present. Cumulative ranges, silent first adoption, delivery acknowledgements, and protocol version 1 are unchanged.

From CLI and Router 1.6.128, upgrade cards group changes by stable feature tags across each device's full pending version range, not just the current detail page. Exact duplicate items are removed within a feature; distinct changes remain available in paged version records. Feature tags are stripped from display Markdown and never shown to users. The overview is bounded to 6 KiB, six features, and 12 items, with explicit omission counts; all bundled summaries and technical records remain in collapsed version details. Older metadata or insufficient overview space falls back to the existing per-version display. The optional overview preserves protocol version 1 and old-peer behavior, without model calls or changes to first adoption, notification progress, or acknowledgements.

CLI and Router 1.6.134 consolidate the available 1.6.90-1.6.133 release records and confirmed source history into one stage summary. Upgrade notices for devices with an existing notification baseline show that complete summary, not an exact per-device subset; some changes may have been delivered before. The old version sections in this range are no longer bundled or available through package-backed detail paging, but remain in Git history. Earlier changelog records are unchanged, first adoption stays silent, and subsequent releases resume normal incremental entries. From 1.6.134, each release may contain one to six summary bullets within the unchanged 2 KiB budget. This release changes release documents, package versions, and summary validation only; backend execution and Router behavior are unchanged.

From CLI and Router 1.6.123, the first feature-enabled start records a silent version baseline, without sending historical changelogs. Later successful newer starts deliver cumulative bundled release notes, including skipped/offline upgrades, in standalone cards with collapsed Markdown and View more. Downgrades keep the notification baseline; old Routers leave notices pending without changing normal messaging.

Startup and hourly Codex-only status inspection runs independently of user threads and other backends. It uses native file-backed ChatGPT tokens ephemerally, never refreshes/writes credentials, and never creates a thread or sends a prompt. Keyring-only or expired login and unavailable APIs are not treated as zero usage. Reminders require two zero-usage samples 58-62 minutes apart, each with approximately seven days remaining, and a reset deadline that advances with elapsed time (two-minute tolerances). This is a notification heuristic, not a confirmed provider activation or reset policy. Account observations remain in memory; acknowledged delivery suppression is persisted as described below. Reminders carry a backend identifier for backend-specific copy; Codex explains possible reset-countdown drift and tells the user to send a normal task to start the next usage window, without verification steps. Cards show 100% weekly availability at the qualifying checks, not a live balance or a guarantee about when a usage window starts. New reminder cards have no buttons; legacy Dismiss callbacks never send requests. No Send Hi button or automatic activation is offered.

From Router 1.6.125, quota reminder cards use the title **🎯 Codex Reset** and summary **Weekly quota reset: 100%**, without the sampling-disclaimer footer. From Router 1.6.126, new quota cards have no buttons; validated legacy Dismiss callbacks remain passive. Normal-task guidance and inspection criteria are unchanged.

From CLI 1.6.126, acknowledged quota-reminder suppression survives upgrades and restarts in a private local ledger under `~/.remote-cli/subscription-reminders/`, scoped to the Router and device. It stores only hashed account/bucket fingerprints, not tokens, raw account identifiers, credential metadata, reset timestamps, or quota observations. Credential refreshes do not clear suppression; only a valid non-candidate observation rearms that account. Missing/failed probes retain suppression. Sampling baselines remain in memory. Accepted acknowledgement writes finish before graceful shutdown; corrupt, unsafe, or unavailable storage pauses quota inspection and reminder delivery without erasing the ledger or affecting normal messaging.

Deduplication is not exactly once: a crash between card delivery and local acknowledgement persistence can still produce a duplicate. Earlier clients retain process-only suppression, and their delivery history cannot be recovered on first adoption of the ledger; one additional qualifying reminder is possible. The Router presentation change alone does not give an older CLI restart-safe suppression.

From CLI and Router 1.6.150, the same startup/hourly status read also checks native `rateLimitResetCredits.availableCount`. A **Codex Banked Reset** card is sent only when the current valid count exceeds the previous valid count for the same account. The first sample, account switches, and service restarts establish silent in-memory baselines. Equal counts and decreases do not create notices; decreases update the baseline (for example, 5 → 3 is silent, then 3 → 4 notifies). Missing or invalid counts are unknown, not zero, and retain the last valid count for that account. Credit details may be absent or capped and are not used to infer the count. Pending increases are replaced by newer increases and canceled after an observed decrease or account switch; ACKs stop retries for that event only, never suppress later growth. Banked delivery receipts stay in Router memory until notice expiry, bounded to 1,000 including in-flight creations. Lost-ACK retries after a CLI reconnect acknowledge the existing card after revalidating ownership instead of creating a duplicate; socket/action bindings remain invalidated. Router restarts or ambiguous creation outcomes can still duplicate delivery. Delivery is best effort, and the card shows the previous/current counts and increase at the latest check, not a live balance. The additive `bankedResetReminder` capability requires both peers to opt in, so older Routers never render the new notice as a weekly reset. The existing `maintenance.subscriptionInspection` setting controls both quota notices. No extra status request, model prompt, automatic reset-credit consumption, or expiry notice is added.

Token handoff uses an experimental, unstable app-server login API that OpenAI may change or remove. Unsupported versions make inspection unavailable without affecting messaging or falling back to a model request. Reverify this API when updating the supported Codex version.

Both features default to enabled. Set `maintenance.updateNotice` or `maintenance.subscriptionInspection` to `false` using `remote-cli config set` and restart to opt out. See [Maintenance Notices](../../README.md#maintenance-notices) for delivery, privacy, retention, and compatibility limits.

## Prerequisites

- **Node.js** >= 18.0.0
- **Claude Code CLI**, **AGY CLI**, **Codex CLI**, **OpenCode CLI**, **Kimi Code CLI**, **ZCode**, or **Pi** installed and configured
- Access to a Feishu (Lark) bot connected to a [remote-cli-router](https://www.npmjs.com/package/@yu_robotics/remote-cli-router) server

The client is normally installed and run directly on the developer's machine rather than in Docker, so it can access local project directories and the installed AI CLI binaries. Docker is recommended for the shared Router server instead.

## Installation

Claude tool-result content blocks are normalized to text; embedded media and unknown payloads are not scanned for local files. Local image detection and forwarding are best-effort: failures do not fail the task or terminate the CLI. Web-result excerpts remain excluded from local-file scanning.

From CLI and Router 1.6.328, incoming Feishu images are labeled from their PNG, JPEG, GIF, WebP, TIFF, BMP, or ICO signatures without transcoding. AGY and shared ACP executors also correct stale MIME labels from older Routers before dispatch. Empty, malformed base64, or unrecognized ACP image input is rejected; the Router rejects the whole message if any image cannot be downloaded or recognized, so text is never submitted alone after an image failure. Signature recognition is not full decoding, and native model format, capability, and size limits still apply. Output images keep their separate strict MIME matching and 2 MiB limit.

CLI and Router 1.6.173 add direct forwarding for recognized successful Codex native image results, MCP image blocks, and dynamic-tool inline images. These images do not require a Markdown link. Native saved-file references use the same local directory policy as Markdown images. Structured extraction does not traverse arbitrary JSON path fields or publish image-view events, and remote URLs are not fetched. Ordinary tool-result text retains local-path detection; shell tools that return only text still need a local path or Markdown image link.

Each reply accepts up to 32 image candidates and displays up to 8 distinct images, with a 2 MiB decoded limit per image. Supported raster formats are checked from their bytes. Local files must pass canonical directory and regular-file checks; denied, missing, invalid, oversized, or timed-out images produce a bounded omission notice while text can still complete. Identical bytes are deduplicated within the reply, including native and Markdown copies; changed bytes at the same path can be displayed again. Reads and uploads have bounded concurrency and waiting times, and late results cannot be attached after cancellation or replacement.

Upgrade both CLI and Router for the complete fix: the CLI discovers and validates images, while the Router waits for admitted uploads before completing the card. The image wire format remains compatible with older image-capable peers, but an older Router retains its upload/finalization race. Delivery is best-effort with no image replay across disconnects; a model saying it sent an image is not a delivery acknowledgement.

Sending local image files requires a Router with image forwarding support and
the bot application's `im:resource` permission. Router 1.6.85 and newer render
local and URL-based Markdown image references as captions; the uploaded image
is rendered separately using its Feishu image key. Code examples are preserved.
Router 1.6.89 also handles images inside Markdown lists and quoted containers
without mistaking ordinary indentation for code.

Router 1.6.90 also handles tool events with missing or incompatible parameters
using a bounded summary, or a no-parameters placeholder when input is missing.
Subsequent output continues normally. This display fix requires only a Router
upgrade and works with older CLIs without changing backend execution.

Router 1.6.91 retries confirmed Markdown parse errors (`11311`) once with the
affected card's Markdown shown as literal code text. It retains that format
for later updates and thread-button refreshes; other cards keep their normal
formatting. This requires only a Router upgrade and works with older CLIs.

Router 1.6.92 waits for a successful recovery-notice update before acknowledging
reuse of a surviving card. Failed updates can retry within the same recovery
round without duplicating the notice. Router update-failure logs identify the
affected card and Feishu error codes without logging the card body. This works
with older recovery-capable CLIs and requires only a Router upgrade.

Version 1.6.220 adds bounded card-delivery and task-recovery diagnostics. Update both CLI and Router to correlate result acknowledgement waits, recovery attempts, and socket closure events. Router diagnostics include serialized UTF-8 sizes and component-change metadata without card contents or request credentials. A recovery card does not by itself prove a socket disconnected. Inspect service logs (or `docker logs` for the Router), and redact logs before sharing them.

```bash
npm install -g @yu_robotics/remote-cli
```

## Quick Start

### 1. Initialize

```bash
remote-cli init --server https://router.example.com
```

Initialization requests file-key approval by default and requires an upgraded Router with `files.enabled=true` and HTTPS (loopback HTTP is allowed). Approve the printed `/bind CODE` in Feishu before starting the CLI. For legacy text-only setup, explicitly add `--without-files`; failures never silently switch to that mode.

### 2. Bind Device in Feishu

Send the binding code to the Feishu bot:

```
/bind ABC-123-XYZ
```

### 3. Optional Directory and Image Roots

```bash
remote-cli config add-dir ~/projects ~/work
```

### 4. Start the Service

```bash
remote-cli start
```

### 5. Send Commands via Feishu

```
Help me fix TypeScript errors in ~/projects/my-app
```

Manual starts automatically install updates when tasks and queues are idle, without exiting the running client. Updates take effect on the next start. Use `remote-cli service install` for automatic startup and supervised restarts after updates. If the Router rejects the running protocol, restart the manual client after installation to reconnect. See [Automatic Client Startup](../../README.md#automatic-client-startup) for update behavior and recovery.

From CLI 1.6.119, Linux and macOS startup append deterministic backend installation directories to the inherited `PATH`, preserving existing executable and Node precedence. Valid old systemd units and LaunchAgents need only a restarted upgraded client, not reinstallation; broken Node or CLI startup paths still require repair. Later installs into covered directories are visible to a fresh `/backend`, with up to 30 seconds of delegation discovery caching. Custom locations use `executor.<backend>.command`, preferably an absolute real executable; ZCode preserves native unset/empty-command discovery. No shell profiles, runtime-version scans, or new version-manager shim directories are used. See [Backend Executable Discovery](../../README.md#backend-executable-discovery).

## Commands

From CLI 1.6.211, `/clear` and `/new` request permanent deletion of managed worker native sessions from the previous parent conversation. Worker context reuse remains available until that reset. Cleanup waits for confirmed worker shutdown and never substitutes archiving. From CLI 1.6.212, the Linux cleanup queue also supports newly recorded Kimi, Claude, and Pi sessions with the audited version-3 JSONL format. Kimi uses its native ACP deletion capability; Claude and Pi remove exact owned history paths using durable deletion manifests and verified directory descriptors; Linux procfs must be available. Parent-directory replacement cannot redirect those deletion operations. This is not an OS sandbox, and leaf identity checks and deletion are not atomic against another process running as the same user. New managed Pi lanes use separate session directories. From CLI 1.6.214, Codex cleanup checks the native list/read/delete protocol and returned metadata instead of requiring one CLI version. Compatible releases retain the same ownership, confirmed-exit, and no-native-descendants checks; unavailable methods and incompatible responses leave cleanup pending. Saved cleanup receipts remain usable after an upgrade. From CLI 1.6.215, Kimi cleanup checks ACP protocol and deletion capabilities, while Claude cleanup validates the owned history layout and session identity instead of requiring an exact installed backend version. Unsupported protocols or history formats remain held; existing deletion receipts remain immutable and retryable. From CLI 1.6.216, provably unrelated non-native Codex pointer IDs no longer block eligible worker cleanup, and failures identify a bounded validation stage. Ambiguous records and references to the target still prevent deletion; unrelated pointer files are preserved.

Only sessions with recorded creation ownership and confirmed process-group exit are eligible. Adopted or pre-upgrade histories without receipts, conflicting identities, changed storage roots, unsupported protocols/layouts, and oversized manifests remain held or unsupported. Deletion failures retain their recovery state. OpenCode, AGY, DSH, and ZCode managed-history adapters are available from CLI 1.6.217. Pi compatibility is based on its version-3 JSONL session format, not a native Pi installation version check. The adapters have synthetic fixture coverage. Codex 0.165.0 list/read/delete and exact missing-target retries were also checked with synthetic histories in an isolated native home, without model calls or real user histories. Authenticated native-backend acceptance on macOS/Windows remains separate from fixture validation. Task results, code artifacts, exports, and recovery records are retained. Cleanup removes resumable native history; it does not promise forensic erasure of shared diagnostic logs or caches. This is local CLI behavior; updating only the Router does not enable it.

From CLI 1.6.219, managed child-session cleanup uses bundled Node-API helpers on Windows and macOS. Windows starts the backend only after a private Job admits its launcher, and deletion waits for the retained Job to report zero processes. macOS verifies the managed process group with native process identities and kernel absence checks. History deletion and artifact reads use held directory/file handles instead of re-resolving absolute paths. The package includes x64/arm64 helpers for Windows/macOS and Linux x64. From CLI 1.6.222 it also includes Linux arm64, enabling native output-file snapshots on that architecture. Installation does not compile or download helpers. Native Windows arm64 requires Node.js 22 or newer; other bundled targets retain Node.js 18 compatibility. Building helpers from source uses Node.js 24 and the platform C toolchain. Missing helpers, incompatible history layouts, unresolved writers, and interrupted launches without exit evidence retain their history. Existing Linux behavior is preserved. macOS/Linux process groups do not contain deliberate group escape or writers launched through external services. Workspace disposal is a separate feature and retains its existing platform policy. Native fixture CI executes deletion, writer shutdown, recovery, and artifact preservation on Linux x64/arm64, macOS x64/arm64, and Windows x64/arm64. A separate packaging job verifies all six required platform/architecture helpers before publication, including their source and binary hashes. Real backend authentication and live messaging acceptance are separate from native fixture CI.


| Command | Description |
|---------|-------------|
| `remote-cli init -s <https-url>` | Request device binding and file-key approval (Feishu approval required) |
| `remote-cli init -s <https-url> --with-files` | Compatibility alias for the secure default |
| `remote-cli init -s <url> --without-files` | Explicit legacy text-only initialization without key enrollment |
| `remote-cli start` | Start the background service |
| `remote-cli stop` | Stop the service |
| `remote-cli status` | Check service status |
| `remote-cli service install` | Install automatic startup for macOS or Linux |
| `remote-cli service start` | Start an installed user-level service |
| `remote-cli service stop` | Stop it without removing automatic startup |
| `remote-cli service uninstall` | Remove automatic startup |
| `remote-cli service status` | Check the user-level startup service |
| `remote-cli config show` | View configuration |
| `remote-cli config add-dir <path>` | Add a browser shortcut and local image root |

Linux users upgrading from version 1.6.23 or earlier should run `remote-cli service install` again to regenerate the systemd unit with corrected path escaping.

## Feishu Bot Commands

### Core Management

| Command | Description |
|---------|-------------|
| `/help` | Show help information |
| `/status` | Show backend, model, effort, delegation, queue, and thread status |
| `/context` | Show current session context and queue diagnostics |
| `/skills` | Open the command card in Feishu |
| `/skills list` | List available skills for the active backend via Feishu |
| `/abort` | Abort executing task in current thread |
| `/queue` | Inspect or manage confirmed messages waiting in thread queues |
| `/clear` | Reset all direct backend and managed worker conversations for this thread |
| `/new` | Alias for `/clear`; start fresh across this thread's backends and workers |
| `/compact` | Compress history to save tokens |
| `/cd [dir]` | Browse directories as a card, or change directory directly with a path |
| `/model [name]` | Open native model settings, or set the active backend model with a text argument |
| `/effort [auto|level]` | Open native effort settings, or set/clear the active backend effort with a text argument |
| `/sandbox [on/off/read-only/default]` | Configure the current Codex or Claude Code thread sandbox, directory grants, and networking |
| `/backend` | Open backend settings; click a backend to switch immediately, defaulting to Current thread |
| `/delegation [on|off]` | Inspect or enable delegation between installed agent backends in this thread |
| `/backend <index>` | Switch all threads and clear per-thread backend overrides |
| `/backend <index> @` | Switch only the current thread |
| `/backend default @` | Clear the current thread override and follow the global backend |
| `/bind <code>` | Bind a new device |
| `/unbind` | Choose one device to review on Router 1.6.348 or later. Earlier Routers immediately unbind every device. |
| `/device unbind <index-or-id>` | Review one device by its number or full ID and confirm on the card |
| `/device` | Browse bound devices; use `/thread` to select a device and thread |

CLI and Router 1.6.152 add standalone settings cards. `/backend` lists all eight stable backend choices, disables missing installations and defaults to Current thread, with All threads on this device opt-in. From Router 1.6.160, clicking a backend submits immediately without Confirm; scope controls only set the next click's target. Scope persists in the same card across backend acknowledgements, while a new card defaults to Current thread. Follow global applies immediately to the original thread and restores Current thread scope after acknowledgement. `/model` and `/effort` submit native options immediately, and show applied state only after a saved-setting acknowledgement. Their target-backend selector configures future worker launches without switching the coordinator. Busy work, expired cards and changed settings require refresh; older peers and parameterized text commands retain their existing behavior. See [Model and Reasoning Effort](../../README.md#model-and-reasoning-effort).

From 1.6.154, numbered sections separate backend selection above scope (Confirm removed in Router 1.6.160), or target backend, model/effort choices and secondary actions. The acknowledged backend, selected scope and known preferences carry explicit checks; changing the target still never switches the coordinator. AGY model catalogs accept tab-delimited and formatted multi-space native rows, with exact IDs and explicit failures for empty, unusable or oversized responses. No inference or additional protocol capability is needed.

From Router 1.6.155, the selected backend application scope is highlighted in blue, and model/effort target selectors separate the main backend from other backends' worker preferences. Choices are shown together when the complete card fits its node and byte budgets; only oversized catalogs paginate, with headers, groups and pending/retry controls included. Viewing a target never changes the coordinator, and same-backend workers continue to share its per-thread preference. Existing CLI settings metadata is sufficient; no new capability or native request is required.

From CLI and Router 1.6.156, bare `/delegation` opens a thread-only On/Off card with a separate backend-availability section, gated by both `settingsCards` and `delegationCards`. Selection is confirmed only after cleanup and persistence succeed. Busy or queued work blocks toggles but not inspection/refresh; enabling does not bypass sandbox policy or prove authentication/quota. Parameterized toggles and `/delegation reset [backend]` remain text commands, and older peers retain the text menu.

Backend availability uses colored status badges: blue for the coordinator, green for installed workers, orange for blocked workers, red for unavailable backends and gray for unknown worker availability. Text labels and version or restriction details remain visible; these badges do not prove authentication or quota.

### Scheduled tasks

From CLI 1.6.310, use `/schedule show <id>` or
`remote_cli_schedule_get({scheduleId})` for the exact stored task prompt and its
UTF-8 byte count. List and scheduled-result cards keep their short previews.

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
The lookup reads one owned record in the current conversation, including terminal
states and records from another backend; absent, foreign and purged records are
indistinguishable. It has no request ID, receipt polling, native action or management
card. The stored instruction preserves internal whitespace; creation already trims
its outer whitespace. It is not the entire conversation or the runtime context
composed by the backend. One query returns up to 16 KiB of prompt without pagination.
An updated local CLI is required: upgrading only the Router does not add this tool.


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

### Illustrated Tips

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

### Threads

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

From CLI 1.6.121, new and existing threads without a saved preference enable
delegation by default. Their selected backend can assign bounded tasks to eligible
installed, authenticated backends. Claude Code, Codex, Pi, AGY, OpenCode, Kimi
Code, ZCode, and DSH can coordinate or work. From CLI 1.6.142, this includes
the coordinator backend through independent worker lane sessions, never the
coordinator conversation. Prefer a different backend for independent cross-review.
Workers return results to the original conversation and use isolated Git checkouts
or the shared non-Git directory. They do not create extra thread buttons. `/delegation`
shows discovery and restrictions; `/delegation off` explicitly disables the
feature and `/delegation on` enables it again. Saved opt-outs remain off across
upgrades, context resets, backend switches, and CLI restarts. No historical
thread migration or conversation reset is required. Default-on makes tools
available without automatically starting workers. Explicitly disabled threads
skip managed tools, prompt changes, and delegation admission checks. Turning it
off cleans only backends used for delegation, including when resumed after a
CLI restart or backend switch, while preserving conversations. An implicit
default alone does not reconfigure unused native sessions during opt-out.
Upgrade and restart the local CLI to obtain the new default; existing Routers
remain compatible, and older CLIs retain their own default.

`/status` shows `Delegation: on/off (current thread)` for the thread receiving
the command. Reading this setting does not initialize delegation or start workers.

From CLI 1.6.118, `/status` shows DSH's official recharge and bonus wallet balances when available. Native official-account sign-in is required; API-key-only or custom-provider setup does not supply these wallets. Amounts retain their native decimal precision and currency; balances are not token usage or plan quota. The query does not create or change an ACP conversation. Its owned process uses the same log-upload and telemetry suppression as the DSH executor, is stopped after the query, and omits the balance section on failure or timeout. No other backend or Router protocol changes are required.

From CLI 1.6.120, Claude SDK `[claude-code:unrecognized_model]` diagnostics are omitted from Feishu streaming/results and Claude slash-command error details. CLI 1.6.124 also filters the `generate_session_title` source, including delegated Claude workers. Matching requires a bounded, standalone valid JSON record containing only a nonempty `model` string and a recognized `query_source` (`sdk` or `generate_session_title`); model names are not hard-coded. Unknown sources, additional payload fields, malformed records, actual API/authentication errors, exit status, and assistant reply text are retained. The persistent Claude process's raw stderr remains in local CLI logs; this presentation filter does not disable Claude Code telemetry or change the configured model, other backends, or the Router protocol.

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

Child progress, approvals, and questions use the existing reply flow. `/abort`
stops managed children as well as the parent. While delegated results remain
missing from the active execution, the CLI suppresses coordinator prose/plans/images and displays
program-owned progress and real input prompts. An early coordinator return keeps
the request busy: the CLI waits, then resumes the same session with bounded
terminal results before draining the queue. Original requests and attachments
are not replayed. CLI 1.6.89 retains results until a coordinator execution succeeds.
Existing model recovery and automatic compaction can retry a result continuation
if that execution accepted no new worker launch. If it still fails, bounded
completed worker results appear as plain text alongside the failure; workers
are not restarted. This is not automatic recovery on a later request or across
disconnects/restarts. Abort and shutdown stop continuation and suppress this
failure-result fallback. A failed execution that launched a new worker is never
replayed automatically.

Workers follow the coordinator's
remote-cli sandbox policy: with no coordinator sandbox, `inherit` launches
unrestricted workers, ignoring separate target sandbox settings without changing
them. Research tasks should put no-write requirements in the objective instead
of enabling a sandbox. Other backend approval options retain their behavior.
Sandboxed coordinators have no eligible managed workers, including on the same
backend: scope-aware worker sandbox preservation remains unsupported. Saved
sandbox policies are not weakened. `read_only` remains recognized for
compatibility but is unavailable; discovery reports the rejection reason.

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
Waiting tasks report `queued`, dispatch in FIFO order, and may be cancelled
individually without starting a worker. The cumulative limit is 12 accepted tasks
per request across continuations, including failures and cancellations. Queue
waits expire one hour after admission. Confirmed process exit and reusable lane
metadata are required before a lane can be reused; an uncertain exit blocks
queued siblings. No peer communication or native backend behavior changes are
included. Other overlapping requests or a new request without an available
global execution slot are rejected rather than queued. Queue status uses existing
notice text, with progress cards only for started workers; existing Routers remain
compatible. Restarting the CLI interrupts retained queued/running records without
replaying work. Sibling results are not explicitly forwarded; a reused same-backend
lane retains its own earlier task context. Uncertain native startup or exit retains
the occupied global slot until safe exit is confirmed. Workspace reservations apply to
delegation-enabled work; opted-out threads keep ordinary workspace access, so
use separate workspaces for independent writers. See
[Cross-backend Delegation](../../README.md#cross-backend-delegation) for limits,
recovery, context transfer, and permission behavior.

From CLI 1.6.139, Git delegation has no fixed repository size or file-count
limits during snapshots, artifact collection, or checkout verification. Git
command deadlines and buffered-output limits still apply. Path, ownership,
artifact-integrity, and unknown-file checks remain in place.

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

Successful pending outputs are also historically delivered when their recorded
snapshot commit is an ancestor of delivery HEAD; later reverts do not reopen the
receipt. Inspection, ready-lane admission, and idle turn closure recognize this
automatically. Admission changes metadata only; inspection and closure may try
the same safe reclamation. Explicit retention and unknown recovery state remain
preserved. Copies, cherry-picks, squash merges, and tree equality are not ancestry;
explicit patch-only apply stays supported without staging or committing.
From CLI 1.6.136, a code-enforced final check reads validated durable artifacts
for current Git workers and durable unresolved artifacts from the matching thread
and workspace generation. No-change, applied, and explicitly
retained outcomes pass; unread results and unresolved artifacts are separate checks.
From CLI 1.6.317, each actionable pending, missing, invalid, or unretained recovery
artifact permits at most two offered closeout rounds, with a request-wide safety cap
of 26 closeout continuations. Sequential disposed stages leave fresh artifacts their
own allowance. Attempts remain keyed by task ID across status changes, reappearance,
new workers, and partial progress. Result-only continuations and model retries do not
spend attempts; the original request and attachments are not replayed. Checks repeat
after backoff. Exhaustion identifies exhausted versus blocked artifacts and preserves
all files for later handling. Manual recovery and quarantine retain separate stops.
From CLI 1.6.305, unconfirmed worker cleanup that quarantines the delivery workspace ends automatic closeout immediately with a failure and the affected task IDs. No further model rounds or artifact actions are attempted in that request. Files, pending artifacts, recovery evidence, and workspace guards remain intact. From CLI 1.6.308, supported executors re-probe the same owned handle in the background (and on `/abort` or execution checks) to resume finalization and release slots/leases once exit confirms without requiring a CLI restart, while historical pre-collect missing-artifact lanes are silently retired via a durable metadata-only sidecar without removing files or bypassing the closeout allowance for real pending/recovery artifacts. Live foreign writers and uncertain ownership metadata remain fenced.
Coordinator errors, abort, and shutdown do not start more closeout rounds. This
does not guarantee functional correctness or replay old tasks. Retained artifacts
survive disposable checkout removal.
The local CLI owns this lifecycle. Native backends, the Router protocol,
and old-peer compatibility are unchanged.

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
From CLI 1.6.306, AGY archives stale allocation, checkpoint and native-schedule
records during clear instead of refusing solely because those records exist.
Missing observational tool receipts also no longer override a completed ACP turn
or block its successor. Actual native failures remain failures. From CLI 1.6.307,
timed-out cancel or settings waits stay attached so late native replies still
settle on the live host while explicit `/abort` retires hung unsettled requests
via confirmed process-group close (retryable with `/abort`), healthy live hosts
stay on the normal execution path, corrupt session pointers are quarantined
instead of blocking startup or deletion, and idle AGY threads with retained
recovery or worker history can be logically deleted without erasing native files. From CLI
1.6.308, startup-loaded dirty AGY restart-orphan worker lanes with a retired
missing-artifact sidecar also permit AGY-only logical `/delegation reset` and
`/thread delete` (including after `/clear` or `/new` set `nativeDeleteRequested`
on that lane), keeping old files untouched and allocating fresh lanes; unproven-exit
AGY worker homes are retained even when the pointer is absent, and AGY worker
capture/reuse tolerate unrelated unparseable sibling pointers while erasure stays
strict. Shared reset, non-AGY gates, ownership locks, concurrency, authorization
and permanent-history deletion checks remain in place.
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

| Command | Description |
|---------|-------------|
| `/thread list/new/delete` | Manage session threads |

### AI CLI Commands Passthrough

Backend-specific commands are forwarded only where the active backend supports them. The built-in `/status`, `/context`, and `/skills` commands provide a consistent remote view across backends. On Pi, `/context` includes official RPC session totals and current context-window usage, and automatic provider retries are shown as progress without changing the final model response.
- `/commit` - Commit code changes
- `/review` - Code review
- `/test` - Run tests
- And all other built-in AI engine commands

## Advanced Usage

From CLI 1.6.190, Kimi and OpenCode permission decisions use the standard nested ACP v1 response, so automatic or explicit approvals and cancellations can be interpreted correctly by the backend. Upgrade the local CLI; a Router-only upgrade does not apply this fix.

From CLI 1.6.203, Codex integration uses the native app-server handshake path that preserves its default User-Agent instead of adding a remote-cli identity to that header. Native Codex still determines the version, platform details, and inherited environment behavior; remote-cli does not replace the header or change global Codex configuration. This is app-server behavior, not a promise to match the interactive TUI. The native exemption was checked against Codex 0.166.0. Missing User-Agent metadata or an unexpected backend identity rewrite stops startup before a task is sent; upgrade native Codex if this check fails. Upgrade the local CLI; a Router-only upgrade does not apply this change.

From CLI 1.6.202, default automatic approval enables Kimi native Never Ask mode after creating or restoring a session and disables the OpenCode question tool for the managed process. Native mode setup must succeed before a Kimi task starts. Explicit manual approval retains interactive behavior. These policies do not prevent ordinary questions in assistant text, change other backends, or require a Router upgrade.

From CLI 1.6.175, opening or refreshing Kimi's `/model` list also refreshes the native OAuth-managed model catalog through Kimi's authenticated loopback server. Manual terminal refresh and repeated sign-in are not required. Kimi must expose the native model-refresh endpoint; account permissions and upstream availability still determine the returned choices. Failed or timed-out refreshes are reported rather than treated as a successful refresh of an old list. Upgrade the local CLI to use this behavior; the Router protocol is unchanged. Applying a discovered model to an idle Kimi thread reloads the native ACP process and resumes the same conversation binding, so its process-local catalog cannot reject the new alias.

From CLI and Router 1.6.176, the `/model` card includes a separate **Speed** section when the selected Codex model advertises native service tiers. Choose a native tier, explicit **Standard**, or **Follow native config**. Native names and descriptions are preserved; Fast is a processing tier, not an invented model ID, and availability and usage depend on the native backend and account. Speed is saved per thread/backend and applies to future delegated workers and native goal continuations. Model changes that conflict with a saved speed are refused until Follow native config is selected. Untouched threads keep native behavior without extra speed settings requests. Both peers must negotiate model speed settings; older peers, Kimi Highspeed model IDs, and OpenCode models/variants keep their existing paths. If a saved speed disappears, a recovery-only Speed section retains Follow native config. Older native protocols that cannot safely clear a saved conversation's tier require a Codex upgrade or `/clear` before that conversation resumes.

Use one thread per project or task so each thread keeps its own working directory, backend session, model, and queue. Use `/backend <index>` for a global switch, or `/backend <index> @` to override only the current thread. `/backend default @` removes that override.

With CLI and Router 1.6.168 or newer, `/cd` opens a directory-only browser with child, Parent, Browse roots, Refresh, Use this directory, and Cancel controls. Navigation never changes context or runs a backend. Only Apply changes the original thread, following the existing all-backend context reset and delegation-lane invalidation; the same directory remains a no-op. Both card Apply and text `/cd <path>` share exclusive settings admission and reject active, delegated, queued, aborting, or updating work. Older peers retain text behavior. Symbolic-link directories are omitted; Parent can navigate above configured shortcuts. Snapshots expire after ten minutes and reject changed policy, cwd, root, directory, or ancestor identity. Scans cap at 4096 entries, 128 directories, or five seconds between filesystem operations, with explicit partial-list guidance; up to 32 configured shortcuts plus the current volume root are offered. Cards fill before budget-driven paging. Application-level canonical and identity checks are not an OS sandbox or protection against all external filesystem races and bind mounts.

With CLI 1.6.93 or newer, `/cd` to a different normalized directory clears saved conversation bindings for every backend in that thread, including inactive ones. Returning to the old directory does not restore its previous conversation. Selecting the same directory preserves context; backend switching without a directory change still resumes conversations. Thread identity, model, effort, sandbox grants, delegation settings, and native history files remain intact. Separate plans should use separate threads, even when they share a directory. This change requires a CLI upgrade and works with existing Routers.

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

With a CLI and Router that support queue-start notifications, confirming a message keeps a static queue receipt. When the task actually starts, a new execution card appears at the bottom of the chat with its thread, working directory, task preview, and remaining queue count. Progress and results stay on that new card, and the old receipt points to it. Older clients retain the waiting-card behavior. Queued work remains in memory; this does not make queues persistent across service restarts.

When a thread is busy, ordinary messages require confirmation before they enter its queue. Use `/queue` to inspect pending work, `/queue clear` to discard queued messages, and `/abort` to stop the active task and clear that thread's queue. A message received during abort cleanup waits and starts after the backend is safe to reuse. A backend failure in the active task still advances to the first confirmed queued message; a failure in a task taken from the queue pauses the remaining queue. Context-changing commands such as `/model`, `/effort`, `/cd`, `/compact`, `/clear`, and its `/new` alias are handled separately rather than queued as ordinary messages. Feishu thread buttons show automatic names such as `thread-2` as their sequence number, such as `2`; routing continues to use the full internal name. Continuation cards repeat the thread and working-directory header of the original card.

## Expert Usage

For a shared deployment, run the Router with Docker Compose on an internal server and run one CLI client on each developer machine. Keep project directories and Claude Code, AGY, Codex, OpenCode, Kimi Code, ZCode, or Pi credentials on the client machine; the Router persists its configuration and bindings in `./router-data`. On Linux, create that directory as the deployment user and set `ROUTER_UID` and `ROUTER_GID` in `.env` to `id -u` and `id -g` so the container can write to the bind mount.

To update a Router deployment without losing bindings:

```bash
git pull --ff-only
docker compose build --pull
docker compose up -d
docker compose logs --tail=100 router
```

When diagnosing a task, check `/status`, then `/context`, then `/queue`. Use `/abort` only when you intend to discard the active task and queued messages.

## Security

Codex and Claude Code permission requests use interactive cards when both CLI and Router support them. Choose Allow once, Deny, or (for explicit directory grants) Always allow. Buttons stay bound to the original request and are invalidated when it finishes. Pending approvals get new cards after reconnecting; older routers and card delivery failures retain text replies.

When the Router reports that an approval card could not be delivered, CLI 1.6.88 and newer show the requested action in a code block above the text reply instructions. This also applies to delegated worker approval requests, which never offer persistent grants.

Codex supports an opt-in native sandbox through `/sandbox on`, `/sandbox read-only`, and `/sandbox off`. Use `/sandbox allow <directory>` to save extra writable directories for the current thread, `remove <directory>` to revoke them, and `network on|off` to control networking. The workspace-write default allows cross-project reads, networking, and writes to the current project, dedicated temporary/download directories, and common package caches. Grants survive conversation resets and backend switches. See [Codex sandbox configuration](../../README.md#optional-codex-sandbox) for boundaries, approval choices, and configuration defaults. Other backends retain their existing behavior.

Claude Code also supports opt-in `/sandbox` policies. Workspace-write mode automatically permits ordinary file edits inside the workspace and explicitly authorized writable directories through a process-scoped native hook. Real file destinations are checked, and native deny/ask rules remain effective. Outside writes, protected files, and all read-only-mode file modifications still require approval. Startup verifies the hook before sending a task and fails if native hook restrictions prevent it from running. Missing Linux dependencies (`bubblewrap` and `socat` on `PATH`) stop execution instead of falling back to full access. Permission cards use text replies (`yes` / `no`, or a request ID when several approvals are pending) if cards are unavailable. Pending approvals expire when the task ends or the process stops. Sandboxed commands can access network domains without per-domain approval by default; `/sandbox network on` restores this behavior while preserving filesystem isolation, native domain deny rules, and administrator-managed restrictions. Previously saved network-off settings remain disabled until explicitly changed. `/sandbox network off` overrides saved domain allowlists for sandboxed commands; it does not block Claude API traffic or in-process web tools. See [Claude sandbox configuration](../../README.md#optional-claude-code-sandbox).

- **Working directories**: Select ordinary projects directly with `/cd <path>`. System directories remain protected.
- **Backend permissions**: AI processes inherit the operating-system user's permissions. remote-cli does not install a global Claude security hook or automatically filter backend shell commands.
- **Device authentication**: Each device has a unique hardware-based ID
- **Binding codes**: Expire after 5 minutes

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

For full documentation including router server deployment, see the [project README](https://github.com/Yu-Robotics/remote-cli#readme).

Router 1.6.184 recovers a stale PID record pointing to its own new startup process,
including Docker PID 1, and attempts bounded cleanup on startup failure or shutdown.
Run one Router per storage directory; unrelated PID reuse and concurrent starts
require additional coordination. See [Docker Compose deployment](../../README.md#docker-compose-deployment-recommended-for-shared-routers).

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
