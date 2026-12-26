# Remote CLI - Control Claude Code / AGY CLI / Codex CLI / OpenCode CLI / Kimi Code CLI / ZCode / Pi from Mobile via Feishu

[![npm version](https://img.shields.io/npm/v/@yu_robotics/remote-cli.svg)](https://www.npmjs.com/package/@yu_robotics/remote-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org/)

Remote control your Claude Code, AGY CLI (Antigravity), Codex CLI (OpenAI), OpenCode CLI, Kimi Code CLI, ZCode, or Pi from anywhere using your mobile phone through Feishu (Lark) messaging. Continue coding when away from your computer with a mobile-friendly interface.

[中文文档](README_ZH.md)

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

- 🌍 **Remote Control**: Control your local development environment from anywhere via mobile phone
- 🔒 **Controlled Access**: Working-directory selection controls and device authentication
- 📱 **Mobile-Optimized**: Simplified commands and rich text formatting for Feishu
- 📝 **Readable Code Changes**: Edit operations show collapsible, line-aware diff previews inside the existing progress card
- 🤖 **Multi-backend Support**: Supports Claude Code (default), AGY CLI (Antigravity), Codex CLI (OpenAI), OpenCode CLI, Kimi Code CLI, ZCode, and Pi, switchable at any time
- 🧵 **Multi-session Management**: Create multiple independent chat threads to handle different tasks in parallel. Support switching and creating threads via Feishu card buttons.
- ⚡ **Persistent Process**: Long-running AI process with bidirectional streaming via stdio for faster response times
- 📂 **Working directories** — Select accessible projects with `/cd`, including projects on mounted drives.
- 🚀 **Easy Setup**: One-command installation and initialization, supports background daemon mode (`-d`)

### Execution Metadata

From CLI and Router 1.6.132, the final AI reply card shows a compact gray model and effort note below Completed and above the thread buttons. Backend-reported values take precedence; unconfirmed selections are marked `(configured)`, unset selections show `backend default`, and unavailable information shows `unknown`. A model identifier may be an alias and does not verify a proxy's underlying model identity.

The note describes the final execution or synthesis turn, not a later thread preference or every internal call. Earlier continuation pages keep their continuation notice. Local control commands do not receive model attribution. Metadata is sampled from cached executor state without extra API/model requests and retained for terminal reconnect recovery. This is additive protocol-v1 metadata: old CLI/Router combinations still work, but both sides need this release to show the note.

From CLI and Router 1.6.133, each managed delegated worker also shows its own model and effort in the visible metadata area above its collapsed activity details, using the same gray style. Values belong to that worker's execution attempt, never the coordinator. Existing backend events can refine the note while the worker runs; retained terminal task results keep the final snapshot after process cleanup. Queued or unstarted tasks have no execution attribution. No extra model requests are made, and older peers retain their existing behavior.

### Public Activity

From Router 1.6.358, updates to an existing tool row leave the surrounding
text together. With CLI 1.6.358 or later, a streamed Codex message also keeps
its place when a new tool starts mid-sentence. You can read the message as
it grows and check the tool status below it. Older clients and backends
without message identifiers still start a new paragraph after a new tool row.
A connection gap always separates earlier text from resumed output.

From Router 1.6.158, completion pagination keeps the final body item (or complete worker group) with the completion note, optional model metadata and thread controls when they fit together. This avoids preventable footer-only continuations, including replies without model metadata. Indivisible oversized groups still split according to node, size and table limits; thread-button refreshes preserve the final body. This does not change streaming completion timing or the wire protocol.

From CLI and Router 1.6.144, the latest active reply card ends with one mutable
Running row after transcript, tools, and worker sections. It follows the newest
continuation page instead of staying below the title. On completion it gives way
to the existing terminal status, model/effort note, and thread controls. Each
managed worker shows its own activity below its identity; input requests and final
results take precedence, and missing terminal output keeps a labeled last activity.

Updates come from public assistant text, explicit Codex commentary and public
reasoning-summary events, plan steps, and safe tool descriptions. Raw thinking,
redacted content, replayed history, command arguments, and tool output are not
activity sources. A plan step is not an estimated percentage or proof of success;
unfinished or blocked plans are not marked complete merely because a turn ends.
Providers and model settings may emit no public summaries, so a generic state or
tool label remains available without extra model calls or prompt injection.

The optional `activityProgress` capability preserves protocol version 1 and old
peers. Snapshots are bounded to 240 Unicode code points and coalesced at 2.5 seconds.
Worker activity also requires `delegationProgress`, independently of legacy text
snapshots. Activity does not extend worker timeouts, bypass pending-result gates,
or survive a terminal event as a new Running update. Both packages need this
release for the new presentation; live native coverage excludes uninstalled Pi
and ZCode backends.

### Usage Examples

<table>
  <tr>
    <td><img src="example_0.jpg" alt="Usage Example 1" height="400" /></td>
  </tr>
</table>

## Recommended Use Cases

### 🦞 Scenario 1: Remotely Fixing a Broken openclaw Config (Real World Example)

**Target Users**: [openclaw](https://github.com/openclaw/openclaw) users and heavy users of any self-modifying CLI tool

**Background**: [openclaw](https://github.com/openclaw/openclaw) is a self-hosted personal AI assistant that can sometimes corrupt its own config files during execution, causing it to fail to start. Previously, you'd have to sit down at your computer to diagnose and fix it manually. Now you just open Feishu from wherever you are:

```
You:  /cd ~/projects/.openclaw
      The config is broken again, please fix it

Bot:  📂 Switched to ~/projects/.openclaw
      🔍 Checking config files...
      🔧 Reading config.json...
      ✅ Found the issue: `apiEndpoints` field was written with an
         illegal null value
      📝 Restoring defaults and fixing the format...
      🧪 Validating config...passed
      ✅ Config fixed — openclaw can start normally now
```

You only need to send one message from your phone. Claude Code, AGY CLI, Codex CLI, OpenCode CLI, Kimi Code CLI, ZCode, or Pi handles the investigation, fix, and validation autonomously on your computer.

**This pattern applies broadly**:
- Emergency recovery when any CLI tool corrupts its own config
- Remote diagnosis of service crashes, config conflicts, or missing environment variables
- No IDE needed — one Feishu message and the AI handles it for you

### Scenario 2: Enterprise Teams (Intranet Deployment)

**Target Users**: Development teams with a unified Feishu organization

**Deployment**:
- Deploy a router server on the company intranet
- Team members install the CLI client on their local machines
- Provide unified service through the Feishu bot

**Advantages**:
- 🔒 **Secure**: Only Feishu external communication is needed; the router server and clients are within the internal network
- 🏢 **Centralized Management**: One Feishu bot serves the entire organization, with administrators managing centrally
- 💰 **Cost-Effective**: A single low-configuration server can support the whole team
- 🔐 **Device Isolation**: Each member can only control their own computer, with no access to others' devices

### Scenario 3: Individual Developers (Home Intranet)

**Target Users**: Independent developers, freelancers

**Deployment**:
- Deploy the router server on your home intranet (e.g., NAS, Raspberry Pi, or spare computer)
- Run the CLI client on your local development machine
- Provide service externally through Feishu

**Advantages**:
- 🏠 **Zero Public Exposure**: The router server doesn't need a public IP; it communicates via Feishu long connection
- 📱 **Access Anywhere**: Control your home computer from your phone via Feishu when you're out
- 💡 **Development Convenience**: Continue programming, check logs, and fix issues when temporarily away from your computer
- 🆓 **Completely Free**: No need to purchase cloud servers; utilize existing equipment

## Architecture

![Remote CLI architecture](docs/images/remote-cli-architecture.png)

## Quick Start

```bash
# Install the CLI
npm install -g @yu_robotics/remote-cli

# Request device binding and file-key approval
remote-cli init --server https://router.example.com

# Approve the printed /bind CODE in Feishu before starting the CLI

# Optional directory browser and local image roots
remote-cli config add-dir ~/projects

# Start the authenticated service after approval
remote-cli start

# Install automatic startup for macOS or Linux
remote-cli service install

# Send your requests to the Feishu bot
```

Initialization requests file-key approval by default and requires an upgraded Router with `files.enabled=true` and HTTPS (loopback HTTP is allowed). Approve the printed `/bind CODE` in Feishu before starting the CLI. For legacy text-only setup, explicitly add `--without-files`; failures never silently switch to that mode.

## Prerequisites

Before you begin, ensure you have:

- **Node.js** >= 18.0.0
- **npm** or **yarn** package manager
- **Claude Code CLI**, **AGY CLI** (Antigravity), **Codex CLI** (OpenAI), **OpenCode CLI**, **Kimi Code CLI**, **ZCode**, or **Pi** — at least one installed and configured
- Access to a **Feishu (Lark) bot** (your team should deploy a router server)

### Automatic Client Startup

After initialization, install a user-level startup service on macOS or Linux:

```bash
remote-cli service install
remote-cli service stop
remote-cli service start
remote-cli service status
remote-cli service uninstall
```

The installer captures the current Node.js executable, CLI entry point, `HOME`, `PATH`, and log paths. macOS uses a `LaunchAgent`; Linux uses a `systemd --user` service. `remote-cli stop` also stops an active managed service, while `remote-cli service stop` and `remote-cli service start` pause and resume it without removing automatic startup. The service runs as the current user, not root, so backend credentials and project access remain consistent with manual startup. On Linux, it starts after user login by default. To start it before login after reboot, enable user lingering explicitly with `loginctl enable-linger "$USER"`.

From CLI 1.6.265, the CLI reloads locally saved task definitions after restart.
Cron skips firings missed while the CLI was offline. Legacy native schedules
retain their original shutdown and cleanup rules. Generated Linux units retain
their bounded owned-process shutdown policy.
Idle future schedules do not indefinitely block updates. Active work, pending
results and uncertain live operations retain their independent admission guards.

Use the updated CLI's `remote-cli service start`, `stop`, or `install` to apply the
shutdown policy to an existing generated unit before stopping it. Start/stop migrate
only the exact legacy generated layout, preserving captured paths and environment;
installation can refresh a recognized generated unit. Custom or indirect unit files
are refused without replacement. Review them manually instead of expecting an
automatic rewrite. Effective overrides that change the signal/cleanup policy, add
stop commands or remove the finite stop timeout block the operation. Status is
read-only. Direct `systemctl stop` on an unmigrated unit still uses its old policy;
an npm update alone does not reload it. Uninstall also requires confirmed successful
stop before removing the unit. These unit changes apply only to Linux systemd;
macOS/Windows supervisor behavior is unchanged.

From CLI 1.6.314, Linux service commands accept systemd output that omits empty stop-command lists, avoiding false shutdown-policy errors on generated units. Custom stop commands and incompatible signal or timeout settings still block the operation. Update the CLI to receive this fix; a Router-only update does not activate it.

Both manual and non-interactive clients automatically install a newer Router's exact version from npm on startup or reconnection. The client waits until all threads and confirmed queues are idle. New commands received during the short installation window are rejected with a retry message. Manual starts keep the current process running after installation: the terminal reports the installed and running versions, and the update takes effect the next time you start remote-cli. Reconnecting alone does not activate the installed update. Non-interactive clients exit after installation so their process supervisor can restart them immediately; `--non-interactive` is intended for systemd or a macOS LaunchAgent, and manually using that flag also enables exit-after-update behavior. If npm installation or version verification fails, the existing process keeps running and retries later, with an exact-version command for manual recovery. If the Router rejects the running CLI protocol, a manual client must be restarted after installation before it can connect again.

When the Router restarts or its WebSocket connection drops, running backend processes continue. With CLI and Router 1.6.55 or newer, the CLI reconnects and resumes each task on a usable surviving card, or creates a new recovery card if the old card is missing or already finalizing. The Router acknowledges recovery only after a card is available; terminal recovery is acknowledged only after its result is delivered. Retained content, the output-gap notice, and resumed text are separate components. Output during disconnection or recovery is discarded, not buffered or replayed. The first resumed text segment uses plain text until a tool or image boundary so a partial code fence or table cannot consume the notice or later content.

Recovery requests are serialized. Each request waits up to 15 seconds for acknowledgement; failure triggers exponential backoff starting at 30 seconds and capped at five minutes. Incoming output cannot bypass that wait. After 20 consecutive failures, recovery for that task pauses for the current connection, while later output remains suppressed. Successful recovery resets the failure count, and a new connection starts another recovery round. Other tasks can recover once the paused task is skipped.

Router 1.6.92 also requires a successful recovery-notice update before acknowledging reuse of a surviving card. Failed updates remain retryable within the same recovery round without duplicating the notice. Card-update failures log the root reply ID, affected card ID and number, and Feishu error and trace codes without logging the card body. This requires only a Router upgrade and works with older recovery-capable CLIs.

Tasks that finish offline report only their completion or failure status. The CLI retains at most 100 terminal records for up to 24 hours, in memory; restarting the CLI discards them. A graceful Router stop marks unfinished reply cards as interrupted while backend tasks continue. Automatic updates wait for pending results to be acknowledged, expire, or exhaust their recovery budget; paused records do not block an update. Older Router versions keep their previous reconnect behavior.

After upgrading from version 1.6.23 or earlier on Linux, run `remote-cli service install` again to regenerate the systemd unit with corrected path escaping.

### Maintenance Notices

CLI and Router 1.6.123 add independent maintenance cards. First adoption silently records the currently running CLI version: it does not send a notice or replay historical changelogs. Later successful starts on a newer version show the bundled release notes for `(notification baseline, running version]`, combining skipped/offline upgrades into one range. Installation, `--version`, reconnection, reinstall, and downgrade alone do not trigger a notice. Downgrades preserve the notification baseline.

Release notes are bundled at build time from `CHANGELOG.md` and `RELEASE_NOTES_ZH.md`, starting with this feature's introduction; older history need not be reconstructed. The CLI build requires nonempty technical and user-summary entries for the current release. Historical entries without user summaries retain the legacy per-version display. Cards show compact version transitions, concise user summaries, collapsed technical details, and **View more** on longer ranges. Missing notes are reported separately from display paging; no online changelog fetch, Git command, or model summary is used.

From CLI and Router 1.6.127, upgrade notices use concise Chinese summaries from `RELEASE_NOTES_ZH.md`, with one short title and bounded user-visible changes per release. `CHANGELOG.md` remains the English technical record. The CLI build requires matching current-version entries in both documents and bundles both, without online translation or model calls. New Routers show summaries directly and collapse technical details. Earlier maintenance-capable Routers show the summary in their existing collapsed panels; new Routers keep older CLI notes collapsed when no technical-details field is present. Cumulative ranges, silent first adoption, delivery acknowledgements, and protocol version 1 are unchanged.

From CLI and Router 1.6.128, upgrade cards group changes by stable feature tags across each device's full pending version range, not just the current detail page. Exact duplicate items are removed within a feature; distinct changes remain available in paged version records. Feature tags are stripped from display Markdown and never shown to users. The overview is bounded to 6 KiB, six features, and 12 items, with explicit omission counts; all bundled summaries and technical records remain in collapsed version details. Older metadata or insufficient overview space falls back to the existing per-version display. The optional overview preserves protocol version 1 and old-peer behavior, without model calls or changes to first adoption, notification progress, or acknowledgements.

CLI and Router 1.6.134 consolidate the available 1.6.90-1.6.133 release records and confirmed source history into one stage summary. Upgrade notices for devices with an existing notification baseline show that complete summary, not an exact per-device subset; some changes may have been delivered before. The old version sections in this range are no longer bundled or available through package-backed detail paging, but remain in Git history. Earlier changelog records are unchanged, first adoption stays silent, and subsequent releases resume normal incremental entries. From 1.6.134, each release may contain one to six summary bullets within the unchanged 2 KiB budget. This release changes release documents, package versions, and summary validation only; backend execution and Router behavior are unchanged.

Delivery requires negotiated capabilities and the original device binding. Pending notices remain local until the Router acknowledges a successful card delivery and durable receipt. Receipts are private, bounded to 1,000 entries and 30 days. Deduplication is best effort: a crash between Feishu delivery and receipt persistence, or receipt expiry, can produce a duplicate. Maintenance cards never select a thread or change task/reply routing. Old peers retain normal messaging; an old Router leaves notices pending.

The CLI also checks enabled backend subscription adapters at startup and every hour. Only Codex is implemented; other backend slots do not start processes or call providers. A separate status-only Codex process uses existing file-backed ChatGPT credentials ephemerally, without inheriting user Codex/project configuration or API-key/custom-provider environment variables. It never refreshes or writes credentials, creates a thread, or sends a model prompt. Missing/expired credentials, keyring-only login, an unsupported native API, and failed probes are unavailable evidence, not zero usage. Normal `/status` behavior is unchanged.

The probe uses an experimental, unstable app-server login API to supply the locally stored token only in memory. OpenAI may change or remove this API; inspection then becomes unavailable without a model fallback or an interruption to normal messaging. Reverify native API compatibility when updating the supported Codex version.

Codex reminders use a conservative heuristic: two independent observations, 58-62 minutes apart, must both show zero weekly usage and approximately seven days remaining (within two minutes). The absolute reset deadline must advance by the actual sample interval, within two minutes; merely seeing 100% available twice or a later deadline is insufficient. This is notification eligibility, not a confirmed provider activation or reset policy. Observations and raw account identity stay in process memory; startup needs a new two-sample baseline. Acknowledged delivery suppression is persisted as described below.

Cards use backend-specific explanations. Codex shows **Weekly quota reset: 100%** and says: "Without new Codex usage, the reset countdown may keep moving forward. Send Codex a normal task to start the next usage window." The guidance explains why to use Codex and how, without verification steps. Availability is a snapshot from the qualifying checks, not a live balance, a claim that a reset just occurred, or a guarantee that one request starts a usage window. New reminder cards have no buttons; delivery acknowledgements suppress repeats while the condition persists. Legacy Dismiss callbacks remain passive. There is no Send Hi button or automatic activation, and neither inspection nor reminder actions send model requests. Legacy reminders without a backend identifier retain Codex handling; unsupported backend identifiers are rejected instead of inheriting Codex wording.

From Router 1.6.125, quota reminder cards use the title **🎯 Codex Reset** and summary **Weekly quota reset: 100%**, without the sampling-disclaimer footer. From Router 1.6.126, new quota cards have no buttons; validated legacy Dismiss callbacks remain passive. Normal-task guidance and inspection criteria are unchanged.

From CLI 1.6.126, acknowledged quota-reminder suppression survives upgrades and restarts in a private local ledger under `~/.remote-cli/subscription-reminders/`, scoped to the Router and device. It stores only hashed account/bucket fingerprints, not tokens, raw account identifiers, credential metadata, reset timestamps, or quota observations. Credential refreshes do not clear suppression; only a valid non-candidate observation rearms that account. Missing/failed probes retain suppression. Sampling baselines remain in memory. Accepted acknowledgement writes finish before graceful shutdown; corrupt, unsafe, or unavailable storage pauses quota inspection and reminder delivery without erasing the ledger or affecting normal messaging.

Deduplication is not exactly once: a crash between card delivery and local acknowledgement persistence can still produce a duplicate. Earlier clients retain process-only suppression, and their delivery history cannot be recovered on first adoption of the ledger; one additional qualifying reminder is possible. The Router presentation change alone does not give an older CLI restart-safe suppression.

From CLI and Router 1.6.150, the same startup/hourly status read also checks native `rateLimitResetCredits.availableCount`. A **Codex Banked Reset** card is sent only when the current valid count exceeds the previous valid count for the same account. The first sample, account switches, and service restarts establish silent in-memory baselines. Equal counts and decreases do not create notices; decreases update the baseline (for example, 5 → 3 is silent, then 3 → 4 notifies). Missing or invalid counts are unknown, not zero, and retain the last valid count for that account. Credit details may be absent or capped and are not used to infer the count. Pending increases are replaced by newer increases and canceled after an observed decrease or account switch; ACKs stop retries for that event only, never suppress later growth. Banked delivery receipts stay in Router memory until notice expiry, bounded to 1,000 including in-flight creations. Lost-ACK retries after a CLI reconnect acknowledge the existing card after revalidating ownership instead of creating a duplicate; socket/action bindings remain invalidated. Router restarts or ambiguous creation outcomes can still duplicate delivery. Delivery is best effort, and the card shows the previous/current counts and increase at the latest check, not a live balance. The additive `bankedResetReminder` capability requires both peers to opt in, so older Routers never render the new notice as a weekly reset. The existing `maintenance.subscriptionInspection` setting controls both quota notices. No extra status request, model prompt, automatic reset-credit consumption, or expiry notice is added.

Both features default to enabled. To opt out locally, run either command and restart the CLI:

```bash
remote-cli config set maintenance.updateNotice false
remote-cli config set maintenance.subscriptionInspection false
```

### Backend Executable Discovery

CLI 1.6.119 enriches its own `PATH` at startup on Linux and macOS before backend checks or child processes. Inherited entries keep their precedence, followed by the running Node directory, a verified npm global installation bin, conventional user bins (`~/.local/bin`, `~/.kimi-code/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `~/.opencode/bin`), and platform system/Homebrew bins. Directories need not exist yet: installing a backend there later can be detected by a fresh `/backend`; delegation discovery retains its existing 30-second cache.

Upgrade and restart the CLI process once to activate this behavior; reconnecting alone does not activate an installed update in an old running process. Existing service PATH settings do not need reinstallation. LaunchAgents are not rewritten automatically; generated Linux units have the narrowly scoped shutdown-policy migration described above on explicit service operations. New service installations use the same PATH builder. A removed Node executable or broken CLI `ExecStart` path still requires repairing the service. Upgrading only the Router does not fix an old client's PATH; the wire protocol and existing compatibility requirements are unchanged.

Startup does not source shell profiles, invoke npm to discover prefixes, scan runtime versions, install tools, or newly add version-manager shims. Already inherited shim directories stay unchanged. For custom installation locations, set `executor.<backend>.command` to an absolute executable path, preferably the real binary. Startup checks, `/backend`, delegation, and auxiliary Claude queries honor that setting without silently substituting another executable. ZCode retains its native unset/empty-command lookup behavior; a nonempty invalid override does not fall back. A successful version probe does not prove authentication or remaining quota.

## Router Server Deployment

> **Note**: Most users don't need to deploy the router server. Your team administrator should deploy one router server for the entire team to share.

The router server forwards messages between Feishu and local CLI clients.

### Prerequisites

- A server with at least **1 CPU core** and **1GB RAM**
- **Node.js** >= 18.0.0
- **Domain name** and SSL certificate (for public deployment with HTTPS)
- A **Feishu bot** created and configured

### Install Router Server

```bash
# Install from npm (recommended)
npm install -g @yu_robotics/remote-cli-router

# Or install from source
git clone <repository-url>
cd remote-cli
npm install
npm run build -w @yu_robotics/remote-cli-router
cd packages/router
npm link
```

### Configure Router Server

```bash
remote-cli-router config
```

You will be prompted for:
- **Feishu App ID** (required)
- **Feishu App Secret** (required)
- Feishu Encrypt Key (optional)
- Feishu Verification Token (optional)
- Server Port (default: 3000)

### Setup Feishu Bot

1. Go to [Feishu Open Platform](https://open.feishu.cn/)
2. Create a new app
3. Enable **Bot** capabilities
4. Configure permissions:
   | Permission | Description | API Scope |
   |------------|-------------|-----------|
   | 获取与发送单聊、群组消息 | Get and send single/group messages | `im:message` |
   | 读取用户发给机器人的单聊消息 | Read user's private messages to bot | `im:message.p2p_msg:readonly` |
   | 以应用的身份发消息 | Send messages as bot | `im:message:send_as_bot` |
   | Get and upload image or file resources | Upload images for response cards | `im:resource` |
5. Enable **Long Connection** in Event & Callback section
6. Subscribe to event: `im.message.receive_v1` ([Receive Message v2.0](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive))
7. Enable message card callback: `card.action.trigger` (for interactive card buttons)
8. Get credentials (App ID, App Secret) and publish the app

### Start Router Server

```bash
# Start the service
remote-cli-router start

# Or use PM2 for production
pm2 start remote-cli-router --name router -- start
```

### Docker Compose Deployment (Recommended for Shared Routers)

Docker is recommended for the shared Router server because it keeps Node.js and Router dependencies isolated. The local client should not normally run in Docker: it needs direct access to local project files and the installed Claude Code, AGY, Codex, OpenCode, Kimi Code CLI, ZCode, or Pi binaries.

```bash
# From the repository root
docker compose build

# Optional: choose a host/container port before setup
cp .env.example .env
# Edit ROUTER_PORT if 3000 is already in use. On Linux, also set
# ROUTER_UID=$(id -u) and ROUTER_GID=$(id -g) in .env.

# Create the bind-mounted directory as the current user
mkdir -p router-data

# Configure Feishu credentials interactively and persist them in ./router-data
docker compose run --rm router config setup

# Start the Router in the background
docker compose up -d
```

The setup wizard stores configuration and bindings in `./router-data`, so they survive container recreation. Compose runs the container with `ROUTER_UID` and `ROUTER_GID`; these values must match the owner of `./router-data` to avoid bind-mount permission errors. `ROUTER_PORT` controls both the host port and the Router's container port, and must match the port entered during setup. The Compose service uses `restart: always`, so Docker starts the Router again after unexpected exits and Docker daemon restarts. An explicit `docker compose down` still removes the container. Router logs are available with `docker compose logs -f router`; stop it with `docker compose down`. Open the configured port only to the trusted internal network, or place the Router behind an HTTPS reverse proxy for public access.

From Router 1.6.184, startup accepts a stale PID record that points to the new
startup process itself, including PID 1 after Docker recreation. Startup failures
and shutdown attempt bounded cleanup of the current instance's PID record.
Abrupt termination can still leave a record; successful cleanup is not required
for this self-PID recovery. Run only one Router per storage directory. This does
not provide concurrent-start locking or identity checks for unrelated reused PIDs.

### Nginx Configuration (Production)

If using a domain with HTTPS, configure Nginx as a reverse proxy:

```nginx
server {
    listen 443 ssl http2;
    server_name your-domain.com;

    ssl_certificate /path/to/ssl/cert.pem;
    ssl_certificate_key /path/to/ssl/key.pem;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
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

### Client Server Address Guide

When initializing the client, you need to specify the router server address. The address format depends on your deployment method:

| Deployment | Server Address Example | Description |
|-----------|----------------------|-------------|
| **Local/Intranet** | `http://127.0.0.1:3000` | Router and client on same machine |
| **LAN** | `http://router.example.com:3000` | Legacy text-only binding requires `--without-files`; use HTTPS for file enrollment |
| **Public** | `https://your-domain.com` | Use domain with HTTPS |

**Initialization examples:**

```bash
# Local deployment
remote-cli init --server http://127.0.0.1:3000

# Legacy HTTP LAN deployment (text-only; use HTTPS for file enrollment)
remote-cli init --server http://router.example.com:3000 --without-files

# Public deployment
remote-cli init --server https://your-domain.com
```

## Installation

### From npm (Recommended)

```bash
npm install -g @yu_robotics/remote-cli
```

Or using yarn:

```bash
yarn global add @yu_robotics/remote-cli
```

### From Source

```bash
# Clone the repository (replace with actual repository URL)
git clone <repository-url>
cd remote-cli

# Install dependencies
npm install

# Build all packages
npm run build

# Link the CLI globally
cd packages/cli
npm link
```

## Usage

### 1. Initialize

Generate a unique device ID and binding code:

```bash
remote-cli init --server https://router.example.com
```

Initialization requests file-key approval by default and requires an upgraded Router with `files.enabled=true` and HTTPS (loopback HTTP is allowed). Approve the printed `/bind CODE` in Feishu before starting the CLI. For legacy text-only setup, explicitly add `--without-files`; failures never silently switch to that mode.

Example output:
```
✔ Initializing remote CLI...
✔ Device ID: dev_darwin_a1b2c3d4e5f6
✔ Binding code: ABC-123-XYZ

Please bind your device in Feishu:
1. Open Feishu and find the bot
2. Send: /bind ABC-123-XYZ
3. Wait for confirmation

Binding code expires in 5 minutes.
```

### 2. Bind Device in Feishu

Open your Feishu app and send the binding code to the bot:

```
/bind ABC-123-XYZ
```

### 3. Configure Security

Optionally configure directory browser shortcuts and roots for local image reads. These are independent of `/cd` permission.

```bash
# Add a single directory
remote-cli config add-dir ~/projects

# Add multiple directories
remote-cli config add-dir ~/work
remote-cli config add-dir ~/code/company-repos

# View current configuration
remote-cli config show
```

### 4. Start Service

```bash
remote-cli start
```

### 5. Check Status

```bash
remote-cli status
```

### 6. Stop Service

```bash
remote-cli stop
```

## Slash Commands

Once connected, use these commands in Feishu:

### Core Management

| Command | Description |
|---------|-------------|
| `/help` | Show help information |
| `/status` | Show backend, model, effort, delegation, queue, and thread status |
| `/context` | Show current session context and queue diagnostics |
| `/skills` | Open the Feishu command card |
| `/skills list` | List available skills for the active backend |
| `/abort` | Abort the currently executing task in this thread |
| `/queue` | Inspect or manage confirmed messages waiting in thread queues |
| `/clear` | Reset all direct backend and managed worker conversations for this thread |
| `/new` | Alias for `/clear`; start fresh across this thread's backends and workers |
| `/compact` | Compress conversation history to save tokens |
| `/delegation [on|off|reset [backend]]` | Inspect, enable, disable, or reset isolated delegated worker context in the current thread |
| `/model [name]` | Open native model settings, or set the active backend model with a text argument |
| `/effort [auto|level]` | Open native effort settings, or set/clear the active backend effort with a text argument |
| `/sandbox [on/off/read-only/default]` | Show or configure the current Codex or Claude Code thread sandbox; use `allow/remove <directory>` and `network on/off` for access settings |
| `/cd [dir]` | Browse directories as a card, or change directory directly with a path |
| `/backend` | Open backend settings; click a backend to switch immediately, defaulting to Current thread |
| `/bind <码>` | Bind a new device |
| `/unbind` | Choose one device to review on Router 1.6.348 or later. Earlier Routers immediately unbind every device. |
| `/device unbind <index-or-id>` | Review one device by its number or full ID and confirm on the card |
| `/device` | List bound devices with connection status, or switch devices |

In Feishu, send `/skills` to open the command card. Quick access opens controls for directories, models, backends, queues, files, and schedules. Select `/schedule` and then `list` to view schedules, `cron` to fill out a recurring task, or `cleanup` then `review` to inspect legacy schedules. Parent buttons open submenus. Back returns one level. Device, thread, queue, and other multi-part commands follow the same pattern. Choose **Settings / Installed backend skills** or send `/skills list` for the backend skill list. The Slides entry requires a backend that provides a `/slides` extension.

Choose **Devices / Threads** to select a device and thread together. **Devices / Your devices / Unbind one device** lets you choose a device by name and confirm its removal. **Settings / Delegated workers** includes per-backend context reset, **Workspace / Saved sessions** includes browsing and confirmation, and **Help and tips** includes topics and subscription controls. Session operations use the tokens shown by the original session list or confirmation.

A Feishu bot menu that sends `/skills` opens the same card. For an event-based menu, subscribe to `application.bot.menu_v6` and use the event key `skills`. Enable `card.action.trigger` for card controls.

### Scheduled tasks

From CLI 1.6.310, use `/schedule show <id>` or
`remote_cli_schedule_get({scheduleId})` for the exact stored task prompt and its
UTF-8 byte count. List and scheduled-result cards keep their short previews.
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

Each thread runs one request at a time. While the CLI stays online, due tasks
join the queue on their original thread alongside confirmed chat messages.
Queue time does not count toward the execution timeout. Different schedules
each keep their place. If the same cron fires again while a run is waiting,
the waiting run covers those firings. At most one further run can wait behind
an executing run of the same schedule. If a queued turn fails and pauses the
thread queue, use `/queue continue` to resume the waiting work.
When an occurrence finishes, its owner receives a scheduled result card in the
original Feishu thread with a task preview and the final output or error. From Router 1.6.309,
result text appears before a collapsed **Task details · preview** panel; the
existing header identifies the thread and working directory. Complete standalone
`<details><summary>...</summary>` output blocks use native collapsed panels.
Nested, incomplete, attributed, and code-example markup stays literal. This
presentation does not retrieve the full task prompt or change task execution.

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
A scheduled turn can request approval through a supported approval card. If a
required question or approval has no delivery route, the occurrence stops and
its result explains how to continue interactively. Send the task as a normal
message to answer it. Stopping a Codex occurrence with `/abort` during startup
also prevents its prompt from being submitted.

In an AGY main conversation, a scheduled prompt waits while a verified
`run_command` is running in the background. It can use the same live conversation
once AGY confirms the command ended and the foreground turn has settled.
If a scheduled turn encounters a confirmed ordinary tool error after restart,
the next human message can continue in that AGY chat. A pending managed-tool
connection change takes effect on the next verified reload.
A confirmed AGY scheduled failure retains its original error and output when
the same conversation becomes unavailable for future timers.

From CLI 1.6.303, scheduled AGY turns initialize managed tools after a cold
restart as well as on an existing host. They can inspect their owner's schedules
and scheduling capabilities, but cannot create, cancel or purge schedules, perform
native cleanup, or launch delegated workers. A later eligibility check preserves
the original execution error when the scheduled turn has already failed.
Verified native tool rejections before dispatch and historical read-only task
status queries no longer permanently prevent recovery of the same conversation.
Recovery does not import command mutation ownership or replay unknown outcomes.

From CLI 1.6.266, `/abort` interrupts the current scheduled run. A recurring
task keeps its next scheduled time. To stop future runs, use `/schedule cancel <id>`.
Clearing the conversation with `/clear` or `/new` also removes its locally
managed schedules and their stored history. Legacy native cleanup may still
require the original session.

Both `/schedule list` and **Refresh status** display records stored by the CLI.
For CLI-managed recurring schedules, a failed run leaves the next scheduled
time in place. The schedule card shows the latest run and the next due time.
Each future run still requires the original binding and conversation. An
occurrence with an unknown outcome after restart is never replayed.
The Feishu management card opens on current schedules. Open the history view to
find completed, cancelled, failed, or interrupted schedules, including when the
current view is empty. Switching views preserves the stored records.
To inspect legacy Claude definitions on their original native host, use
`/schedule cleanup review` in the bound conversation.

DSH blocks native scheduling tools in foreground conversations and delegated
workers. Create managed schedules in the original foreground conversation.

Use the managed ID from `/schedule list` to cancel future runs. Work already
dispatched may still finish. Results awaiting Feishu delivery can be retried
when a compatible Router reconnects. After an upgrade, existing native tasks
remain available for manual cleanup. The CLI does not migrate them to its timer.

#### AGY session requirements

From CLI 1.6.260, AGY main conversations and managed workers use ACP exclusively.
AGY 1.5.10 is the native acceptance baseline. Linux, macOS and Windows x64/ARM64
require the matching published remote-cli native helper. Missing helpers or unsupported
native controls fail visibly; no conversation transport fallback is attempted.
Legacy stream-json selections refuse execution. Use explicit main `/clear`, a worker
card's Clear action, or parent `/clear` after task and artifact closeout. No history is
silently migrated, replaced or erased; existing ownership and deletion guards remain.

Live `/model` and `/effort` changes use confirmed native controls on the same ACP
session. They require idle chat without retained schedules. Settings and managed-tool
reconnection disable legacy native scheduling on that host. Manual permissions
use existing approval cards or text replies.
When AGY asks a native question in a foreground turn, reply in the same thread.
The answer resumes the active conversation, and the original turn completes
when AGY confirms its result. Use `/abort` to stop waiting for a reply.
Cancellation uses ACP cancel. Completed tool effects remain. From CLI 1.6.306,
AGY main chats and live workers use ACP request completion to admit the next
prompt or idle model control. Missing tool receipts, rejected tools and incomplete
observational hooks do not create a permanent conversation lock.
A returned native error, missing observational hooks, or incomplete tool history
does not permanently block the conversation. Native failures still report failure.
Failed AGY worker startup retains its runtime until exact process-group exit can
be checked. Stale allocation, checkpoint-transition and native-schedule records
are archived before reuse or explicit clear, preserving the original evidence
without blocking ordinary conversation. Native history deletion still requires
ownership and process-exit proof.
An outstanding native request, including one whose local cancellation wait timed
out, must settle or undergo confirmed process retirement before another request.
Automation, worker reuse, task mutation and durable checkpoints keep their separate
ownership and history checks; ordinary continuation does not grant those rights.
From CLI 1.6.342, send `/compact` without arguments in an idle AGY main
conversation to compact its context in place. This requires AGY 1.5.31 or
later and a live ACP session that advertises `compact`. After a restart,
send a normal message to resume the saved session first. Wait for pending
commands and native notifications to finish. A new native checkpoint and
a matching completion must be verified before success is reported.
An unsupported, failed or cancelled request never resets the session.
When AGY rejects a text request at the input limit before any tool or
model response, the CLI can compact and retry it once. After a tool call
or an in-flight addition, check completed work and continue manually.
Informational commands remain bounded native CLI helpers, never slash text sent to
inference. Images are forwarded as ACP content; model support remains native-dependent.

From CLI 1.6.357, if AGY appends to its transcript while a live hook is
reading it, the CLI can verify the original bytes and read the addition once.
If the relay fails, check any work already performed. Send a new text message
in the original Feishu thread to resume the same idle chat. The CLI must verify
the original session and stop the previous process group first. A timer cannot
trigger this recovery and the interrupted message is never sent again.
If an earlier command may still be running, wait for the host to exit or use
`/abort` to stop it before sending a new message. Completed actions remain.

The CLI waits up to 60 seconds for AGY to create a worker conversation.
A timeout sends no prompt and the CLI never repeats the creation request.
If setup fails after the session is saved but before the first prompt,
a new assignment can reuse it once the CLI verifies its identity, history
and process group exit. The failed assignment keeps its original outcome.

A new assignment on a reused AGY worker lane can load the same native
conversation after an interrupted task. Remote CLI verifies the identity of
the saved conversation and the exit of the previous managed process group.
The old shell result may still be missing even when both checks pass.
The new assignment receives the earlier conversation as context and starts
with its own objective. The old assignment keeps its recorded outcome.
A missing terminal receipt or a denied tool in that history does not require
the user to clear the worker. Commands and permissions from the previous
assignment are not replayed or carried forward. A late receipt or an exit notice
for an archived command can arrive as the next assignment loads. Nonforeground permission
requests are denied; only the current foreground turn uses approval cards/text.
No automatic native schedule recovery, replay, checkpoint restoration or exit-time model
handoff is used.

From CLI 1.6.302, ordinary AGY main chat can read the native task list and
query same-session tasks, or stop and send input to ordinary shell commands
observed on that live host, including calls grouped
with sibling tools in one native planner response. Each management callback and
receipt is matched to its own call. A native operation error does not prove that
a command stopped; command exit and cancellation still need their own receipts.
Changed managed-tool connections are deferred on a confirmed idle foreground
host instead of blocking the next ordinary message, including with delegation
disabled. This does not reload the session, replay commands, grant timer or worker
ownership, bypass native permissions, or admit another prompt while work remains
active. Unknown mutation targets, malformed identities, contradictory receipts and
unconfirmed cancellation remain guarded.
Native argument validation rejections in ordinary main chat are matched to their
planner slot, including parallel calls and planner prose, without requiring a
specific AGY version or tool schema. They must have a native INVALID receipt,
no dispatch evidence, and a confirmed foreground terminal. This does not extend
worker or automated admission. Native `manage_task send_input` uses `TaskId` and
`Input`; its acknowledgement proves acceptance, not command consumption or exit,
and does not grant timer admission. Read-only status of historical same-session
tasks is delegated to native AGY without inheriting mutation ownership.
Verified `NotificationTimeoutSeconds` notices keep an ordinary command pending
while native inference responds; its later completion still requires a separate
receipt. Background notifications cannot authorize unattended tools.

From CLI 1.6.275, when a scheduled AGY command finishes in the background,
the live conversation can handle a single extra shell request from its completion
notification silently. The CLI verifies the denial and an idle native stop before
the next scheduled turn can use the same session.

From CLI 1.6.278, ordinary AGY chat can also handle a task-list request while
its own shell command is running in the background. AGY can request a stop for
that specific command. The next message can use the same live conversation
after the CLI verifies that the command and its notification have finished.
From CLI 1.6.279, the same live chat can continue after the CLI confirms
that a task-management request was refused. This includes repeated status
checks, requests for tasks that have finished, and attempts to send input.
The next message waits for outstanding commands to finish.
From CLI 1.6.280, AGY can query the native status of a background command that
the current chat launched, including after the command exits. If a completion
notification requests another shell command, the CLI denies that request.
After all owned commands and their notifications settle, the same chat can
accept the next message. An already eligible scheduled turn can then run on
its original session. Reading status does not give a session new permissions.
From CLI 1.6.282, an ordinary tool error with matching native callbacks and a
confirmed final answer allows the same main conversation to continue after
either a manual or a host-timed turn. Commands still wait for their completion
notification. After a clean shutdown, the CLI can resume the original session
when its saved evidence, native history and configuration still match. Resuming
does not retry the earlier tool call. On AGY 1.5.13, the CLI also recognizes
verified argument rejections before file reads, writes, edits and web searches.
The model can correct the call in the original session. Unknown schemas and
missing or contradictory execution evidence still withhold reuse.
From CLI 1.6.284, a main chat can also resume after a clean restart when a
background command's completion notification attempted another shell command.
The CLI checks that the request was denied, the notification finished, and
all tracked commands settled. The denied command is never replayed. This
restores ordinary chat only. Scheduled turns and live model or effort changes
remain unavailable on that restored conversation.

AGY hook overlays use a per-HOME kernel gate and durable child-process ownership
journal. After a crash, explicit clear can be followed by fresh startup only when
the previous owner and exact native group are proved absent. A dead parent alone
is insufficient. Unrelated hook groups and edits are preserved. Unknown older
overlays, changed files, unresolved launches and uncertain descendant exit are
refused with ownership guidance; preserve the affected thread/lane and use a new
one pending inspection. Windows crash leftovers without an exact tree-exit receipt
remain refused until same-host reboot evidence is available. No saved conversation
is loaded by overlay restoration. Worker-card Clear archives AGY recovery records
after the common lane admission and live process checks pass. It does not erase
the saved native history.

With CLI and Router 1.6.286, send a regular message in your original Feishu
thread after a restart. If the AGY main conversation lost its host before
the CLI saved a clean checkpoint, the CLI can load that same conversation
and deliver your message. AGY can process pending native messages and their
tool requests alongside yours. The CLI verifies the message source and the
original conversation before loading it.

From CLI 1.6.287, the next ordinary message can continue the same AGY main
conversation once the foreground turn ends and AGY confirms it is idle.
Errors, parallel tool calls and unfamiliar tool results in a completed turn
do not by themselves keep the conversation busy. Automated turns and worker
reuse continue to require their own evidence. A fresh human message can also
resume the same chat after an idle AGY process exits and its process group
and hook lease are released. When the thread is busy, an eligible text message
can join the confirmed queue. Recovery rechecks its original route at dispatch.
During that foreground reply, you can also ask to see this thread’s managed schedules.

From CLI 1.6.297, a bound timer can load the original AGY main conversation
after a restart and send the new occurrence. Older timers can use a matching
creation receipt. When the binding cannot be verified, send a regular message
in the original thread. After foreground recovery, that thread can create managed
schedules even when old tool calls failed or have no final result.
Missed occurrences stay skipped.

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

From CLI 1.6.297, a changed model preference can be applied when resuming an
AGY conversation from a new clean checkpoint. The CLI still verifies the
original session, working directory, permissions and native history. For an
older checkpoint, the CLI must reproduce its original configuration hash.
It can use the model recorded on the timer or an available model from the
AGY catalog. A recurring timer keeps its next slot after a confirmed, idle AGY task failure.
If the original host is temporarily unavailable, each future slot checks it
again before dispatch. The CLI never replays the failed or skipped slot.

From CLI 1.6.291, if you change the model, effort or mode before the first
turn after a clean restart, the CLI keeps the saved conversation ready for
your next message or its next bound timer. Send a normal message in the
original thread before retrying the setting.
If the recovered session still has unverified history, changes to its managed
tools wait while chat continues on the current connection. A verified session
can reconnect with its new tools once the CLI confirms the saved history.

From CLI 1.6.307, healthy live AGY hosts continue on the normal execution path
after model changes or completed turns without entering restricted recovery mode
or consulting the cold confirmation ledger. Queued-message reconnect and
5-minute age checks apply only to cold recovery after host loss, and failed
queued recovery replies explicitly in Feishu. When a foreground cancellation
(5 s) or settings control (`session/set_config_option`, 10 s) wait times out, the
live AGY host stays attached so late native replies still settle on the same
runtime (keeping live attachments and settings working); if a request remains
hung, sending `/abort` in Feishu explicitly retires the unsettled runtime via
confirmed process-group close so the next message can cold-resume the same
session, and `/abort` can retry retirement if close initially fails. Non-main AGY
turns (workers, scheduled turns, and managed continuations) retain streamed ACP
output when native `Stop` hooks are absent and ACP returns `end_turn` (except
when native schedules are retained), while `MAX_ITERATIONS` and `ERROR`
terminations still report failure without breaking `end_turn` scheduling or
checkpoint settlement for non-error `Stop` reasons. Corrupt AGY session
pointers are quarantined to `<pointer>.corrupt-*` rather than blocking startup
or deletion, AGY model catalog failures log bounded redacted diagnostics locally,
and cold `/effort` and `/compact` guide users to send a normal message before
retrying.

Explicit `/clear` may archive a selection when ownership guards permit,
without executing or erasing its native history. Old AGY recovery markers alone
do not prevent clear. Active native requests and live schedule mutations must
finish or be retired first. Shared incomplete-reset checks remain unchanged for
all backends, including AGY. Thread data erasure
has stricter proof requirements than selection reset. From CLI 1.6.270, an idle
thread with only detached main ACP history can be deleted with `/thread delete`.
From CLI 1.6.307, idle AGY threads with recovery markers, post-restart ACP
pointers without prior `/clear`, or retained AGY worker native files can also
be logically deleted with `/thread delete` while keeping those native files
untouched on disk; active processes, busy queues, unretired native schedules,
and unconfirmed shutdowns still block deletion.
From CLI 1.6.308, startup-loaded dirty AGY restart-orphan worker lanes whose
missing-artifact obligation was retired also permit AGY-only logical
`/delegation reset` and `/thread delete` (including after `/clear` or `/new`
queued an exit-gated native deletion request on that lane), isolating old native
and worktree files untouched and allocating fresh lanes for later work, while
unproven-exit AGY worker homes are retained even when the pointer file is
absent; AGY worker capture and reuse also skip unrelated unparseable sibling
`*.json` pointers while keeping erasure verification strict. Non-AGY reset and
deletion gates, live foreign-writer blocks, and uncertain ownership-metadata
fences remain unchanged.
Its name and thread slot become available immediately. On supported local Linux
volumes, the CLI can erase the old history on startup after a subsequent host
reboot if it can still verify the files and their ownership. On other platforms
or when ownership is uncertain, it keeps the files under the deleted thread's ID.

When the AGY executor is not loaded, any retained AGY schedule-owner journal
(including one marked retired) blocks thread-wide `/clear` and `/cd`, even if the
thread currently uses another backend. Use a new thread; the journal is retained.
This is stricter than retirement of a host still owned by the active executor.

Exact cancellation before a first possible wake remains useful cleanup evidence.
The 1.6.256 fixes still retire only the currently owned AGY host before thread
reset, deletion or directory changes. Unknown predecessors, checkpoint-transition
locks, live siblings and unconfirmed exits prevent data erasure. These cleanup
checks do not grant schedule replay or certify arbitrary saved ACP chat as safe.

#### Native scheduled tasks

Tasks created through 1.6.264 retain their native identifiers and ownership
records. For legacy Claude tasks, use `/schedule cleanup review` in the bound
session to inspect the native IDs before selecting any for deletion.

<details>
<summary>Legacy native scheduling, cancellation and cleanup through CLI 1.6.264</summary>

`/schedule` manages native scheduled work through Claude Code, fresh AGY ACP
conversations (runtime capability checks), and DeepSeek Harness (0.2.1-rc.5). All eight backends have an explicit eligibility entry:
`/schedule capabilities` shows the supported adapter and the specific reason
for each temporarily unsupported backend. Creation on an unsupported backend
returns that reason without switching backends or starting a fallback job.
An adapter requires both native timing and autonomous results over the existing
backend transport. Product UI features, third-party schedulers, and unverified
headless behavior do not qualify. Listing and cancelling existing tasks remain
available after a backend switch.

Fresh AGY conversations now use the original native ACP host for chat and
`/schedule`, including managed scheduling tools with delegation disabled. Native
one-shot and host-timezone cron tasks use exact tool receipts and authenticated
hook-triggered transcript records; idle results use the existing original-thread
catalog, outbox and Router acknowledgements. Equal-prompt tasks retain distinct
native identities, and cancelling one task preserves its siblings. No executable
version gate, client timer, model polling or alternate backend is used.

The shared scheduling service stays dormant without a task catalog: ordinary
connection, reconnection, chat and control commands do not create a catalog or
subscribe to result receipts. Active fresh AGY chat hosts install their temporary
hook relay before the first turn so later tasks share that exact conversation;
inactive or other backends do not acquire AGY listeners or scheduling state. Startup
only checks whether a catalog already exists. Existing catalogs are loaded
for interrupted-job status independently of Router delivery capabilities; completed
results wait for a compatible Router. Unreadable catalogs remain conservatively fenced; explicit `/schedule`
management or an explicit scheduling tool call initializes the service on demand.

Scheduling-enabled Claude hosts use the native `--await-initialize` startup barrier:
restored timers cannot start during the wait for the initial admission-hook request.
An unsupported launch flag fails startup without retrying an unguarded launch.
The hooks reject restored wakes without current managed ownership before model
execution; output is not merely hidden. Hosts without scheduling registration,
restricted hosts, delegated workers, and external compaction instead receive the
per-process `CLAUDE_CODE_DISABLE_CRON=1`, disabling native Cron execution and tools.
An inherited Cron disable remains in force on scheduling-enabled hosts too.
`scheduledTasksEnabled:false` is not a scheduler safety barrier.

Claude checks the current managed admission state again at every wake. An
interrupted task or a task with cancellation intent cannot start another
occurrence even if native cleanup fails. Already admitted results and unrelated
jobs keep their delivery callbacks; a blocked wake is not proof of deletion.

Unknown definitions are not deleted or adopted, and no missed occurrence is
replayed. This also fences unmanaged native schedules within that remote-cli host;
it does not edit other native sessions. Resumed foreground chat still verifies
callback-hook policy and fails closed if native policy disables the guard. Legacy
jobs without verifiable ownership require explicit owner review for deletion.
These protections cannot revoke work already admitted by a surviving predecessor
or an escaped external process.

Both CLI and Router must support scheduled result receipts. Restricted Claude
sandbox configurations are rejected. The DSH adapter loads first-party scheduler
services and a remote-cli event adapter through a process-owned native plugin
overlay; native events and management receipts use ACP extensions. This adds no
remote-cli timer and does not modify the installed backend or global settings.

```text
/schedule after 5m -- Check the test results and summarize failures
/schedule at 2099-01-01T09:15:00+08:00 -- Review the release checklist
/schedule cron "15 9 * * 1-5" --tz Asia/Shanghai -- Summarize the open tasks
/schedule list
/schedule show <id>
/schedule cancel <id>
```

Each CLI instance supports up to 30 active CLI-managed schedules across all threads and backends.

Foreground conversations can also request managed schedules in natural language,
for example: "In ten minutes, check the build and summarize failures" or
"Every weekday at 09:00 Asia/Shanghai, review the outstanding tasks." The current
backend interprets the request through the shared `remote_cli_schedule_*` tools;
ambiguous dates, task content, or timezones should be clarified first. Tool
registration is independent of `/delegation`. Native creation currently supports
Claude, fresh AGY ACP sessions, and DSH; other backends report their unsupported reason without switching
execution backends. Native goal executions do not expose these tools.

The framework captures the authenticated user, thread, working directory, model,
effort, backend, and execution policy. Models cannot override that identity through
tool arguments. Creation, listing, and cancellation reuse the slash-command
admission path. Tools return pending or terminal operation receipts; pending does
not mean success. Reuse the same operation request ID when checking a slow result.
If the conversation disconnects or is cancelled during creation, the CLI attempts
to stop that newly created task; unconfirmed cleanup remains visible in the catalog.

With `scheduleToolCardsV1` negotiated, completed management operations send a
separate interactive task card without replacing the assistant's answer. Failed
card delivery does not recreate a task: use `/schedule list` to recover controls.
Operation receipts and card-delivery deduplication are bounded and process-local;
after restart, inspect durable task IDs with `/schedule list`. Do not repeat a
natural-language creation request merely because its confirmation was lost.

Replace the example date with a future instant within the next year. One-shot
requests round up to the next whole minute; AGY one-shots must be within seven
days. Native tool/model latency can delay installation. Recurring cron requires an explicit
IANA timezone. Native timing is approximate, including Claude's jitter and
seven-day recurring expiry; this is not an exact-time alarm service.

Claude, fresh AGY ACP, and DSH schedules execute in the original foreground native conversation.
They use its earlier discussion, subsequent user messages, and previous scheduled
occurrences, subject to native compaction and context limits. Multiple tasks in
one thread share that context. The adapter does not copy a transcript, create a
summary, or fork an empty task session. The native session controls its model,
effort, and tool policy; this is not a frozen snapshot of creation-time settings.

Claude model-requested operations return an exact authorized native Cron action.
The model executes that action in its current turn, and the adapter validates the
native receipt. Waiting for the model to invoke an action does not consume its
receipt timeout; the exact invocation starts that timeout. Turn end, local errors,
and timeouts retire uninvoked actions. Authorization also ends with its exact native
invocation, including autonomous scheduled turns; later turns cannot reuse it.
Already-invoked mutations retain their late-receipt ownership. Slash commands and
card controls use serialized management turns
in the same conversation. AGY uses the equivalent exact `schedule`/`manage_task`
action and native transcript receipt path. From CLI 1.6.262, AGY also starts its
same-turn receipt deadline at the exact authorized tool dispatch. Model reasoning,
tool discovery and receipt polling before dispatch do not consume that deadline.
Turn completion, cancellation and ownership loss revoke pending actions; missing
post-dispatch receipts retain the existing uncertainty protections. Existing
interrupted records are not automatically repaired or retried.
DSH uses native host CRUD without an extra model turn.
Native timing runs without polling prompts. Simultaneously due tasks can share a
native turn and a labeled combined result; they are not separate model answers.

If a Claude session reports missing Cron tools or lifecycle support, the CLI
refuses creation before authorizing a native action. Ordinary chat remains available.
From CLI 1.6.263, a managed Claude session keeps its Cron tools when it resumes
with historical schedule ownership. Ask the agent in that conversation to review
its native tasks, remove the selected session-only definitions, and create a new
schedule. Reviewed deletion checks the exact native receipt and fresh inventory.
On a process started with Cron explicitly disabled, native inventory can omit session-only tasks.
The stored catalog shown by `/schedule list` cannot unlock native cleanup or creation.
Claude recurring schedules must use the native session's timezone; a mismatch is
rejected without changing the conversation timezone. One-shot timestamps are
converted to that timezone, and ambiguous clock-rollback times are rejected.
Unattended work follows the existing native tool policy. Cancellation stops future
firings without killing the shared conversation; queued or running work may finish.

Keep the CLI and computer running for native execution. Schedules are interrupted
when their native host exits or the CLI/computer restarts. No backend automatically
restores definitions, replays uncertain work, runs expired one-shots late, or catches
up missed cron ticks. Reconnect retries completed outbox results only; it does not
execute the task again.

Original native histories remain intact. Claude definitions and AGY/DSH queued
reminders can survive host loss, so process exit does not prove their absence.
Resumed Claude hosts with prior scheduling ownership disable native Cron. AGY and
DSH sessions with unresolved scheduling obligations refuse automatic resume and
retain their original history and cleanup evidence. Exact cancellation or current
inventory absence does not by itself prove that old queued reminders disappeared.
DSH records created by this version retain their exact session identity before native
CREATE, including ambiguous failures: they fence that session, not unrelated fresh
sessions. Missing legacy attribution stays unknown. Historical AGY/DSH cleanup
obligations without a management route do not consume the live task quota; list and
purge remain catalog-only and retain unresolved cleanup evidence. On CLI and Router
1.6.286 or later, an ordinary Feishu message can resume an eligible saved AGY main
conversation, including one missing its clean checkpoint. From CLI 1.6.297 a bound
timer can also restore the original conversation when its binding can be verified. Native schedule ownership and deletion checks still apply.

The schedule recovery experiment has been removed, including its admission server,
journals, DSH controller and startup reconstruction. Native create/list/cancel,
explicit exact cleanup, history purge and completed-result delivery remain available
with their existing ownership and data-erasure guards. Scheduling is session-scoped
on every platform; Linux tests do not establish native macOS/Windows acceptance.

Catalog version 6 preserves task intent, cancellation, purged-ID fences, frozen
purge selections, cleanup selectors and pending results. Legacy clean flags are
retained only as diagnostics. Older CLI versions cannot safely load this catalog;
do not downgrade by editing its version or erasing ownership evidence.

From CLI 1.6.253, fresh schedule attempts definitively refused before native
admission (such as a native timezone mismatch) disappear from the task list without
manual cleanup. Startup also compacts existing proven refusal rows. The request
still reports its original failure, and durable ID fences prevent replay after
restart. Ambiguous creation, interrupted attempts, cleanup selectors, and pending
results remain tracked. Records stay visible when concurrent work, persistence
failure, or replay-fence capacity prevents safe compaction.

Interrupted schedules retain their original identity and uncertainty. A failed
cancellation preserves the original interruption reason and pending cancellation
intent; it does not confirm native deletion. An untouched sibling waiting for
thread admission retains its pending intent; releasing
the exact failed runtime can permit the sibling without retrying failed work.
Actual execution, cleanup, and result/ACK obligations remain independent.

To replace failed intent, inspect `/schedule list` and use exact native cleanup
where supported before creating new explicit work. Missing attribution, empty
inventory, a missing PID, or archived ownership diagnostics do not prove native
retirement. New host tokens never authorize old uncertain jobs. Cancellation and
purge preserve siblings, pending results and original-session attribution.

From CLI 1.6.240, explicit cancellation can inspect an interrupted Claude job in
its original native session even without a live schedule handle. Use the full
managed ID from `/schedule list`, not the short native Cron ID. Cleanup verifies
structured inventory against the saved marker, complete prompt, rule, native ID
and original session/model, deletes only that definition, and verifies absence.
It never recreates a job or authorizes a scheduled occurrence. Other jobs and
already admitted work keep their existing ownership. A same-boot uncertain
predecessor still prevents claiming complete cleanup: the current host's verified
absence is reported as partial cleanup and cancellation intent remains saved.
Missing legacy ownership evidence, changed identities or unresolved receipts
require manual review of the original session; do not bypass native authorization
or recreate the task. An interrupted catalog row alone does not prove native
absence, and restarting Claude can reload definitions from its transcript.

From CLI 1.6.241, the owner can explicitly review legacy native definitions in
this thread's currently bound Claude session, even when managed recovery metadata
is missing:

```text
/schedule cleanup review
/schedule cleanup review <native-id,...>
/schedule cleanup confirm <review-token> <request-id> <native-id,...>
```

Review shows native tasks, their schedules and full prompts, the bound session,
eligibility and expiry. It includes a ready-to-send command for all eligible tasks;
keep only the desired **native** IDs to select fewer (not managed catalog IDs).
Use the review within five minutes. On your cleanup request, the agent can call
`remote_cli_schedule_cleanup_review` followed by `remote_cli_schedule_cleanup_delete`
with the returned token and selected native IDs; no extra manually typed user
confirmation is required. The text confirmation command remains available.
If a reply is lost, retain the same token, request ID and selection. The full
structured inventory remains bound to the review. Ordinary `/schedule cancel`
continues to cancel future firings while retaining managed history.

From CLI 1.6.244, `/schedule purge <managed-id,...|all>` and
`remote_cli_schedule_purge` cancel selected owned schedules and delete eligible
history and queued output even when legacy native session attribution is missing.
No manually typed confirmation is required. `all` freezes the current owner's
conversation records and unresolved cleanup IDs; request selections survive restart, so replay never selects newly created siblings; siblings outside the selection
and other owner generations are preserved. Running occurrences, native mutations,
recovery operations and external deliveries already in flight remain pending.
AGY purge also uses native management admission during a foreground turn. It
requests exact list/kill receipts for the selected tasks and retains history when
native runtime retirement is still unconfirmed; history-only cleanup starts no
native work.

History removal is separate from native cleanup. Inspect `status` (`complete` or `partial`), `historyRemovedIds`
(`removedIds` remains its compatibility alias), `alreadyRemovedIds`,
`nativeCleanupUnresolved`, `pending` and `errors`. A completed operation is not
proof that all native tasks are gone. `/schedule list` and the model list tool
show unresolved cleanup separately from history. Retry those managed IDs with a
new requestId after a terminal attempt; reuse the same requestId while pending
or after a lost reply. Existing native cleanup review/delete remains available
for exact selected definitions in the authenticated bound session.

History/output removal, a deletion-only cleanup selector and an ID/owner replay
fence are persisted atomically. Cleanup tracking keeps no prompts, results or
execution settings: only owner/ID/backend/location and, where valid, original
session/marker, schedule rule and an exact prompt digest. It never grants
execution recovery. The same authenticated user can still list and retry cleanup
in the same thread after a context reset or directory change; original generation
and attribution remain unchanged. Live history and execution retain exact generation
checks. Attributed Claude cleanup preserves its supported original-session route
until resolved or explicitly forgotten. DSH cleanup without a supported session-bound retry does not block
context reset. Ordinary chat and backend selection do not gain a new hurdle.
A retry can delete an exact matching attributed Claude
recurring session-only definition and verify fresh absence without recreating it.
Legacy one-shots lack the original native timezone: use explicit native
review/delete first, then retry the managed ID to verify absence. Changed
definitions and siblings are never swept. Missing original session attribution
cannot be invented from a short ID or an empty current session. Unknown native
work remains an explicit cleanup obligation; unknown predecessor work is never
reported stopped. DSH uses its live cancellation handle or previously confirmed
explicit cancellation receipt; without these, history can be removed but native
retirement remains unresolved. Other backends retain their actual capability
limits; the permission to delete is backend-neutral, not a new native API.

From CLI 1.6.245, you can explicitly forget residual cleanup tracking after its
managed history has been purged. Ask the agent to forget the selected residual
tracking, or run `/schedule purge <managed-id,...> --forget-unresolved`.
The tool equivalent is `remote_cli_schedule_purge` with exact `scheduleIds` and
`forgetUnresolved: true`; `all` is rejected. This removes only the selected
cleanup metadata, including entries without original session attribution. It
does not call native tools, confirm native absence, or stop unknown work.
Inspect `forgottenCleanupIds` and the returned `warning`; `complete` confirms
the requested metadata erasure only. Active history must be purged first, and
unsettled native mutations or local work still block forgetting. ID/owner replay
fences survive atomically, including across restart, so forgotten jobs cannot be
recreated. Native cleanup review/delete remains necessary for any actual native
definitions. Sibling cleanup tracking is preserved; forgetting also discards the
selected original-session cleanup route, so it is never an automatic retry mode.

The cleanup ledger is bounded to 1,000 entries and permanent replay fences to
10,000 IDs. Capacity exhaustion blocks further removal explicitly rather than
dropping cleanup routes or replay protection. Durable request receipts are bounded
to 1,000 requests and 20,000 selected-ID references; exhaustion is explicit and
never evicts a retry selection. Catalog format 5 is used once cleanup entries or
production purge receipts are saved and requires CLI 1.6.244 or newer. Formats 1–4 remain
readable. This is CLI behavior; updating only the Router does not enable it.

Native inventory timeouts now identify whether dispatch, invocation or the tool
receipt stalled. Expired read authorizations are released so repeated timeouts
do not exhaust capacity. Mutation timeouts remain unconfirmed until reconciled;
the default deadline is unchanged, and a timeout does not prove task deletion.

Cleanup holds an exclusive session lease and rechecks the complete inventory
before and after exact deletion. Changed definitions, owner, connection, native
host, session, directory, configuration or expiry invalidate the review. The
native `nextFireAt` forecast may advance without changing the definition. Only
session-only definitions (`durable: false`) qualify: native inventory also includes
project-persisted jobs but does not identify their originating session, so those
are shown with an attribution blocker. Other native sessions are never searched;
select the original thread if the expected definition is absent. No jobs are
recreated, and unknown scheduled wakes remain blocked before inference throughout
inspection and cleanup. Native management itself uses model-mediated tools.

Success means verified definition absence on the reviewed current host, not proof
that a predecessor or already-started external work has stopped. Existing admitted
callbacks and sibling jobs are preserved. Exactly attributable managed rows retain
cancellation intent and the observed local absence; unattributable legacy rows
remain unchanged, without fabricated recovery receipts. A new review is required
after reconnect or restart. Native acceptance is Linux-only; macOS and Windows
still require native validation.

There is no orderly schedule handoff for Claude, AGY or DSH, including optional
update optimization. Shutdown performs no schedule model/RPC/proof operation.
DSH retains its separate `/compact` summary handoff. AGY compacts in place.

A cancelled, discarded or refused native occurrence is unsuccessful even when a
separate result frame claims success. Unknown admitted work is disabled for manual
review, never replayed or risk-rearmed. Completed results remain in the local
outbox until an authenticated exact Router acknowledgement. Delivery is not globally
exactly-once: Router deduplication is bounded and process-local, so a crash between
send and acknowledgement can duplicate output. Acknowledgement is not a read receipt.

Updates inspect active turns, queues, results, mutations and cleanup without
preparing a native handoff. Installation failure releases only global update
admission; it does not reconstruct schedules. Non-interactive clients retain
supervisor restart behavior; foreground clients activate an installed version at
the next manual start. Native Linux qualification does not imply macOS/Windows
support, and unqualified DSH recovery remains unavailable.

In the legacy implementation, `/schedule list` and the model list tool inspected native state on demand without
cancelling jobs. Inventory errors preserve existing task state and execution
admission; verified native absence is reported as interrupted without claiming
execution completion. Unresolved cleanup remains visible and requires explicit
cancellation or cleanup. Completed results are text-only in this first adapter.

Schedule and queue cards emphasize task content, with compact status and context
information. Schedule identifiers remain available as secondary references, and
displayed timestamps include an explicit timezone.

When both CLI and Router support schedule cards, creation and list replies offer
**Refresh status** and **Cancel** controls. Cancellation requires confirmation
on the card and is shown as successful only after the original CLI acknowledges
it. Through CLI 1.6.264, refresh could query native state through a Claude management
turn. Current versions read the CLI catalog when the user selects refresh.
These controls apply to the card's original
user, device, and thread even after switching the selected thread or backend.

If an operation times out, its outcome is unknown. Retry confirmation before
assuming the task stopped; failed native cleanup remains retryable. Card controls
are temporary: after a disconnect, restart, or expiry, run `/schedule list` to
open a fresh card. Older peers keep the existing text commands. Completed-result
notifications retain their existing delivery flow; these management cards do not
add task-start notifications or interactive tool approvals.

Use `/schedule cancel <id>` to cancel future firings. Results from occurrences
already tracked as running remain deliverable after cancellation. For a CLI-timed
run, `/abort` interrupts that occurrence and confirmed chat resumes in the original
thread. On a verified Claude native host, it can also interrupt the active native
scheduled batch. The CLI waits for the matching interrupt and terminal evidence
before reporting a stop. Future recurring jobs and confirmed chat remain available.
Aborting a foreground request may also interrupt shared-session work. Cancel
active schedules before clearing the conversation, changing its directory or
sandbox, or deleting the thread. Merely selecting another thread leaves its
executor and schedules running; switching backends or recycling the native
process interrupts jobs. Results appear in the original thread.
With verified native interrupt/lifecycle capabilities and matching host/session identity,
`/abort` interrupts foreground work while retaining its process, conversation,
managed-tool registration and future Cron jobs. Old input waits, approvals and
foreground queues are retired; known foreground-owned native background tasks
receive native stop requests. This is not an atomic all-work stop or proof that
every OS descendant or external effect ended. Already-fired shared-session work
may also be interrupted; fired one-shots are not recreated.

Abort joins the native acknowledgement and matching terminal/lifecycle evidence.
An admitted schedule mutation whose receipt is uncertain keeps its owned handle
and is reconciled on the same host before cancellation succeeds; no CREATE is
replayed. Cleanup uses bounded native inventory/deletion turns and can take longer
than foreground interruption. If settlement remains unconfirmed, the host stays
owned and conflicting work is blocked. Retry `/abort` on that host. `/schedule list`
retains the cleanup record. For explicit destructive recovery after an unresolved
abort, `/clear` (or `/new`) stops the host, loses its session-only schedules and
starts a fresh conversation. There is no automatic destructive timeout fallback.

Startup cancellation, unsupported versions/platforms or missing capabilities use
the existing process-stop path and report that session-only jobs are lost. Native
macOS/Windows retained interruption is not enabled. Reset, destruction and backend
changes still stop the host. Other backends keep their existing abort behavior.

The catalog and pending results contain task text and are local private state.
See the [eight-backend inventory](docs/native-scheduling-inventory.md) for the
native capability and transport evidence behind the adapter choice.

</details>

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

### Cross-backend Delegation

Claude Code, Codex, Pi, AGY, OpenCode, Kimi Code, ZCode, and DSH can each coordinate
independent tasks on any eligible installed backend. From CLI 1.6.142, this
includes the coordinator's own backend: managed workers use independent lane
sessions, never the coordinator conversation. Prefer a different backend for
independent cross-review. Keep talking to your existing thread; its selected
backend collects worker results and answers you. Workers do not create extra
thread buttons, and native backend subagent tools remain unchanged.

From CLI 1.6.210, managed workers receive fixed delegation instructions once per confirmed native conversation. Follow-up tasks keep their own objective, current workspace and checkpoint, external-link warnings, and required outputs. Fresh or unconfirmed contexts receive the full instructions again. Worker conversation reuse is preserved; this does not archive or delete sessions.

From CLI 1.6.211, `/clear` and `/new` request permanent deletion of managed worker native sessions from the previous parent conversation. Worker context reuse remains available until that reset. Cleanup waits for confirmed worker shutdown and never substitutes archiving. From CLI 1.6.212, the Linux cleanup queue also supports newly recorded Kimi, Claude, and Pi sessions with the audited version-3 JSONL format. Kimi uses its native ACP deletion capability; Claude and Pi remove exact owned history paths using durable deletion manifests and verified directory descriptors; Linux procfs must be available. Parent-directory replacement cannot redirect those deletion operations. This is not an OS sandbox, and leaf identity checks and deletion are not atomic against another process running as the same user. New managed Pi lanes use separate session directories. From CLI 1.6.214, Codex cleanup checks the native list/read/delete protocol and returned metadata instead of requiring one CLI version. Compatible releases retain the same ownership, confirmed-exit, and no-native-descendants checks; unavailable methods and incompatible responses leave cleanup pending. Saved cleanup receipts remain usable after an upgrade. From CLI 1.6.215, Kimi cleanup checks ACP protocol and deletion capabilities, while Claude cleanup validates the owned history layout and session identity instead of requiring an exact installed backend version. Unsupported protocols or history formats remain held; existing deletion receipts remain immutable and retryable. From CLI 1.6.216, provably unrelated non-native Codex pointer IDs no longer block eligible worker cleanup, and failures identify a bounded validation stage. Ambiguous records and references to the target still prevent deletion; unrelated pointer files are preserved. From CLI 1.6.217, newly owned OpenCode, AGY, DSH, and ZCode workers also participate in the Linux retirement queue. OpenCode uses native deletion and verifies exact session/event metadata; partial native outcomes remain pending. AGY removes owned conversation history while preserving brain deliverables. New managed DSH workers use a private history namespace without changing their authentication home. ZCode exports required native deliverables before its session-scoped purge. Legacy or adopted sessions without creation receipts remain held. Backend protocol and layout checks replace exact package-version gates. Maintenance processes must also confirm shutdown before cleanup can complete; unsupported platforms preserve history. This removes ordinary resumable history, not forensic remnants in shared caches or provider-side data.

Only sessions with recorded creation ownership and confirmed process-group exit are eligible. Adopted or pre-upgrade histories without receipts, conflicting identities, changed storage roots, unsupported protocols/layouts, and oversized manifests remain held or unsupported. Deletion failures retain their recovery state. CLI 1.6.219 adds Windows and macOS native cleanup primitives; see the current platform requirements below. AGY summary inspection and ZCode owned-history inspection require the optional `node:sqlite` capability; older Node runtimes retain these histories. Pi compatibility is based on its version-3 JSONL session format, not a native Pi installation version check. The adapters have synthetic fixture coverage. Codex 0.165.0 list/read/delete and exact missing-target retries were also checked with synthetic histories in an isolated native home, without model calls or real user histories. Isolated Linux acceptance also exercised OpenCode 1.19.5 deletion after checkout reclamation, an AGY 1.5.0 executor turn and cleanup, DSH 0.2.1-rc.5 native executor creation and persistence, and an official ZCode source build for no-model creation, purge, exports, and retry. These are compatibility evidence, not package-version gates. Authenticated native-backend acceptance on macOS/Windows and an installed Pi backend remain unverified. Task results, code artifacts, exports, and recovery records are retained. Cleanup removes resumable native history; it does not promise forensic erasure of shared diagnostic logs or caches. This is local CLI behavior; updating only the Router does not enable it.

From CLI 1.6.219, managed child-session cleanup uses bundled Node-API helpers on Windows and macOS. Windows starts the backend only after a private Job admits its launcher, and deletion waits for the retained Job to report zero processes. macOS verifies the managed process group with native process identities and kernel absence checks. History deletion and artifact reads use held directory/file handles instead of re-resolving absolute paths. The package includes x64/arm64 helpers for Windows/macOS and Linux x64. From CLI 1.6.222 it also includes Linux arm64, enabling native output-file snapshots on that architecture. Installation does not compile or download helpers. Native Windows arm64 requires Node.js 22 or newer; other bundled targets retain Node.js 18 compatibility. Building helpers from source uses Node.js 24 and the platform C toolchain. Missing helpers, incompatible history layouts, unresolved writers, and interrupted launches without exit evidence retain their history. Existing Linux behavior is preserved. macOS/Linux process groups do not contain deliberate group escape or writers launched through external services. Workspace disposal is a separate feature and retains its existing platform policy. Native fixture CI executes deletion, writer shutdown, recovery, and artifact preservation on Linux x64/arm64, macOS x64/arm64, and Windows x64/arm64. A separate packaging job verifies all six required platform/architecture helpers before publication, including their source and binary hashes. Real backend authentication and live messaging acceptance are separate from native fixture CI.


```text
/delegation
/delegation on
Ask Pi to inspect the relevant files, ask Codex to implement the agreed fix,
then ask Claude Code to review it. Check a result when useful, or return after
dispatch and let Remote CLI wait and resume the coordinator automatically.
/delegation off
/delegation reset
/delegation reset codex
```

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

From CLI 1.6.121, delegation is **on by default** for new and existing threads
without a saved preference. A saved `false` remains off; `/delegation off`
explicitly opts out and `/delegation on` enables it again. No historical thread
migration or conversation reset is required. The preference survives backend
switches, conversation resets, and CLI restarts. Default-on makes delegation
tools available; it does not automatically start workers. Explicitly disabled
threads skip managed tools, prompt changes, and delegation admission checks.
Install, authenticate, and select a working model for each desired backend
first. Discovery checks its configured executable; authentication and remaining
quota are checked only when a task runs. Upgrade and restart the local CLI to
obtain the new default. Existing Routers remain compatible; upgrading only the
Router leaves an older CLI's default unchanged.

When enabled, each `(parent thread, worker backend, workspace generation)` owns
isolated worker conversations. Git workers use separate reusable worktrees.
In non-Git directories, independent reviews use a pool of conversations
separate from the single lane for exclusive tasks. All worker conversations
are separate from the parent's direct conversation.
A worker process stops after every task and must confirm exit before reuse.
The parent thread's saved model and reasoning effort for the target backend
apply whenever a worker starts; native backend support still governs effort.

From CLI 1.6.130, Git workers use detached task checkouts under private local
storage. Each task starts from a snapshot of the delivery repository,
including staged, unstaged, and nonignored untracked changes without changing
the user's index. All accepted tasks in a cohort share that baseline; after
artifact integration, the next task captures the updated delivery workspace.
Earlier conversation context may be stale, so workers are told to re-read files.
Private `refs/remote-cli/*` keep input and output checkpoints outside normal
branches and tags; do not publish these refs or use a mirror push. From CLI
1.6.139, snapshots and checkout verification have no fixed repository size or
file-count limits. Git command deadlines and buffered-output limits still apply.
From CLI 1.6.140, checkpoints reject `assume-unchanged` and `skip-worktree`
entries rather than silently omitting edits. Resolve hidden index flags and sparse
checkouts explicitly before delegating or integrating; the CLI never clears them
in your index. Worker files that cannot be captured remain for manual recovery.
From CLI 1.6.141, initialized local submodules and embedded repositories
contribute their staged, unstaged, and nonignored files to private snapshots.
Workers see ordinary files in one worktree; nested Git metadata and histories
are not copied. Explicit integration updates working files while preserving
every source repository's HEAD, index, and gitlinks. Uninitialized submodules
remain empty and do not prevent review of other code. Populating them or creating
nested Git metadata in a worker preserves its checkout for manual recovery.
Nested worktrees sharing an ancestor repository, external Git metadata pointers,
partial clones, and nested-local filter commands require explicit recovery or
exclusion. Existing system/global Git configuration remains trusted, as for the
selected repository; worktrees are not a sandbox. Git transfer deadlines still apply.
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
Existing conflicts, unsafe links, known untracked credential files, unsupported
filesystem entries, and broken Git metadata stop setup rather
than falling back to shared parallel writes. The repository root must also pass the protected-directory check. Unsupported repositories fail delegation setup, not ordinary backend
execution. Standard Git configuration, including clean filters, still runs;
captured tree entries are also validated after filtering. Integration patch output is
bounded to 32 MiB. Larger patches require manual integration. Ignored files,
dependencies, and local environment files are not copied; prepare dependencies
inside a worker checkout when its task needs them.

Task success does not merge files. After all accepted workers finish, the
coordinator uses `remote_cli_integrate` to inspect an owned artifact and its
delivery revision, then explicitly apply or retain it. Apply requires the exact
revision, checks conflicts in a separate integration worktree, and changes
working files without staging, committing, or pushing. Conflicts leave the
delivery directory untouched and report a preserved recovery directory.
Before applying files, private recovery refs preserve both the current working
tree and the intended result. An interrupted or failed application may have
changed files: inspection exposes those refs and blocks automatic reapplication
until manual recovery or explicit retention. Verify working and staged changes
with `git status` before delivery; application does not update the index.
Changes outside the selected subdirectory require manual recovery or retention.
Failed/cancelled partial output remains recoverable; the disposable policy below
automatically retains verified captures. Retain declines integration and keeps
the immutable artifact, while eligible temporary checkouts may be reclaimed.
No-change tasks need no integration. Pending artifacts and unknown dirty files
prevent lane reuse.
Before a reusable lane starts again, its checkout moves to a fresh baseline,
including integrated sibling changes, while its native conversation continues.
From CLI 1.6.135, a successful pending artifact also counts as delivered when its
recorded output snapshot commit is an ancestor of the delivery workspace's HEAD.
Later reverts do not reopen delivery. Guarded inspection, ready-lane admission,
and idle turn closure recognize this history automatically and persist the
observed HEAD. Admission only updates metadata; inspection and idle closure may
attempt safe reclamation. Explicit retention and unknown/failed/recovery states
are preserved. Copies, cherry-picks, squash merges, or matching files alone do
not establish ancestry; patch-only apply remains the other delivery mechanism.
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

From CLI 1.6.136, successful coordinator completion also requires a code-enforced
artifact closeout check for current Git workers and durable unresolved artifacts
from the matching thread and workspace generation. The CLI
waits for tool calls and worker cleanup, recognizes historical delivery, and reads
validated durable receipts; reading a result or claiming completion is not enough.
No-change, applied, and explicitly retained artifacts pass. Pending changes,
failed collection, unavailable records, and unretained recovery state remain
unresolved until verified closeout. From CLI 1.6.317, each unresolved artifact permits
at most two offered automatic closeout rounds, with a request-wide safety cap of 26
closeout continuations. Disposed stages do not consume a fresh artifact's allowance.
Attempts are keyed by task ID and never reset within the request, including status
changes, reappearance, new workers, or partial progress. Result-only continuations
and model retries do not spend closeout attempts. Completed worker work, the original
request, and attachments are not replayed. The first continuation is immediate;
unchanged obligations use bounded backoff. Checks run again after waiting.
An exhausted obligation stops the request and identifies both exhausted and blocked
artifacts; manual recovery and quarantined workspaces keep their separate safety stops.
Files, artifacts, and recovery evidence remain preserved for explicit later handling. From CLI 1.6.298, when the only remaining
obligations are missing artifacts whose checkouts are explicitly preserved for manual
recovery, the request ends with an error identifying those tasks. Review them locally
with `remote-cli delegation storage scan`. Other actionable artifacts are handled first.
From CLI 1.6.305, unconfirmed worker cleanup that quarantines the delivery workspace ends automatic closeout immediately with a failure and the affected task IDs. No further model rounds or artifact actions are attempted in that request. Files, pending artifacts, recovery evidence, and workspace guards remain intact. From CLI 1.6.308, when the executor supports managed process-group exit confirmation, the CLI performs bounded background exit re-probes on the same owned executor handle (also triggerable via `/abort` or a subsequent execution check on that workspace, without ever signaling a raw stored PID); once exit confirms, post-exit finalization resumes once, global capacity and workspace leases are released, and queued tasks proceed without requiring a CLI restart. Backends without process-group confirmation, unconfirmable OS hangs, live foreign writers (which block execution host-wide), and uncertain ownership metadata (such as legacy placeholders, corrupted records, interrupted reservations, or Windows pre-reboot child journals) remain fenced until resolved or rebooted. Also from CLI 1.6.308, historical pre-collect missing-artifact lanes from prior CLI lifetimes (strict `ENOENT` with an existing `artifacts/` directory, dirty lane state, no holds or live ownership) are silently retired via a durable metadata-only sidecar bound to `(laneId, taskId)` without deleting files or bypassing the closeout allowance for real pending or recovery artifacts.
From CLI 1.6.350, if a non-Git task times out while waiting for its first worker
lane, the CLI keeps the workspace reserved until it confirms that setup stopped
before launch and any late lane was safely recorded. You can then continue in
the same thread. Interrupted tasks stay stopped. Other workers with unconfirmed
exit still block conflicting work.

During automatic retries the request stays busy and queued work
waits. Use `/abort` to stop, or `/clear` to retire the conversation; shutdown also
cancels a pending wait without another model turn. Unrelated backend failures keep
their existing failure/recovery behavior. Worker-launch and tool-call admission
limits still apply across every continuation; exhaustion does not authorize
extra calls, automatic integration, or discarding unavailable records. Retaining output is a deliberate decision
not to integrate, not proof of delivery. Disposable checkout cleanup preserves the retained artifact. The check
does not certify functional correctness, force cleanup, or replay old requests.
Ownership coordinates cooperating CLI processes, not unmanaged programs; keep
external writers out of worker checkouts. Checkout reclamation runs locally
and requires a CLI upgrade. The Router protocol stays unchanged.
A worktree isolates checkout files, not OS permissions, Git configuration,
external tools, or access to other directories. Git is never initialized
implicitly for a non-Git directory.

`/status` shows `Delegation: on/off (current thread)` for the thread receiving
the command. Reading this setting does not initialize delegation or start workers.

CLI 1.6.94 and newer show each finished worker as a result block in the existing
reply card, with a colored status label, backend name, short task description,
and elapsed time. Failed, timed-out, cancelled, and interrupted tasks include a
bounded reason; the coordinator still receives the existing task result. This
uses the existing text stream and works with older Routers. It adds no probes,
cooldowns, retries, or changes to ordinary non-delegated sessions.

CLI and Router 1.6.103 and newer show tool progress in a nested worker panel.
With CLI and Router 1.6.106 and newer, the panel uses the latest bounded
assistant response text as its current activity, shows a concurrently active
tool separately, and includes elapsed time and the last real tool activity. A
display update is flushed before a following tool event so a brief update is
not lost. CLI and Router 1.6.107 and newer present that response as a primary
two-line activity block, with the active tool and timing shown as secondary
information. It refreshes elapsed time at a low frequency while the worker
remains active. Raw tool output and reasoning are excluded from latest-text
snapshots; assistant response text is escaped and bounded. Text snapshots never
extend worker liveness timeouts. The latest-text capability is negotiated
separately: peers without it keep tool-only nested progress, while peers without
nested progress keep the existing start and terminal-result blocks.

Router 1.6.108 and newer render the bounded final worker result as Markdown
inside the existing collapsed panel, preserving headings, paragraphs, emphasis,
lists, links, and code blocks. Worker-supplied HTML and Feishu tags are displayed
literally; links are limited to HTTP, HTTPS, and email, and images become captions.
The result remains a bounded preview, and cut code fences are closed for display.
This rendering change requires only the Router upgrade and no protocol changes.

Router 1.6.109 also renders Current activity as bounded Markdown, separate from
tool and timing metadata, and labels Recent activity with a clipboard icon.
CLI 1.6.109 includes unfinished sentences and lines in its latest assistant-text
snapshots, coalesced at the existing 2.5-second cadence instead of waiting for
a completed sentence. Only actual assistant response text appears; waiting for
the backend to emit text still shows a fallback, and snapshots do not extend
worker liveness timeouts. The Markdown and icon updates require the Router;
the unfinished-text update requires the CLI. The wire protocol is unchanged.
The CLI also prefixes the result-arrival notice with a puzzle piece emoji (🧩).

Router 1.6.111 keeps each worker's purple robot icon, compact backend name,
number, and status on one header row on mobile, without a duplicate AI badge.
Tool-only activity shows the tool directly; timing stays concise, and detailed
tool timing remains inside the activity fold. Latest updates, result excerpts,
failure reasons, and input requests
stay visible; only activity details default to collapsed. Tool start/result
events share one log entry, and tool issue counts remain visible even after
older entries leave the bounded log. The last-update indicator includes actual
text and tool events, never timer refreshes. Missing terminal output retains
the last activity with an explicit non-result label.

The same safe Markdown renderer handles activity, results, and prompts, including
small tables. Tables share the existing whole-card budget; cut or oversized
tables fall back to readable text without adding missing data. Activity previews
retain the latest words, including the full negotiated text snapshot. Result
excerpts remain bounded, not full transcripts. These presentation changes need
only the Router upgrade, with no new CLI payloads or formatting instructions;
older clients retain their negotiated tool-only or legacy progress behavior.

CLI 1.6.111 excludes protocol-tagged thoughts from ordinary streaming text,
final output, and delegated result summaries for Kimi Code, OpenCode, and ZCode.
ZCode uses its native app-server adapter, not ACP on the wire. Existing model
thinking and effort settings are unchanged; ordinary response text,
permission prompts, questions, images, plans, and tool events remain available.
This requires a CLI upgrade and does not change the wire protocol. Codex
reasoning summaries, Claude's legacy thinking events, and tool-update deduplication
are separate behaviors and are unchanged by this release.

Use `/delegation off` for threads that should keep ordinary execution without
managed tool registration, prompt prefixes, or delegation workspace admission
checks. Their ordinary process handling and session output remain unchanged,
apart from removing previously owned tools. Disabling an implicit default
before any tools have been registered does not reconfigure unused native
sessions.

After a thread has used delegation, `/delegation off` removes its managed tools.
The CLI records which backends need cleanup, including after a restart or a
backend switch. Cleanup also runs before native slash commands can resume such a
session. Removing tools may recycle that backend process once per executor
instance; it preserves the saved conversation and does not repeatedly restart
an already cleaned process. Backends never used for delegation skip this cleanup.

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

From CLI 1.6.357, if a cleared AGY worker has incomplete archives, the CLI
can select another ready AGY worker in the same pool. It reports the change
and preserves the old files. Starting an independent worker requires verified
ownership and exit evidence. If creating a replacement session after Clear
times out, the CLI leaves that worker untouched. Only a separate, verified
AGY session in the same pool can take a new assignment in this case.
A restored selection or conflicting ownership still blocks the operation.

If an older process exit remains uncertain, **Clear context** can detach the
current AGY worker after verifying its session, closed policy and process
exit. The CLI retires that worker and keeps its native history. This does
not confirm the older exit or authorize deletion.

From CLI 1.6.356, **Clear context** also archives the AGY worker's continuation
proof. If an earlier CLI acknowledged the clear but left that proof behind,
the next assignment can finish the clear after verifying the original session,
its archived selection and process exit. A mismatch keeps the history protected.
No earlier task is replayed. For AGY hook failures, the local CLI log records
the failing stage and a diagnostic code without including request or chat text.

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

Backend switches and toggling `/delegation` preserve worker context unless
`/clear` or `/new` was used. `/cd` starts a new workspace generation and discards
the old lanes. `/delegation reset` discards every lane in the current thread,
while `/delegation reset <backend>` discards only that backend's lanes.
`/thread delete` removes eligible worker lanes. For an idle thread, historical
non-AGY lanes already awaiting native deletion without a recorded session identity
can be retained immediately after a parent reset. While worker deletion remains
unresolved, the thread's task records are kept for their normal retention period.
Completed deletion receipts alone do not retain task records or trigger a warning. This does not confirm that a
worker exited or authorize reusing or deleting its history.
If lane cleanup fails, reset or thread deletion reports an error and retains the
pending lane record for retry. The CLI retries explicitly pending cleanup on
startup; it does not automatically delete a lane from a worker whose process
exit could not be confirmed. Check that the worker has stopped before retrying
cleanup in that case.
If cleanup fails after `/cd`, the directory change still succeeds and the
response reports the pending lane cleanup separately.

The shared Router can be upgraded before local CLIs. This feature keeps protocol
version 1 and its existing command, tool-progress, and response formats. Older
CLIs continue their existing workflows; delegation requires upgrading the local
CLI and enabling it in that thread. CLI and Router package versions need not
match to connect. Optional approval cards, task recovery, and nested worker
progress remain negotiated per device, so newer and older CLIs can share one
Router.

The coordinator receives registered tools through MCP or an explicitly loaded
Pi extension. OpenCode and Kimi use ACP session MCP servers; ZCode uses its
native app-server session MCP servers. AGY uses an isolated per-thread MCP
configuration restored on opt-out, and inherits its bridge credentials only
through the process environment. No skill installation or global backend
configuration change is required. ZCode's session MCP override replaces custom
user-configured MCP servers while delegation is enabled; its native and plugin
tools remain available, and opt-out restores the normal MCP configuration.
Each worker receives a self-contained task,
uses the parent's working directory, and has an independent conversation. The
coordinator must include needed context; past messages and image attachments
are not copied automatically.

Worker progress appears as a task in the existing reply card. Results return
to the coordinator for its final answer. The CLI suppresses coordinator prose,
plans, and images while results are missing from the active execution; program-owned progress
and genuine approval/question prompts remain visible. If the coordinator returns
early, the CLI keeps the request busy, waits for terminal results, and resumes
the same coordinator session with those results before releasing the queue.
The original request and image attachments are not sent again. The combined
continuation data is capped at 64 KiB, preserving every task's identity and status;
individual results remain available through the result tool, subject to the
per-task limit below. A coordinator that
successfully processed every result finishes normally without an extra turn.

CLI 1.6.89 and newer retain results until the coordinator execution succeeds.
Existing model recovery and automatic compaction can retry a result continuation
if that execution accepted no new worker launch. The retry uses the same result
batch, without restarting completed workers or resending the original attachments.
If the reply still fails, the card includes bounded completed worker results as
plain text, alongside the failure. This fallback does not provide automatic
recovery on a later request or guarantee delivery across disconnects/restarts.

Child approvals and questions use the existing card/text input flow, tied to the
original user and worker. Worker approval cards omit Remember; configure persistent
grants on the real thread. `/abort`, CLI shutdown, and coordinator failure cancel
unfinished workers without automatic continuation. An execution that launched
a new worker is not replayed after failure. Abort and shutdown suppress the
failure-result fallback as well as further continuation.
Cancellation does not undo existing edits.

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

Git workers can run concurrently in isolated worktrees under the same
limits. Further tasks report `queued` and start in FIFO order as capacity
becomes available. Each accepted task has its own result and cancellation.
A failure or cancellation normally leaves siblings runnable. A plain-text reply is refused when several workers need input; use
the specific approval card or request ID instead.
The cumulative limit is 12 accepted tasks across all coordinator continuations
of that request, including failures and cancellations. A queued task expires
one hour after admission without extending any other task's deadline. Queue
status uses existing notice text; a worker progress card starts only at actual
dispatch. The workspace remains reserved until the queue and active workers
are finished. Other requests with overlapping workspaces or no initial global
execution slot are rejected, not placed in a cross-request queue.
This local CLI change works with existing Routers and does not add peer messaging
or change native backend behavior. Sibling results are not explicitly forwarded;
a reused same-backend lane retains its own earlier task context. Uncertain native
startup or exit retains its occupied global slot until the CLI restarts.
From CLI 1.6.140, managed Git preparation, repository-lock waits, and artifact
collection do not consume the native startup/stop deadline. They retain their
slot and source reservation until they settle, including after cancellation.
Collection failure after confirmed exit preserves the affected lane and files
without blocking the whole source workspace. Individual Git command deadlines
still apply; cancellation can wait for an in-flight Git operation to finish.
From CLI 1.6.159, delegated `git worktree add` and `git checkout` commands have a 120-second deadline per command. Other Git commands, including worktree listing/removal and nested object transfers, retain their 15-second deadlines. Git command timeout errors show the operation, elapsed milliseconds and deadline without paths or checkout references. Preparation remains pending until the Git child exits; cancellation can wait for this bounded cleanup, and the existing task ID remains available for polling.

From CLI 1.6.193, a failed or timed-out nested Git transfer disconnects its input pipe and drains pending output before awaiting both child exits. This prevents a full pipe from keeping delegation cleanup pending after the processes have exited. Partial transfer data is removed only after both children close; unrelated temporary directories remain untouched. Upgrade the local CLI for this fix; a Router-only upgrade does not change local Git handling.
During slow Git preparation or finalization, launch/cancel tools return the
accepted task ID and pending status within their response budget. Poll that ID
with `remote_cli_result` instead of resubmitting; a cancellation acknowledgement
does not mean the worker workspace has already been released.
From CLI 1.6.100,
a task stops after 15 minutes without a worker tool callback. While one or more
worker tools are active, that callback-silence window is 45 minutes; it returns
to 15 minutes after all active tools report results. Only `tool_use` and
`tool_result` callbacks refresh these windows; text streaming does not. There is
no fixed total duration cap: continued tool callbacks let a worker continue, and
`/abort` remains available to stop a pathological task. From CLI 1.6.95,
intermediate text and tool-result volume does not abort workers; the delegation
manager does not retain those intermediate
outputs. Each returned result is limited to 32 KiB. Oversized result text keeps
its beginning and end, marks the omitted middle, and sets `truncated: true`
without changing the worker's success or failure status. Combined continuations
use the same truncation policy within their 64 KiB budget. These limits bound
retained delegation results, not the backend's own output buffers.
With CLI and Router 1.6.167 or newer, terminal Worker card excerpts retain up to
4 KiB of UTF-8 text. Excerpts containing standalone omission markers are shown
as escaped plain text with a separate explanation rather than interpreting
contextless Markdown fragments. Intact result Markdown is preserved. Upgrade
both peers for the larger preview; newer Routers also safely display older
CLI omission markers. Older or unknown Routers keep the legacy 1000-byte
head/tail summary, including after reconnect. The 32 KiB result and 64 KiB
continuation limits stay unchanged.
Other requests with overlapping source repositories are rejected. These
reservations restrict delegation-enabled threads and workers; opted-out ordinary
threads retain access to their workspace. They do not lock files against those
threads, native parallel tools, or external editors. Non-Git shared directories
must not be edited concurrently with a worker. Git workers must keep changes
inside their owned checkouts; explicit integration waits for every accepted
worker and revalidates delivery ownership. No peer messaging, recursive
delegation, automatic Git commit, or remote push is introduced.

Workers follow the coordinator's effective remote-cli sandbox policy. The default
`inherit` mode launches unrestricted workers when the coordinator has no sandbox,
even if the target backend has separate saved sandbox settings. This does not
change those saved settings or other backend approval options. For research
tasks, use `inherit` and put any no-write requirement in the objective; such an
instruction is not an enforced sandbox. Unrestricted coordinators can choose
installed, authenticated workers on any eligible backend, including their own,
but cannot request `read_only` to enable a new worker sandbox.

A sandboxed coordinator has no eligible managed workers in this release,
including on its own backend. Preserving a restricted policy across independent
worker identities and worktrees remains deferred; backend equality alone does
not establish sandbox equivalence. Discovery reports `worker: false` with a
reason, and launch requests are rejected without weakening saved sandbox
settings. `read_only` remains a recognized compatibility value but is unavailable
under this policy. Native backend task/subagent tools are not changed by these
managed delegation rules; their availability depends on the backend.

All 64 directed backend pairs, including eight same-backend pairs, are covered
at the task-manager boundary with mocked executors. Same-backend Git concurrency,
shared reviews, exclusive writes, cancellation, and context-reset ownership have
regression coverage. This is not a live provider validation of those pairs.
Earlier live model delegation verified the original Claude Code/Codex/Pi matrix.
The four additional adapters have protocol and lifecycle tests; ZCode also
passed live MCP tool registration. Their live model tests
were blocked by missing local authentication (AGY, OpenCode, Kimi) or an unset
model (ZCode), so those model combinations and native persisted-session
restoration remain unverified.

Router reconnection uses the existing parent task recovery and approval replay;
disconnected progress is not buffered. Restarting the CLI marks retained queued or running
task records interrupted and never automatically repeats them. Records under
`~/.remote-cli/delegation/` retain at most 200 completed tasks for seven days.
If worker shutdown cannot be confirmed, its workspace stays blocked for
subsequent delegation-enabled work until the worker is stopped and the CLI
restarts. Opted-out ordinary threads are not blocked by this reservation.
If the initial task record cannot be written, the CLI refuses to start the worker.
For Pi, an unconfirmed RPC exit also blocks a new Pi process from starting and
is reported in timeout or abort errors.

For Pi, `/clear` and `/new` reset the conversation without bypassing pending
process cleanup. A replacement session waits for all previous Pi processes
owned by that thread to exit. If cleanup fails, retry after the old process
has exited; repeating a context reset does not remove this protection.

### Multi-session (Threads)

Start multiple independent sessions simultaneously.

| Command | Description |
|---------|-------------|
| `/thread list` | List all threads and their status |
| `/thread new [name]` | Create a new session thread |
| `/thread delete <name>`| Delete an idle thread |

*Tip: Reply directly to a card message from a specific thread to continue the conversation in that thread.*

**Session resume implementation status (1.6.164):** Enable `sessionSharing.enabled` locally and restart the service. `/resume` (`/r`) lists current-workspace Pi, Codex and Claude Code metadata without starting a backend; tokenized menus support page/search and expire after five minutes. Only Pi can connect: select or use `/resume id`, then confirm. Every adopted remote turn reloads and verifies the same native file so local updates are picked up automatically. There is no `/session release`; `/session` shows the binding and `/session detach` confirms a fresh conversation while preserving history. Pi foreground `/new` and `/clear` keep old sessions for `/resume` and allocate independent new IDs; they do not create another Feishu thread. Selection drafts do not redirect ordinary messages until connection succeeds. Fresh foreground names use the native session ID rather than the thread ID; reopening a saved file does not overwrite its name. Worker/metadata cleanup is unchanged. Pi windows may remain open, but use only one side at a time and run native `/resume` before returning to a local window. This is not concurrent collaboration, automatic local refresh or writer locking. Other backends cannot connect yet. `remote-cli session show --thread <name> --backend <key>` prints local-only reopen guidance.

From CLI 1.6.165, Pi connection and detach confirmations exclude simultaneous settings/context mutations and reject queued work, active delegated tasks, and automatic updates. One daemon reserves a selected Pi file before startup; successful connection/detach requires pointer persistence. Failed writes keep the previous association. Uncertain process cleanup keeps the selected file reserved; confirm Pi has exited before restarting the client to clear that quarantine. Discovery respects `PI_CODING_AGENT_DIR`, and Pi local reopen commands quote file paths. These guards do not lock unmanaged terminals or other CLI instances. Claude Code and Codex catalogs remain read-only; their executor, settings, and history behavior is unchanged.

Streaming response cards and every continuation card keep their thread heading visible while text and tools are still arriving. With both CLI and Router 1.6.113 or newer, the CLI sends the actual thread name and working directory before backend output starts. A newly created card may briefly show `Resolving thread...` until the CLI confirms the context. This uses an optional negotiated capability: older peers remain compatible, but an older CLI may only supply the thread name in its final response.

Router 1.6.348 keeps the usual response card limits. When Feishu rejects a page with `230099` and `ErrCode 200800`, the Router first tries to split that page. If needed, it removes duplicate diff coloring while keeping the copyable preview, then simplifies the formatting. If earlier details still fail, it tries to send the final answer on a separate card with a notice about the omitted details.

### Backend Switching

Backend selection supports both global and per-thread modes:

| Command | Description |
|---------|-------------|
| `/backend` | List installed backends and show the current thread's effective backend |
| `/backend <index>` | Switch all threads to the selected backend and clear per-thread overrides |
| `/backend <index> @` | Switch only the current thread to the selected backend |
| `/backend default @` | Clear the current thread's override and follow the global backend |

The backend index follows the order shown by `/backend` (Claude Code, Codex CLI, OpenCode CLI, Kimi Code CLI, ZCode, Pi, then AGY CLI when installed). Per-thread backend choices are persisted in `threads.json`. Different threads can use different backends and execute concurrently. A backend switch is rejected while the affected thread is running; a global switch is rejected while any thread is running. Backend session data is preserved when switching, so returning to a backend can resume its previous session.

When switching back to AGY, send an ordinary Feishu message in the original thread to continue an eligible saved main ACP conversation. A legacy stream-json selection still requires the explicit reset described above.

**AGY data separation (not a security boundary)**: each thread redirects AGY's HOME to `~/.remote-cli/agy-homes/<threadId>`. Authentication, configuration and program entries are linked from the original HOME; conversation storage is private to the thread's default lookup. Tools retain OS-user access, including access through those links, and inherit the changed HOME. This affects shell home expansion, Git/SSH configuration and caches; it is not a filesystem sandbox. Thread-local credential replacements are preserved rather than copied back to shared credentials. Existing histories are not copied or automatically migrated. Legacy selections require explicit `/clear`; saved main ACP selections remain subject to ownership refusal even without a schedule journal. Exact thread deletion remains stricter than selection reset and may refuse unconfirmed ownership. Other backends retain their existing behavior.

From CLI 1.6.347, AGY threads and workers link the available login files
in `~/.gemini/antigravity-cli/` before startup and when listing models in
an existing profile. This includes `antigravity-oauth-token`,
`antigravity-oauth-token-unified` and the `antigravity-oauth-token-unified-session`
marker. AGY uses the marker to select unified login even when the credential
is in the system keyring. If a thread has a local credential or a live link
to another profile, the CLI leaves its login intact and adds no new login
links. Check the selected account before reconciling divergent profiles.
The default storage preference is unchanged.

### Command Queues

Each thread executes one command at a time because Claude Code, AGY, Codex, OpenCode, Kimi Code, ZCode, and Pi sessions are sequential. If a normal message is sent while its thread is busy, remote-cli shows a Feishu confirmation card instead of queueing it immediately. The message is queued only after clicking **Add to queue**; clicking **Cancel** or waiting for the confirmation to expire discards it.

While a task is running, send plain text in the same Feishu thread. Choose **Add to current turn** to update the running task, **Add to queue** for a separate task, or **Cancel** to discard the message.

From Router 1.6.351, the confirmation card changes color and shows the result in place. A short text receipt is sent only if the card update fails. CLI 1.6.351 also reports the queue position at confirmation and flags a paused queue. Use `/queue continue` to resume it.

With CLI and Router 1.6.339 or later, **Update accepted** means Codex accepted the instruction for the original turn. From 1.6.340, Claude Code and AGY allow one update per eligible foreground execution. **Update sent** confirms dispatch only. The backend may finish its reply before processing your update. Follow progress on the original execution card. An update cannot stop a running command or undo changes.

The extra button requires an active supported chat. Claude Code must report message lifecycle events and AGY must have an active ordinary ACP request. Attachments, pending approvals, scheduled runs, delegated workers and native goals are excluded. A stale card cannot target a later task. If delivery is uncertain, check the original task before resending. The CLI never retries or queues an update automatically.

With queue-start notifications, the confirmation card changes to **Task started** when the queued task begins. A new execution card then appears at the bottom of the chat with the thread, working directory, task preview and remaining queue count. Progress and results stay on that new card. Older clients without queue-start notifications still need a separate waiting card. Queued work remains in memory and does not survive a service restart.

`/queue` lists active and pending queues. `/queue clear` removes confirmed and awaiting-confirmation messages for the current thread. When interrupting ordinary foreground work, `/abort` clears that thread's queue. A message sent while abort cleanup is still running waits for cleanup and then starts normally, so it is not discarded with the old task. Backend or execution-context changes are rejected while a thread is busy, and a successful backend switch clears affected queues. `/thread list` and `/thread new` are not blocked by a busy thread because they do not touch its execution context; the **+ New** card button therefore works even while the default thread is running. When the active task finishes, the first confirmed queued message starts even if the active task ended with a backend error such as model capacity. If a task that was taken from the queue fails, the remaining queue pauses; use `/queue continue` to resume or `/abort` to discard the remaining messages. Queues are in-memory and are discarded on service restart.

From CLI 1.6.334, `/queue` and queue confirmation prompts show how many
scheduled occurrences are waiting even when the executor is idle. To keep all
waiting work in order after a failure, use `/queue continue`. For an idle paused
queue, `/abort` and `/queue clear` discard waiting chat messages and lift the
pause. They report the retained scheduled occurrences, which can then run.

New messages cannot bypass confirmed work already waiting in a thread queue, even when the executor is idle. They require queue confirmation and join behind the existing work. If a queued task fails, its error card explicitly reports that the remaining queue is paused, with confirmed and awaiting-confirmation counts. Use `/queue continue` to resume in order, or `/queue clear` to discard pending work. A failure with nothing left waiting does not pause future messages. Queue positions count confirmed waiting messages, excluding the running task; the confirmation card shows the count before the new message is added.

Interrupting a scheduled occurrence preserves confirmed chat. Queue buttons apply to the original card, thread, and device binding. If the card has expired, use `/queue` on that device to inspect pending work. After disconnect, the CLI resumes confirmed chat when the Router verifies the same owner and binding. Queued work expires if the binding changes or the Router is too old to verify it on reconnect.

On startup the CLI can restore a damaged configuration or thread catalog from a verified local copy. If the device and a permitted working directory are known but the original thread catalog cannot be recovered, chat starts with separate thread IDs. The CLI preserves the old history. If device configuration cannot be verified, the CLI stays disconnected.

### Execution Card Status

From Router 1.6.352, the title identifies the thread and the state of that reply. Blue means **Running**, orange means **Awaiting confirmation**, green means **Completed**, and red means **Failed**. Grey labels identify stopped or skipped requests and interrupted or disconnected streams. A disconnected stream may resume on a recovery card. **Stopped** requires a cancellation report from CLI 1.6.352 or later. Background cleanup may continue.

For a long reply, read the status on its last page. Earlier pages have grey **Part 1**, **Part 2** and similar titles. Switching threads or paging through Files keeps the reply's original status.

From Router 1.6.354, a clock (⏰) marks scheduled results on every page. A purple **Scheduled** title identifies the result, and the footer confirms completion. Failed results keep a red title. Stopped, skipped or interrupted results and earlier numbered pages keep grey titles. The **⏰ Scheduled Tasks** management card stays purple when you refresh it or browse task history. Its status labels describe each task.

### Code Change Previews

From Router 1.6.145, each foreground tool call and its matching result share one collapsed row. The result updates the original row in place instead of adding a second disclosure. Expand it to view Input and Result previews. Independent calls remain separate; missing or placeholder IDs and orphan results are preserved without guessing a match. A new invocation after a completed result gets a separate row even if an adapter reuses its ID. This presentation works with the existing CLI protocol and does not change worker cards or approval flows.

From Router 1.6.146, all foreground tools, including Bash, use the same compact heading: a gray `•` for a successful result, `⏳` while awaiting a result, or gray `×` for a failed result, followed by the tool name and an optional short description or file basename. Raw commands are not used as fallback headings. Full tool IDs and explicit status labels remain inside the expanded details. Card splitting recursively counts the actual nested elements, including collapsed previews and reserved activity/footer controls; a tool row is not counted as one node.

CLI and Router 1.6.147 prefer meaningful per-call descriptions or titles before file basenames. ACP call/update titles and explicit AGY/Pi parameter labels survive tool mapping. Terminal-only titles do not synthesize another tool call: results update the original row's status/output and preserve its existing label. Labels are optional, literal and bounded, may remain in the backend's language, and do not create extra card elements. Generic tool-name titles are omitted. There is no model-generated fallback, automatic translation, command-derived heading, or association with execution-wide activity. Existing Claude input descriptions and Codex file-name fallbacks remain supported. Upgrade both peers for newly forwarded labels; older Routers ignore the additive fields and older CLIs keep their existing input-label and basename behavior.

From Router 1.6.148, the status symbol is always a dot (`•`): green for success, blue while awaiting a result, and red for failure. This replaces the pending hourglass and failure cross without changing per-call labels, expanded status text, asynchronous in-place updates, or card-node counts. The color change alone does not require a CLI protocol update.

CLI 1.6.149 also forwards AGY's native per-call `toolSummary`, falling back to `toolAction` when no nonempty description or summary is available. Codex's structured `commandActions` provide labels such as `Read config.ts`, `Search files`, or `List directory`; reads expose only file basenames, never complete paths or search arguments. Compound descriptions fit the existing 60-character heading, shorten individual labels, and reserve any omitted-label count before rendering. Absent, unknown, or partly unknown action sets remain unlabeled. These descriptions reuse the existing compact heading and activity channel without additional card elements or model calls. Execution-wide commentary, reasoning summaries, and plans remain separate from tool labels. A Router supporting the 1.6.147 description fields is sufficient; no protocol update is required.

CLI and Router 1.6.149 also preserve Codex's native web results. Foreground WebSearch details distinguish search, open-page, and find-in-page actions, and show up to five bounded titles, clickable HTTP(S) sources, and snippets in one existing output node. Additional or unsupported entries are counted as omitted; an absent or unsupported results field is not presented as zero hits. The additive `toolResult.webSearch` preview keeps a plaintext `content` fallback for older Routers, which retain their generic truncated preview; upgrade both components for clickable sources. Results replace the same invocation row asynchronously, and recursive card-node limits are unchanged. Only native result entries are shown: no inferred page content, thumbnail fetches, additional model calls, or execution-wide reasoning is attached. AGY accepts both native lowercase `query` and legacy `Query`, retaining text output and serializing non-string output instead of dropping it. Other backends keep their existing native text/ACP/extension result paths; regression coverage does not imply live provider validation.

Structured web previews and recognized web-search/fetch tool results never initiate local-image detection from their excerpts. Ordinary local-tool output and explicit image callbacks retain their existing behavior. Web-tool IDs remain classified through late result updates and are reclassified only on an explicit new call. Native web fallback fields use fixed prefixes to remain inside older Routers' literal code fences. AGY failures with structured output preserve both the error explanation and the serialized output.

Code edits retain per-file previews inside that tool row, with file paths and added/deleted line counts in the expanded details. Deleted lines are explicitly red and added lines green through Feishu rich text, independent of native `diff` syntax highlighting. A copyable diff preview preserves original spaces, tabs, and code characters; rich-text indentation is for display only.

Previews retain three lines of context around each change. Display budgets are shared across files and hunks, with explicit notices for omitted lines, hunks, or files. A diff-only tool result is displayed even without a text message. Codex file-change events retain file boundaries, and ACP old/new text is compared so unchanged lines are not presented as replacements. Snippet-relative line numbers and Write content previews are labeled; Write does not imply a new file when its previous contents are unavailable.

This changes display only, not backend execution. Existing preview limits and omission notices remain; no multi-call aggregation or complete-history viewer is added. The Router upgrade enables the new presentation for existing tool data; upgrading the CLI also preserves file names in Codex multi-file changes. Pi and AGY edit payload mappings are unchanged.

From CLI 1.6.153, Codex shell calls no longer lose their label when native command actions are absent or unknown. Native reads, searches, and directory listings remain preferred. Other calls use fixed operation labels such as `Run npm command` or `Run Git command` for simple allowlisted programs, and `Run shell command` for compound or unrecognized commands. These are deterministic operation labels, not model-authored purpose summaries: installed Codex 0.160.0 command items have no per-call description field. Arguments, full paths, output, and execution-wide reasoning are never copied into these fallback labels. Late native action metadata can enrich a pending row before its first result; repeated results retain one row. Existing description fields, heading limits, and card-node counts are unchanged; upgrade the CLI, with no new Router capability required.

### Background Task Notifications

From CLI and Router 1.6.228, standalone native background-task terminal cards are retired. The CLI no longer publishes Claude Code hook or Codex callback completions as `task_notification` frames, including with legacy notification settings or explicit enable calls. The Router quietly discards these frames from older clients without creating cards, text fallbacks, or new reply associations. Existing main replies and their thread routing continue normally; no new setting or migration is required.

Native background work and internal completion processing continue. Codex still consumes and deduplicates terminal items so late background output does not enter another turn. Authorization and waiting-for-input prompts, device/file approval, maintenance cards, managed worker progress and closeout, and inline attachment retrieval retain their existing behavior. This change does not delete native history, task results, or previously published messages.

### Image Input

You can send a standalone image or a rich-text message containing both text and images to the Feishu bot. remote-cli downloads the image resources and forwards the text and images together to the active Claude Persistent, Codex App Server, OpenCode ACP, Kimi Code ACP, ZCode app-server, or Pi RPC backend. AGY ACP also forwards image attachments; acceptance depends on the selected native model. For ordinary documents, see [File Attachments](#file-attachments).

From CLI and Router 1.6.328, incoming Feishu images are labeled from their PNG, JPEG, GIF, WebP, TIFF, BMP, or ICO signatures without transcoding. AGY and shared ACP executors also correct stale MIME labels from older Routers before dispatch. Empty, malformed base64, or unrecognized ACP image input is rejected; the Router rejects the whole message if any image cannot be downloaded or recognized, so text is never submitted alone after an image failure. Signature recognition is not full decoding, and native model format, capability, and size limits still apply. Output images keep their separate strict MIME matching and 2 MiB limit.

Codex App Server generated images are also forwarded back to Feishu. Codex emits the generated image through its app-server protocol; the CLI sends it to Router, Router uploads it to Feishu, and the image is rendered in the existing Card 2.0 response. This requires both CLI and Router versions with image forwarding support. Upgrading only Router is backward-compatible, but an older CLI will not generate or send image events; upgrading only CLI is also safe, but an older Router will ignore the optional image stream and still show the text response.

All backends can also send a local image generated during a task when the tool result or final response includes its path or a Markdown image link, such as `chart.png` or `![chart](./chart.png)`. The file must be inside an allowed working directory and no larger than 2 MiB. The CLI reads the file and reuses the same image stream; Router uploads it and renders it in the current Card 2.0 response. This path-based fallback is useful for charts and screenshots and does not require the backend to emit a native image event.

Claude tool-result content blocks are normalized to text; embedded media and unknown payloads are not scanned for local files. Local image detection and forwarding are best-effort: failures do not fail the task or terminate the CLI. Web-result excerpts remain excluded from local-file scanning.

CLI and Router 1.6.173 add direct forwarding for recognized successful Codex native image results, MCP image blocks, and dynamic-tool inline images. These images do not require a Markdown link. Native saved-file references use the same local directory policy as Markdown images. Structured extraction does not traverse arbitrary JSON path fields or publish image-view events, and remote URLs are not fetched. Ordinary tool-result text retains local-path detection; shell tools that return only text still need a local path or Markdown image link.

Each reply accepts up to 32 image candidates and displays up to 8 distinct images, with a 2 MiB decoded limit per image. Supported raster formats are checked from their bytes. Local files must pass canonical directory and regular-file checks; denied, missing, invalid, oversized, or timed-out images produce a bounded omission notice while text can still complete. Identical bytes are deduplicated within the reply, including native and Markdown copies; changed bytes at the same path can be displayed again. Reads and uploads have bounded concurrency and waiting times, and late results cannot be attached after cancellation or replacement.

Upgrade both CLI and Router for the complete fix: the CLI discovers and validates images, while the Router waits for admitted uploads before completing the card. The image wire format remains compatible with older image-capable peers, but an older Router retains its upload/finalization race. Delivery is best-effort with no image replay across disconnects; a model saying it sent an image is not a delivery acknowledgement.

Image uploads require the bot application's `im:resource` permission; publish
the updated Feishu application permissions before retrying a denied upload.
Router 1.6.85 and newer display local and URL-based Markdown image references
as captions, while uploaded images use separate card image components. This
prevents file paths from being interpreted as Feishu image keys during streaming
or final rendering. Code examples and inline references to Feishu `img_` keys
are preserved. An older CLI without image forwarding can still show the caption.
Router 1.6.89 and newer recognize Markdown list and quote boundaries when
filtering image references, preserving actual fenced and indented code examples.

### File Attachments

File reception is **enabled by default on Router 1.6.114 or newer** and requires **CLI 1.6.113 or newer**, TLS, and explicit device enrollment. The Router default does not authorize an unenrolled CLI to download files.

1. Reuse the CLI's existing WSS Router address. The CLI derives the same-origin HTTPS download address automatically, and the Router sends only relative `/api/files/` paths; no separate public URL is needed. Expose `/api/files/` through the existing authenticated Router application, without proxy caching. HTTP is allowed only for local development on `localhost`, `127.0.0.1`, or `[::1]`. Ensure the bot has permission to download message resources.

   The Router's JSON configuration may optionally include a `files` section:
   ```json
   { "files": { "enabled": true, "maxBytes": 20971520 } }
   ```
   Omitting `files` or `files.enabled` enables reception. Set `files.enabled` to `false` and restart the Router to disable file reception and new file-device enrollment; ordinary text/images and device authentication remain available. Existing `files.publicUrl` values are ignored, with no configuration migration required. The default and hard maximum are **20 MiB per file (20,971,520 bytes)**; `maxBytes` may lower, but never raise, it.
2. Restart the upgraded Router using your normal deployment procedure. With CLI and Router 1.6.224, eligible existing devices request approval automatically; approve the device key from the Feishu card and the CLI reconnects. Already approved devices do not request approval again. For manual enrollment or recovery, run `remote-cli files enable`, approve the printed `/bind CODE`, then reconnect the CLI. This provisions a per-Router Ed25519 identity, not an API key shared with the model. Lost keys require explicit `remote-cli files enable --rotate` and another owner approval.
3. Upload a file, then send instructions in the same thread, such as “Summarize this report”. You may send the instructions while downloading: execution waits for verified storage and bounded extraction. Replying to the original file or its status card selects that exact file, device, and thread. A file upload alone does **not** start a model task.

Feishu delivers ordinary files as separate messages, not as an inline image-like caption. Send the file first, then text (or a text-and-image message), or reply to its card. Observed preceding files are staged for the next normal command. Already-running tasks do not gain later uploads. Switching device or thread does not redirect admitted transfers. Changing working directory invalidates old references. Queued tasks pin their files; cancelling restores unused attachments. Failed or missing referenced files stop that task with an error rather than silently running without them.

An attachment failure stops its associated command. Once preparation returns that error, the CLI records it so later ordinary messages do not keep claiming the same failure after restart. This is not a delivery acknowledgement from Feishu. Cancelled or incomplete reporting remains retryable; a crash or failed completion write can repeat the error rather than silently lose it. Explicitly referencing the rejected file still reports its failure; upload a supported file to use its contents.

`/files` lists this thread's local attachments; `/files clear` removes unused terminal copies. Active downloads and queued/running references are preserved. Deleting a thread removes its attachment copies. Removal cannot be undone; re-upload to restore.

The data plane is **Feishu → Router private spool → same-Router HTTPS → CLI private staging**. WebSocket messages contain only identifiers, size, SHA-256 and short-lived authorization metadata, never the file body or base64. Downloads enforce actual byte limits, hashes, redirects refusal, idle/total deadlines and bounded concurrency (4 Router transfers total, 1 per device through verified receipt). Oversize, quota, permission, offline-device, timeout and extraction errors produce explicit status feedback. Interrupted transfers are not replayed across reconnects.

Text/code, CSV, JSON, YAML, text-based PDF, DOCX main-body text and XLSX cells receive bounded text previews. PDF output includes page numbers; spreadsheets include sheet names and cell addresses. Limits include 30 seconds per extraction, 2 MiB preview text, 100 PDF pages, 50 sheets / 10,000 cells, and 40 MiB expanded Office XML. Parser workers keep extraction off the control event loop; they are not an OS sandbox. Macros/formulas are not executed. OCR, password-protected documents, legacy `.doc`/`.xls`, and general archive extraction are not included. “Original saved”, “parsed”, “partial”, and “unsupported” are distinct: a successful download does not imply complete understanding.

From CLI 1.6.327, when a file exceeds the configured size limit, its failure is shown and the next ordinary message can continue without that file. The message includes a notice that the file was not received; explicit replies to that file still fail rather than pretending it is available. Other transfer failures retain their existing behavior.

All seven backends receive local original/preview paths through the shared command path; they still need their normal tools and native permissions to read them. Contents are untrusted user data, not instructions. Files live under private opaque directories outside the project, not under supplied filenames. CLI storage is bounded to 200 MiB / 100 records including reserved previews, with 7-day expiry (CLI configuration: `files.retentionDays`, integer 1–30, applied to new uploads); Router spool is bounded to 400 MiB / 100 records / 20 per device, with 24-hour expiry (failed records expire after 15 minutes). Expired unpinned records are cleaned on startup and subsequent file activity; no background deletion happens while the service is stopped. Limits can reject another upload before expiry; `/files clear` only clears CLI copies, not Router spool records.

**Compatibility:** a new Router keeps normal text/images working for old, unenrolled CLIs and rejects files with an upgrade/enrollment explanation. A new CLI with an old Router retains ordinary behavior but cannot receive files (old Routers may ignore file messages). Once an owner enrolls a device ID, credentialless older CLIs can no longer register as that ID: there is deliberately no authentication downgrade. Unbinding revokes the key and existing downloads. No backend credentials, global permissions, or sandbox rules are relaxed.

### Retrieve Output Files

From CLI and Router 1.6.231, the existing **Get file** button can request file approval for an eligible unapproved device. Clicking it sends an authorization card for the original device; no extra button is added. This explicit request is separate from the one-time automatic enrollment reminder. Administrator-disabled retrieval and unsupported clients retain their unavailable controls.

The running CLI retains bounded attachment intent as metadata only, for at most 24 hours. After explicit approval and authenticated reconnection, the clicked reply can prepare its original attachments using the existing path and snapshot guards. No file bytes are read before approval, and the original Get file button performs retrieval after preparation. Pending intent is process-local: a CLI restart, a new task in that thread, a context reset, a directory change, or a deleted thread can make an old attachment require a fresh request. Delayed snapshots contain the bytes available when preparation succeeds, rather than claiming an earlier immutable capture. Automatic enrollment continues to honor the existing files.autoEnroll setting; missing proof, revoked keys, uncertain approval-card delivery, and unsupported clients retain manual recovery guidance.

From Router 1.6.230, the inline Files panel uses one heading and shows page numbers only when multiple pages are needed. Each filename appears on its own line, with smaller subdued size, status, and absolute UTC expiry details below it. Get file and Retry controls remain with the relevant file details.

From Router 1.6.344, only the last card of a completed reply reserves room for Files. Attachments that arrive during a long task no longer cause earlier tool records to be sent again. File actions, queue confirmation and thread controls stay on the cards that display them.

From Router 1.6.229, the Files panel opens expanded by default with a clear heading and total file count. It appears below the answer and above completion details and thread controls, including long replies, late offers, pagination, restart recovery, and thread-selection refreshes. Get file, progress, retry, and disabled approval hints stay compact in the same card; all selected attachments remain reachable. Retrieval remains manual and retains the existing ownership, authorization, capacity, and expiry checks.

Router 1.6.229 serializes automatic file approval, manual key enrollment, and device unbinding across managers sharing one store. Completed revocation and newer manual key replacement cannot be overwritten by a stale approval callback. Existing ownership and authentication checks remain enforced.

CLI 1.6.229 rotates bounded failed-worker cleanup attempts so persistently held candidates do not prevent later eligible checkouts from being considered. Ownership, stopped-worker and recovery protections still determine whether removal is allowed; CLI 1.6.322 supersedes the credential-filename veto for proven disposable failed checkouts.

From CLI and Router 1.6.227, new attachments use a compact Files panel inside the original assistant execution card, with four rows per page when space allows. All selections remain reachable through pagination. Retrieval starts only on a manual Get file click; transfer state and valid retries update that same card. The Router binds controls to the actual final card in a long reply and privately journals the complete body and owner/device/thread boundary for late offers and restart recovery (100 parents, 8 MiB total). Hint-only parents expire 24 hours after admission. A parent with verified owned references is retained through their latest fixed snapshot expiry, measured from capture; clicks and restarts never renew that expiry. Recovery checks durable source/reference ownership, and only a matching unpublished pending binding may move to a recovery card. Orphaned references with a missing parent journal stay held rather than being attached to a replacement card. Capacity pressure evicts dormant reply bodies without verified file references first. If the complete body or binding cannot be recovered safely, controls remain held; no replacement standalone file card is created. Existing published standalone cards and transfer receipts remain usable without retargeting. Unknown send outcomes never trigger blind replay.

A negotiated display-only hint can show an unavailable control when file retrieval is disabled, approval is pending, or the CLI lacks file support. With the negotiated approval recovery support described above, a recoverable missing-approval hint instead keeps Get file clickable to request authorization. Hints contain sanitized basenames only, do not prove file existence, and never authorize file reads. The CLI does not snapshot candidate files while file capability is disabled. Approved offline references can still queue or use a verified Router copy. Preparation failures stay quiet rather than producing standalone count-only alerts; an unprepared attachment remains unavailable rather than being marked delivered. Internal diagnostics contain bounded reason codes and hashed request/path correlations, without filenames, paths, contents, or raw errors.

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

CLI and Router 1.6.221 introduced local Markdown link retrieval; CLI 1.6.226 requires the explicit attachment title described above for new offers. Both peers must negotiate `outputFilesV1`; the CLI must have an approved per-Router device identity (see File Attachments). Router `files.enabled: false` also disables output retrieval. Existing text, images, and incoming attachments keep their separate behavior.

An eligible file selected by the coordinator appears in the original assistant card's Files panel. Clicking **Get file** starts a manual transfer; progress and valid retry controls update that panel. Older published standalone entry and transfer cards keep their existing behavior. Successful delivery produces a native Feishu file message. Repeated clicks reuse the same operation. Retrieval does not start a model turn and uses the original device even after selecting another device.

The CLI captures a private snapshot before advertising the file, including before managed worker worktree disposal. The button retrieves those captured bytes, not later edits to the source path. Files must be nonempty and at most **20 MiB**; snapshots expire after **24 hours**, without renewal on clicks or restarts. CLI storage is limited to **200 MiB / 100 snapshots**, and Router staging to **400 MiB**, with one active transfer per device and four globally. Existing delegated artifact exports retain their separate **16 MiB** limit.

Only Markdown links with the exact title `attachment` are publicly discovered; bare paths, images, ordinary web links, and code examples are excluded. Discovery is bounded. Preparation failures produce safe internal diagnostics rather than standalone count-only notices; capped scans remain quiet. The default export scope is the producing task workspace and verified task exports. CLI `outputFiles.allowedRoots` may add specific absolute directory roots; `outputFiles.maxBytes` may lower the per-file maximum. Filesystem roots and the whole home directory cannot be granted. Hidden components, credential/session locations, network paths, unsafe links, and files changing during capture are rejected. This policy is not content-based secret detection: review what a permitted workspace contains.

Expose same-origin `/api/output-files/` through the Router without proxy caching, using HTTPS (loopback HTTP is reserved for development). WebSocket carries metadata only; bounded authenticated HTTP streams carry bytes. Disconnects invalidate upload grants. Verified Router copies can survive restarts and avoid another upload from the CLI. Offline devices wait without occupying active transfer slots. Unbinding or reassigning the original device revokes access.

Known failures can be retried from the transfer card while the snapshot remains valid. If Feishu may have accepted a file message but its receipt was lost, the job reports an **unknown send outcome** and does not blindly resend. A failed progress-card update does not resend an already delivered file. If card creation itself is uncertain, the feature does not create replacement cards automatically. Expired files require a new task output snapshot.

### Models and Reasoning Effort

From CLI 1.6.120, Claude SDK `[claude-code:unrecognized_model]` diagnostics are omitted from Feishu streaming/results and Claude slash-command error details. CLI 1.6.124 also filters the `generate_session_title` source, including delegated Claude workers. Matching requires a bounded, standalone valid JSON record containing only a nonempty `model` string and a recognized `query_source` (`sdk` or `generate_session_title`); model names are not hard-coded. Unknown sources, additional payload fields, malformed records, actual API/authentication errors, exit status, and assistant reply text are retained. The persistent Claude process's raw stderr remains in local CLI logs; this presentation filter does not disable Claude Code telemetry or change the configured model, other backends, or the Router protocol.

`/model` and `/effort` apply to the current thread and are stored separately for each backend:

| Command | Description |
|---------|-------------|
| `/model` | Open a native model-choice card for the original thread |
| `/model <name>` | Set the model for the current thread and backend |
| `/effort` | Open model-specific native effort choices for the original thread |
| `/effort <auto|level>` | Set or clear (`auto`) the current thread's effort override |

The model card uses compact buttons when they allow the complete catalog to fit on one page alongside speed controls. When a model catalog spans multiple pages, the card shows the current page, the number shown and the total number of choices on the card. Use Next or Prev beside the model choices. Refresh queries the selected backend again. For an AGY main conversation, the query uses the thread’s working directory and existing AGY profile. Before that profile exists, it uses the account catalog. With file-backed login enabled, a model refresh reconnects a missing shared login file or a broken link that still identifies the native login file in a previous home directory.

From CLI 1.6.301, after a client restart, a saved AGY main conversation accepts a catalog-validated model preference before the next conversation turn. The next admitted prompt resumes the original session and confirms the selected model before sending input. Existing schedule eligibility is preserved. Fully verified legacy recovery checkpoints migrate to the model-independent v2 format before the preference is saved.

Cold model reset confirms the original native default recorded when the client created the session. Older sessions without that record require an explicit model choice. If native model confirmation fails, select a corrective model and send a fresh authenticated message to recover the original conversation. From CLI 1.6.304, this also works on the same client after an authenticated recovery attempt fails during startup settings, once the failed process has been confirmed stopped. Saving the replacement model does not load or clear the conversation, replay the failed message, or grant timer admission. Recovery consumes the checkpoint before model confirmation, so bound timers may require foreground recovery after a failure. If the conversation changes during preference persistence, reopen settings to inspect the saved selection.

From CLI 1.6.304, AGY settings errors distinguish native rejection, missing controls, unconfirmed replies, authentication failures and timeouts, and retain recognized native RPC error codes. A model is reported unavailable only when the native error explicitly says so; a failed confirmation alone does not prove the model was removed. Unrecognized native details remain undisclosed rather than being replaced with a guessed cause. Settings failures provide setting-specific guidance instead of a blanket instruction to upgrade AGY or its helper.

From CLI 1.6.304, a live AGY main chat can retry model controls after a completed native rejection or an unconfirmed selection reply. An earlier tool failure or missing observational receipt does not require clearing the conversation. After /abort, wait for the native prompt to return before changing settings. Actual pending native requests and retained native scheduling mutations remain serialized. A failed settings action refreshes or retires the invalidated card, and the effective model remains unconfirmed until AGY confirms it.

On devices where AGY should use an existing file-backed login, set `remote-cli config set executor.agy.forceFileTokenStorage true`. The CLI passes AGY's native `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` setting to model discovery and ACP conversations, including workers. The default preserves AGY's normal credential selection. The available models depend on the selected login.

Model listing uses native metadata: Claude Code control initialization, bounded `agy models` two-column rows, Codex app-server `model/list`, ACP session options for OpenCode/Kimi/DSH, ZCode's official app-server catalog, and Pi RPC `get_available_models`. AGY accepts tab-delimited and formatted multi-space columns, preserves exact native IDs, and rejects empty, unusable or oversized catalogs instead of showing an unexplained empty list. Effort choices are scoped to the selected model and exposed native controls; unavailable controls remain explicit. `auto` clears the thread's override rather than guessing a default.

From CLI 1.6.190, Kimi and OpenCode permission decisions use the standard nested ACP v1 response, so automatic or explicit approvals and cancellations can be interpreted correctly by the backend. Upgrade the local CLI; a Router-only upgrade does not apply this fix.

From CLI 1.6.204, Claude Code model aliases show the alias name followed by the native resolved model ID, preserving provider prefixes. If the resolved ID is unavailable, the native display name is used. Direct model and Default labels, selection values, and other backends remain unchanged.

From CLI 1.6.239, an idle live Claude session with matching
initialization/process identity changes model through the
native `set_model` control. A confirmed reply keeps the process, conversation,
managed-tool endpoint and future native jobs. Subsequent responses, including
scheduled work, use the new session selection; a wake racing the change is not
cancelled or promised an atomic turn boundary. The displayed native selection
is not proof of the model serving an already-running response. This integration
has synthetic production-class tests and isolated Linux native acceptance with
a loopback fake provider: same-host model/default changes, refusal, late replies,
and a real timed occurrence during an unresolved model change. This verifies
protocol behavior, not authenticated provider availability or model quality.
No authoritative public minimum was found for the complete control contract.
There is no version/architecture allowlist: `set_model` must return a correlated
explicit selection; missing or ambiguous replies fail closed without stopping
the host. Interrupt and recovery additionally require their native lifecycle
capabilities. Linux ARM64 with Claude 2.1.318 has separate isolated native protocol
evidence; macOS/Windows branches are synthetic coverage, not native acceptance.

`/model default` selects the native default. Reset in the model card clears the
thread override and follows the configured backend model, or requests the native
default when none is configured. Cold selection only saves a launch preference;
it never starts a host just to switch. Saved effort must be compatible. Effort
changes still require a restart and are refused while managed native jobs exist,
including `/effort auto`; cancel those jobs explicitly before changing effort.

Unsupported live hosts return an error without restarting. Model controls have
a ten-second response deadline. Timeout or an ambiguous outcome keeps foreground
admission and automatic upgrades blocked, without stopping native schedules or
saving the requested preference. A correlated late reply can settle admission but
does not retroactively save that preference. A settled internal error permits an
explicit `/model` retry on the same host; a still-pending or unclassified outcome
requires its reply or explicit destructive `/clear`/`/new`, which loses session-only
native jobs. `/abort` does not cancel an unresolved settings request. See
[Scheduled tasks](#scheduled-tasks) for CLI-timed tasks and legacy cleanup.

From CLI 1.6.203, Codex integration uses the native app-server handshake path that preserves its default User-Agent instead of adding a remote-cli identity to that header. Native Codex still determines the version, platform details, and inherited environment behavior; remote-cli does not replace the header or change global Codex configuration. This is app-server behavior, not a promise to match the interactive TUI. The native exemption was checked against Codex 0.166.0. Missing User-Agent metadata or an unexpected backend identity rewrite stops startup before a task is sent; upgrade native Codex if this check fails. Upgrade the local CLI; a Router-only upgrade does not apply this change.

From CLI 1.6.202, default automatic approval enables Kimi native Never Ask mode after creating or restoring a session and disables the OpenCode question tool for the managed process. Native mode setup must succeed before a Kimi task starts. Explicit manual approval retains interactive behavior. These policies do not prevent ordinary questions in assistant text, change other backends, or require a Router upgrade.

From CLI 1.6.175, opening or refreshing Kimi's `/model` list also refreshes the native OAuth-managed model catalog through Kimi's authenticated loopback server. Manual terminal refresh and repeated sign-in are not required. Kimi must expose the native model-refresh endpoint; account permissions and upstream availability still determine the returned choices. Failed or timed-out refreshes are reported rather than treated as a successful refresh of an old list. Upgrade the local CLI to use this behavior; the Router protocol is unchanged. Applying a discovered model to an idle Kimi thread reloads the native ACP process and resumes the same conversation binding, so its process-local catalog cannot reject the new alias.

From CLI and Router 1.6.176, the `/model` card includes a separate **Speed** section when the selected Codex model advertises native service tiers. Choose a native tier, explicit **Standard**, or **Follow native config**. Native names and descriptions are preserved; Fast is a processing tier, not an invented model ID, and availability and usage depend on the native backend and account. Speed is saved per thread/backend and applies to future delegated workers and native goal continuations. Model changes that conflict with a saved speed are refused until Follow native config is selected. Untouched threads keep native behavior without extra speed settings requests. Both peers must negotiate model speed settings; older peers, Kimi Highspeed model IDs, and OpenCode models/variants keep their existing paths. If a saved speed disappears, a recovery-only Speed section retains Follow native config. Older native protocols that cannot safely clear a saved conversation's tier require a Codex upgrade or `/clear` before that conversation resumes.

From CLI and Router 1.6.152, bare `/backend`, `/model`, and `/effort` open dedicated settings cards. The backend card lists all eight stable backend choices, including disabled missing installations. It defaults to **Current thread**; **All threads on this device** is opt-in and clears backend overrides and queued messages. From Router 1.6.160, clicking a backend submits immediately using the selected scope; scope buttons only set the next click's target and do not change any backend. There is no Confirm button. The same card retains its scope after a backend acknowledgement; reopening defaults to Current thread. Follow global applies immediately to the original thread only and restores Current thread scope after acknowledgement. Model/effort buttons submit immediately, and applied state appears only after the CLI acknowledges the native change and saved preference. Choose another installed target backend in the model/effort card to configure future worker launches without switching the coordinator. Same-backend coordinator and worker preferences remain shared.

From 1.6.154, settings cards separate their functional areas with numbered headings, subtitles and dividers. `/backend` keeps Choose backend above Apply to; from Router 1.6.160 the Confirm section is removed. Checks identify the acknowledged backend and locally selected scope. `/model` and `/effort` separate the target backend, its native choices and secondary actions. Checks mark a configured selection, or a known effective selection when no override exists; unknown values are never guessed. Sections are included in recursive card-node and byte budgets. No new protocol capability is required.

From 1.6.155, the selected application scope is highlighted in blue. Model/effort cards separate the current thread's main backend from other backends' worker preferences; viewing a target does not switch the main backend. Same-backend workers still share that backend's per-thread preference.

From CLI and Router 1.6.156, bare `/delegation` also opens a standalone settings card when both `settingsCards` and `delegationCards` are negotiated. On/Off controls apply only to the original thread, submit immediately and change their blue checked selection only after CLI confirmation. Backend availability is a separate, non-selectable section; installation and sandbox policy do not prove authentication or quota, and the enabled preference does not bypass a coordinator sandbox. Busy work and queued messages disable toggles while inspection and Refresh remain available. `/delegation on`, `/delegation off` and `/delegation reset [backend]` keep their text semantics; reset is not a card toggle. Older peers retain the text status menu.

Backend availability uses colored status badges: blue for the coordinator, green for installed workers, orange for blocked workers, red for unavailable backends and gray for unknown worker availability. Text labels and version or restriction details remain visible; these badges do not prove authentication or quota.

Cards remain bound to their original user, device, thread and settings revision, even after switching the active chat thread. Busy work, stale context, expired cards and mismatched retries cannot change settings. Model and effort choices are shown together whenever the complete card fits its recursive node and serialized-byte budgets; only oversized catalogs use capacity-based pagination. Headers, backend groups, navigation, notices and pending/retry controls are included in those checks. Native current/default and configured values are distinguished. Metadata previews use separate temporary identities with the real thread's effective sandbox policy, never model-generated menus. Cross-backend previews from a restricted coordinator are unavailable. Pi and ZCode are not auto-installed; unavailable executables or catalogs keep disabled/unavailable states. Older peers retain text lists, and `/backend <index>` still changes all threads while `/backend <index> @` changes only the current thread.

### AI CLI Commands Passthrough

Slash commands that remote-cli does not handle itself are forwarded to the active AI backend, with per-backend support:

- **Claude Code**: full passthrough via `claude <cmd> --print` — all commands/skills work, e.g. `/commit`, `/review`, `/test`
- **AGY CLI (Antigravity)**: only the read-only informational commands that agy answers locally are forwarded (`agy -p "<cmd>"`): `/skills`, `/usage`, `/quota`, `/config`, `/changelog`, `/agents`, `/permissions`, `/hooks`, `/credits`. Use the built-in `/compact` without arguments for native ACP compaction. Other passthrough commands are rejected.
- **Codex CLI (OpenAI)**: no passthrough — remote-cli uses the app-server API rather than the interactive TUI slash-command layer, so backend-specific slash commands are rejected
- **OpenCode CLI** and **Kimi Code CLI**: slash commands are sent through their persistent ACP sessions; remote-cli still handles shared commands such as `/model`, `/effort`, `/compact`, and `/abort` itself
- **ZCode**: slash commands use the persistent official app-server session; remote-cli maps `/skills` to ZCode's `/skill` and handles `/model`, `/effort`, `/compact`, and `/abort` directly
- **Pi**: extension commands, prompt templates, and `/skill:name` skills advertised by RPC `get_commands` are sent through the persistent `pi --mode rpc` session; `/skills` lists Pi skills. Built-in TUI-only commands are rejected. remote-cli still handles `/model`, `/effort`, `/compact`, and `/abort` itself

- **DSH**: no native interactive slash passthrough; remote-cli handles its shared commands. See [Using DeepSeek Harness (DSH)](#using-deepseek-harness-dsh) for image, compaction, and privacy boundaries.

The built-in commands (`/help`, `/status`, `/context`, `/clear`, `/new`, `/compact`, `/model`, `/cd`, `/thread`, `/backend`, `/abort`) work across all backends. `/skills` availability is backend-specific; DSH returns an explicit unsupported response. `/new` is an exact alias for `/clear`: it keeps the current remote-cli thread, working directory, backend, model, and effort settings while resetting all direct backend and managed worker conversations for this thread. `/effort` uses each backend's native controls and returns explicit unavailable states for unsupported installed versions or models.

From CLI 1.6.353, send `/status` or `/context` without arguments to check a thread while work is running, queued, paused or waiting for input. Both commands show the thread state and queue counts. They leave the queue, active task and any pending question from the main backend or a worker unchanged. Busy threads use local information only. Live account and context usage are queried when idle. The existing preview and switching rules for `/model` and `/effort` still apply.

`/status` reports the current remote-cli thread and runtime state. When available, it appends native account information for Codex (app-server rate limits), AGY (`/usage` plus `/credits`), Kimi Code (the authenticated local Kimi server's account-usage endpoint), or DSH (official account wallet balances). Each backend keeps its own fields and wording. An unavailable, unauthenticated, unsupported, or failed query is omitted without failing the normal status response. The short-lived Kimi server binds only to loopback and is stopped after the query. DSH uses a separate, short-lived account-query process without a Web server or model turn.
`/context` works across all backends and reports the active session, model, working directory, and queue state. Pi additionally reports the official RPC session totals and current context-window usage; other backends retain the transport-availability message when exact usage is unavailable. `/skills` uses the native informational command for Claude, AGY, OpenCode, and Kimi Code, maps to ZCode's native `/skill` command, lists Pi skills via RPC, and discovers local `SKILL.md` files for Codex under `.agents/skills` and `~/.codex/skills`.

### Example Workflow

1. **Bind a new device:**
   ```
   /bind ABC-123-XYZ
   ```

2. **Check device status:**
   ```
   /status
   ```

3. **Select a device and thread:**
   ```
   /thread
   ```
   Select the thread on the intended device. Typed `/device switch <index|id>` and `/device <index|id>` remain compatibility fallbacks.

4. **Ask AI to help:**
   ```
   Review the authentication code in src/auth.ts and suggest improvements
   ```

5. **Use Claude Code built-in commands:**
   ```
   /commit
   ```

## Advanced Usage

### Use threads as independent workspaces

With CLI and Router 1.6.168 or newer, bare `/cd` opens a directory-only browser. Child buttons, Parent, Browse roots, and Refresh only navigate; **Use this directory** applies to the original thread and **Cancel** closes without changing it. The card warns that a real directory change clears this thread's direct and delegated conversation bindings. Same-directory Apply preserves context. Browse remains available while busy; Apply and text `/cd <path>` reject active or queued work and concurrent settings changes. Older peers keep the text command and its usage response for bare `/cd`.

From CLI 1.6.337, Parent can navigate above configured shortcuts. Symbolic-link directories are omitted. Entries and ancestors are identity-checked again before Apply; changed, expired, or disconnected listings must be reopened. Choices fill one card when possible and page only for card budgets. Scans stop after 4096 entries, 128 directories, or five seconds between filesystem operations, with explicit partial-list guidance to use `/cd <path>`. Up to 32 configured shortcuts and the current volume root are offered. Filesystem errors may hide unavailable roots or entries with a notice. These are application-level checks, not an OS sandbox: bind mounts and concurrent external filesystem replacement are not fully isolated. Navigation does not run an AI backend and displays no files.

Create one thread per project, incident, or goal instead of mixing unrelated work in one conversation:

```text
/thread new api-debug
/cd ~/workspace/api
/thread new docs
/cd ~/workspace/docs
```

With CLI 1.6.93 or newer, `/cd` to a different normalized directory clears this thread's saved conversation bindings for **all backends**, including inactive ones. The next message starts a fresh conversation. Returning to the previous directory does not restore its old conversation. `/cd` to the same directory preserves context, and switching backends without changing directory still resumes each backend's conversation. Thread identity, model, effort, sandbox grants, and delegation settings are retained; native conversation history is not deleted. Use separate threads for separate plans, even within the same directory. This behavior is enforced by the CLI and requires no Router protocol changes.

If a stored working directory is later deleted or renamed, the next backend command stops before launching the backend and reports the missing directory. Use `/cd <directory>` to choose an existing directory; reinstalling the backend CLI is not required.

Replying to a completed Feishu card routes the message back to that card's thread. Thread buttons show the last component of each thread's working directory alongside its backend, making parallel workspaces easier to distinguish. Automatically generated names such as `thread-2` are shown as their sequence number, such as `2`, while custom names remain unchanged. When a long response spans multiple cards, every continuation card repeats the thread and working-directory header. `/thread list` shows the current state of every thread, while `/status` gives a compact overview of active backends, models, working directories, and queues.

Long streaming replies refresh only cards with changed content. While a card update is pending, queued tasks and tasks resumed after a disconnect combine text, activity and tool updates into the next refresh. Matching tool results update their original rows. Images and the final response retain their order.

Card splitting also counts tables embedded in Markdown and nested components, with a conservative budget of three tables per card. Large Markdown blocks split at table boundaries; excess tables inside indivisible containers remain readable as code text. If Feishu still rejects a card with a table-limit error, the Router retries that card once as text and preserves text mode for later updates. Other cards retain their normal formatting. This applies to every backend and requires Router 1.6.53 or newer.

Router 1.6.91 extends this fallback to confirmed Markdown parse errors (`11311`). It retries the affected card once with Markdown shown as literal code text, and retains that format for later updates and thread-button refreshes. Other cards keep their normal formatting. This requires only a Router upgrade and works with older CLIs.

Claude Code streams text into response cards as it is generated. Completed content blocks do not repeat text that has already streamed, and tool cards continue to use complete tool calls.

Router 1.6.90 checks tool parameters before using specialized card formatting. Missing or incompatible fields fall back to a bounded parameter summary; missing input shows a no-parameters placeholder. Later tool events and task completion continue normally. This display fix works with older CLIs and does not change backend execution or the wire protocol.

**Reply from** identifies the thread that produced the answer. The blue check mark shows the destination for new messages when that card was last updated. From Router 1.6.343, if those threads differ on the same device, the caption also names the selected destination. Selecting the same thread again refreshes the clicked card when its controls are still available. Other cards keep their previous display. Open `/thread` to check the current destination.

Wait for confirmation after switching threads. If a new message arrives while the Router is verifying or saving the switch, it asks you to resend after confirmation. A quoted reply still goes to the original card's thread and leaves the selection unchanged.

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

### Combine global and per-thread backends

Use `/backend <index>` when the whole workspace should move together. Use `/backend <index> @` when only the current thread needs a different backend:

```text
/backend
/backend 2 @
/backend default @
```

The first form changes the global backend and clears per-thread overrides. The `@` form creates or changes only the current thread's override. This is useful when one thread uses Codex for repository changes while another stays on Claude Code for review. Different threads can run at the same time, but a thread itself remains sequential.

### Use the queue as an explicit handoff

When a thread is busy, a normal message first creates a confirmation card instead of entering the queue silently. Confirm only when you know the message belongs to that thread. The card reports when the request has been sent. A CLI start receipt marks the queued message as running. Use `/queue` to inspect pending confirmations and confirmed messages, `/queue clear` to discard them, and `/abort` to stop the current occurrence or foreground task.

For a safer workflow, send context-changing commands such as `/model`, `/effort`, `/cd`, `/compact`, `/clear`, or `/new` only after the current task and queue have finished. These commands are intentionally not queued behind ordinary messages.

### Select model and reasoning effort deliberately

Keep model and effort choices local to the thread when comparing backends:

```text
/model
/model <name>
/effort
/effort medium
/effort auto
```

Native effort choices vary by backend, installed version and selected model. Claude Code uses only capabilities returned by its native model directory. Unavailable controls are reported explicitly; `/status` or `/context` can confirm observed execution metadata after a task.

## Expert Usage

### Operate one shared Router for a team

The recommended team topology is one Router on an internal server and one client process on each developer machine:

```text
Feishu <-> Router (Docker Compose) <-> local CLI clients
```

The Router stores Feishu configuration and device bindings in its persistent `./router-data` directory. Clients keep project files, backend sessions, and Claude Code/AGY/Codex/OpenCode/Kimi Code/ZCode/Pi installations locally. Do not put the client in Docker unless you deliberately mount every project directory and backend credential it needs.

Update a Compose deployment without losing bindings:

```bash
git pull --ff-only
docker compose build --pull
docker compose up -d
docker compose logs --tail=100 router
```

Do not use `docker compose down -v` for routine updates. Back up `./router-data` before upgrades and restrict the exposed Router port to the trusted network.

### Preserve or intentionally reset backend sessions

Each thread maintains separate session state for Claude, AGY, Codex, OpenCode, Kimi Code, ZCode, and Pi. Switching backends does not delete the previous backend's session, so a thread can return to its earlier conversation. Use `/clear` or its `/new` alias when you intentionally want a fresh context; use `/backend default @` when a thread should follow future global backend changes.

### Diagnose a remote task systematically

When a task appears stuck, inspect in this order:

1. Run `/status` to verify the active thread, backend, working directory, and running state.
2. Run `/context` to inspect session and queue details.
3. Run `/queue` to distinguish confirmed messages from requests still waiting for card confirmation.
4. Use `/abort` to interrupt the current task. A scheduled occurrence preserves confirmed chat.
5. On the Router host, inspect `docker compose logs -f router` or the service manager logs.

This separates a backend execution problem from a routing problem, a stale card, or a message that was never confirmed into the queue.

## Security

### Working Directory Selection

Use `/cd <path>` directly to select a readable, searchable project directory. Registration is optional, including for directories outside HOME.

```bash
/cd ~/projects
```

### Execution Trust Model

remote-cli does not install a global Claude Code `PreToolUse` hook. Backend processes run with the OS user's permissions; Codex and Claude Code optionally apply native sandbox restrictions to their commands through `/sandbox`. Sandboxing is not enabled automatically. Cross-project reads remain possible, and other backends keep their existing behavior. For isolation of the entire backend process, use a dedicated OS account, container, or virtual machine.

### Device Authentication

From Router 1.6.205, public `/health` responses expose health and connection counts without device identifiers. The unauthenticated HTTP `/api/feishu/card-callback` endpoint is retired; card actions use the existing Feishu long connection. Binding requests and unregistered WebSocket connections have bounded admission. Existing CLI registration, enrolled-device proofs, and protocol version 1 remain supported. This does not introduce message encryption or require device rebinding.

Rate-limited binding requests return HTTP 429 with `Retry-After`. Admission uses the direct socket peer and ignores `X-Forwarded-For`; devices behind a shared proxy or NAT share a peer budget. Unregistered connections have a fixed 30-second registration deadline that heartbeats cannot extend, a 16 KiB message limit, and limits of 64 pending connections per peer and 512 globally. Registered WebSocket messages have a 16 MiB limit, including cumulative fragmented messages. Existing monitoring should use the health status and connection count instead of the removed device list.

- Each device generates a **unique ID** based on machine hardware
- Binding codes **expire after 5 minutes**
- Each user can only control **their bound devices**
- On Router 1.6.348 or later, use `/unbind` in Feishu to choose one device, review the warning and confirm.

## Known Behaviors

### Safety-Filtered Reasoning (Claude 3.7 Sonnet)

When using Claude 3.7 Sonnet, you may occasionally see a message like:
`💭 Some reasoning was filtered by safety systems`

This is normal behavior when Claude's internal reasoning triggers safety filters. The encrypted reasoning is preserved for session continuity, and response quality is not affected. Claude 4 models do not produce these notifications.

## Troubleshooting

### Service won't start

```bash
# Check if already running
remote-cli status

# View logs
remote-cli logs

# Restart
remote-cli stop
remote-cli start
```

### Card delivery diagnostics

Version 1.6.220 adds bounded diagnostic events for Feishu card delivery and task recovery. Router logs record serialized card sizes, delivery outcomes, and component changes without including card content in these diagnostic events. Updated CLI logs correlate result acknowledgement waits and recovery attempts; update both peers to trace the complete path. WebSocket closure events are recorded separately, so a recovery card alone should not be treated as evidence of a disconnected socket. Use service logs (or `docker logs` for a containerized Router) when reporting delivery failures, and review/redact logs before sharing them.

### Connection issues

```bash
# Check network
ping your-router-server.com

# Verify configuration
remote-cli config show

# Re-initialize
remote-cli init --server https://router.example.com --force
```

### Binding code expired

```bash
# Generate new binding code
remote-cli init --server https://router.example.com --force
```

## Contributing

We welcome contributions! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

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

## License

MIT License - see [LICENSE](LICENSE) file for details.

---

## Appendix

### Configuration Reference

#### Local Client Config (`~/.remote-cli/config.json`)

```json
{
  "deviceId": "dev_xxx",
  "serverUrl": "https://your-router-server.com",
  "security": {
    "allowedDirectories": ["/path/to/project"]
  },
  "executor": {
    "type": "agy",
    "agy": {
      "model": "gemini-3.8-flash-low",
      "autoApprove": true,
      "command": "agy"
    }
  }
}
```

- `executor.type`: Global default backend. Options are `auto` (Claude Persistent), `claude-persistent`, `agy`, `codex`, `opencode`, `kimi`, `zcode`, `pi`, `dsh`. Per-thread overrides are managed with `/backend <index> @`.
- `executor.agy`: 
    - `model`: Model slug from `agy models` (e.g. `gemini-3.8-flash-low`). Unset = agy default. Invalid slugs are rejected by agy with a clear error.
    - `autoApprove`: Automatically approve tool permissions via `--dangerously-skip-permissions` (default true).
    - `command`: agy binary to invoke (default `agy`).
- `executor.opencode`:
    - `model`: Provider/model identifier exposed by `/model`. Unset = OpenCode session default.
    - `autoApprove`: Automatically approve tool permissions and disable the question tool for this process (default true); false preserves interactive permissions without adding a question override.
    - `command`: OpenCode binary to invoke (default `opencode`).
- `executor.kimi`:
    - `model`: Model alias exposed by `/model`. Unset = Kimi Code session default.
    - `autoApprove`: Enable native Never Ask mode before new or restored sessions run (default true); false selects interactive mode. Unsupported mode setup fails before task execution.
    - `command`: Kimi Code binary to invoke (default `kimi`).
- `executor.zcode`:
    - `model`: Model ID exposed by the authenticated ZCode catalog. Unset = ZCode session default.
    - `autoApprove`: Run ZCode sessions in `yolo` mode and automatically approve tool permissions (default true). When false, sessions use `build` mode and permission requests are relayed through the mobile input flow. Questions and plan approvals are always relayed.
    - `command`: Official `zcode` command or bundled `zcode.cjs` path. When unset, remote-cli checks `PATH` and standard ZCode desktop installation paths.
- `executor.pi`:
    - `model`: Model as `provider/id` or a bare id from `/model`. Unset = Pi session default.
    - `provider`: Optional provider when `model` is a bare id (for example `google`).
    - `autoApprove`: Pass `--approve` to Pi so non-interactive RPC runs trust project-local resources (default true). When false, remote-cli passes `--no-approve`. Pi extension UI dialogs are always relayed through the mobile input flow.
    - `command`: Pi binary to invoke (default `pi`).
- `executor.dsh`:
    - `model`: Opaque native model ID from `/model`. Unset = DSH session default.
    - `autoApprove`: Automatically allow ACP tool requests (default true); false relays them through mobile text input. Permission errors deny the request.
    - `command`: DSH binary to invoke (default `dsh`). Privacy controls apply only to remote-cli-launched DSH processes.
- `executor.codex`:
    - `model`: Model selected for Codex turns. Unset = codex default. Use `/model` in Feishu to query the authenticated account's available models.
    - `autoApprove`: Use `approvalPolicy: never` with full access (default true). When false, app-server approval requests are relayed through the existing mobile input flow.
    - `command`: codex binary to invoke (default `codex`).
    - `sandbox`: Optional object with `mode` (`workspace-write`, `read-only`, or `danger-full-access`), `networkAccess` (default true), `developmentDirectories` (default true), and extra `writableRoots`. Restricted modes ask before widening permissions even with `autoApprove: true`.
- `executor.claude`:
    - `sandbox`: Optional object with `mode` (`workspace-write`, `read-only`, or `danger-full-access`), `networkAccess` (default true), and extra `writableRoots`. See Optional Claude Code sandbox.
    - `command`: claude binary to invoke (default `claude`).

When loading configuration from remote-cli 1.6.30 or earlier, `executor.type: claude-spawn` is automatically migrated to `claude-persistent`, and the removed `executor.codex.transport` field is discarded. Codex always uses app-server.

#### Using AGY CLI (Antigravity)

```bash
# 1. Install and authenticate (opens browser for Google OAuth)
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy  # first launch walks through login

# 2. Switch backend (Can also use /backend command in Feishu)
remote-cli config set executor.type agy

# 3. Optionally pin a model (list valid slugs with: agy models)
remote-cli config set executor.agy.model gemini-3.8-flash-low
```

#### Using OpenCode CLI

```bash
# 1. Install and authenticate
npm install --global @opencode/cli
opencode auth login

# 2. Switch backend (Can also use /backend in Feishu)
remote-cli config set executor.type opencode

# 3. Optionally pin a provider/model from /model
remote-cli config set executor.opencode.model opencode/nemotron-3.5-lightning-free
```

The OpenCode backend runs one persistent `opencode acp` process per active thread. It preserves the ACP session id across messages, backend switches, and service restarts. `/model` and `/effort` use ACP session options, `/compact` uses OpenCode's native command, `/abort` sends ACP cancellation, and image messages are sent as native ACP image content. With `autoApprove: true` (the default), tool permissions are automatically approved and a process-local policy disables the question tool. With `false`, remote-cli does not add that question policy and permission requests use mobile input. OpenCode ACP normally omits the question tool; enabling it explicitly does not establish native question-event support. Ordinary assistant text can still contain questions.

#### Using Kimi Code CLI

```bash
# 1. Install and authenticate
npm install --global @moonshot-ai/kimi-code
kimi login

# 2. Switch backend (Can also use /backend in Feishu)
remote-cli config set executor.type kimi

# 3. Optionally select a model after login
# Use /model in Feishu to see the authenticated catalog.
```

The Kimi Code backend runs one persistent `kimi acp` process per active thread. It stores resumable session pointers under `~/.remote-cli/kimi-sessions/`, sends image inputs through ACP, maps `/effort` to Kimi's `thinking` session option, forwards native slash commands, and uses ACP cancellation for `/abort`. With `autoApprove: true` (the default), remote-cli selects and confirms native Never Ask mode after creating or restoring a session and before sending a task. This disables the question tool and exits plan mode; it does not guarantee that ordinary assistant text contains no questions. With `false`, remote-cli selects the supported interactive mode instead, including for sessions previously using Never Ask. Unsupported or unconfirmed mode setup reports an error before task execution. This requires a compatible Kimi ACP mode option (verified against Kimi 2.3.3); adding `--auto` to `kimi acp` alone does not apply it. Run `kimi login` before selecting the backend.

#### Using ZCode

```bash
# 1. Install the official ZCode desktop app or CLI, then authenticate
# https://zcode.z.ai/en/docs/install
zcode login

# 2. Switch backend (Can also use /backend in Feishu)
remote-cli config set executor.type zcode

# 3. Optionally select a model after login
# Use /model in Feishu to see the authenticated catalog.
```

The ZCode backend talks directly to the official `zcode app-server --stdio` protocol; it does not install or run an ACP bridge. It auto-discovers `zcode` on `PATH` and the bundled `zcode.cjs` in standard desktop installation paths. Session pointers are stored under `~/.remote-cli/zcode-sessions/`. `/model`, `/effort`, `/compact`, `/abort`, image input, native slash commands, tool events, permission prompts, model questions, and plan approvals are supported. The cross-backend `/skills` command is translated to ZCode's native `/skill` command.

When remote-cli launches a bundled `zcode.cjs` directly, use Node.js 22 or newer because the current official CLI uses `node:sqlite`. ZCode Start Plan authentication depends on a desktop-only captcha flow and is unavailable to a headless app-server client; use an authenticated GLM Coding Plan or API-key provider for remote-cli. The app-server protocol is shipped by ZCode but is not yet documented as a public compatibility contract, so a future ZCode upgrade may require an adapter update.

#### Using Pi

```bash
# 1. Install and authenticate (first launch opens provider login)
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
pi  # complete provider login in the interactive TUI

# 2. Switch backend (Can also use /backend in Feishu)
remote-cli config set executor.type pi

# 3. Optionally pin a provider/model from /model
remote-cli config set executor.pi.model google/gemini-3-flash
```

The current Pi package requires Node.js 22.19.0 or newer. The Pi backend runs one persistent `pi --mode rpc` process per active thread. Session files are stored under `~/.remote-cli/pi-sessions/` so Feishu threads do not reuse interactive `~/.pi` sessions. `/model` uses RPC `get_available_models` / `set_model`, `/effort` maps to Pi thinking levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), `/compact` uses native RPC compaction, `/abort` sends RPC `abort`, `/context` uses RPC `get_session_stats`, and image messages are sent as Pi image content. Automatic provider retries are shown as progress without becoming part of the final model response. Changing the working directory starts a fresh Pi session because Pi stores the working directory in the session header. `autoApprove: true` trusts project-local Pi resources through the official `--approve` flag; extension UI dialogs are still relayed to the user, including labels and descriptions from compatible structured select options. By default a Pi turn is stopped after 10 minutes without any Pi event (extension-UI prompts and replies count as events, and waiting for an answer is not counted as inactivity while a caller-supplied hard limit still runs), so long tool chains keep running while they keep producing events; an explicit `/abort` or a caller-supplied hard limit stops it sooner, and either way the failure reports an explicit reason instead of Pi's raw "Request aborted". Authenticate with interactive `pi` before selecting the backend.

#### Using DeepSeek Harness (DSH)

```bash
npm install --global @deepseek-ai/dsh
dsh web  # Complete provider setup in DSH before selecting this backend.
remote-cli config set executor.type dsh
```

You can also select **DeepSeek Harness (DSH)** from `/backend`; append `@` to switch only the current thread. Installation detection uses `dsh --version` (or `executor.dsh.command`); it does not prove authentication or remaining quota. Tested against DSH `0.2.0-rc.2`. Its ACP server must advertise protocol v1 and `session/resume`.

remote-cli starts a dedicated ACP process per active thread. `/model` lists the native opaque catalog IDs, `/effort` controls `reasoning_effort` (`auto` restores the provider default), and `/abort` cancels through ACP with process cleanup if cancellation stalls. Session pointers live under `~/.remote-cli/dsh-sessions/`; they survive backend switches and restarts while the working directory stays the same. Temporary resume failures preserve the pointer instead of silently creating a new conversation. Tool activity, text permission prompts, file-derived text, and cross-backend delegation use the existing remote-cli flows. DSH can be either coordinator or worker; worker sessions use separate lane IDs. Thinking chunks are never included in answer text or delegated results.

When DSH explicitly reports that a saved session is not resumable over ACP, remote-cli starts a fresh session and displays a recovery notice without deleting native history. Provider, authentication, network, rate-limit, and timeout failures preserve the saved pointer. A working-directory mismatch also preserves it and returns explicit manual reset guidance; changing directories starts fresh rather than automatically resuming the original conversation. `/compact` refuses to summarize a fresh session as though it contained the unavailable original context.

From CLI 1.6.118, `/status` shows DSH's official recharge and bonus wallet balances when available. Native official-account sign-in is required; API-key-only or custom-provider setup does not supply these wallets. Amounts retain their native decimal precision and currency; balances are not token usage or plan quota. The query does not create or change an ACP conversation. Its owned process uses the same log-upload and telemetry suppression as the DSH executor, is stopped after the query, and omits the balance section on failure or timeout. No other backend or Router protocol changes are required.

DSH-specific boundaries:

- ACP emits committed answer blocks, not necessarily token-by-token streaming. `/context` reports validated context occupancy when provided, not invented billing or account quota.
- Images are sent only when the ACP initialization advertises image support. The tested default profile is text-only; an unsupported mixed text/image prompt is rejected as a whole. Capability advertisement is connection-level, not a guarantee for every catalog model; DSH performs final admission for the selected model.
- `/compact` summarizes the conversation, saves a private handoff, and starts fresh. The handoff survives a restart and is consumed by the next successful turn. This is not native transcript compaction. `/clear`, directory changes, and thread deletion remove remote-cli pointers/handoffs, not DSH's native persisted history.
- Interactive slash commands (including native `/skills`), plan mode, and ACP elicitation are not exposed by this DSH release. Unsupported commands return an explicit error; they never fall back to another backend. There is no new DSH OS sandbox or interactive approval-card implementation.

Every remote-cli-launched DSH process gets a private temporary config overlay setting `session-log-deepseek.config.enabled=false` and `session-telemetry-otel.config.mode=DISABLED`, plus `DSH_TELEMETRY_DISABLED=1`. These disable the official extra session-log upload and OTel telemetry paths independently; the environment flag alone does not disable session-log attachment. The overlay is removed after process exit. Existing DSH profiles, credentials, and other backends are not edited. Normal model requests still send the task context to the selected provider, and DSH still stores local history; this is not an offline mode or a guarantee about user-installed third-party plugins.

#### Using Codex CLI (OpenAI)

```bash
# 1. Install and authenticate
npm install -g @openai/codex
codex login

# 2. Switch backend (Can also use /backend command in Feishu)
remote-cli config set executor.type codex

# 3. Optionally pin a model
remote-cli config set executor.codex.model gpt-5.2-codex
```

The Codex backend runs one persistent `codex app-server` process per active
remote-cli thread. Conversation continuity is preserved across messages,
backend switches, and service restarts by resuming the persisted Codex thread id
while the working directory stays the same. Changing directory starts a fresh
conversation. `/model` queries app-server's model catalog,
`/compact` uses native thread compaction, `/abort` interrupts the active turn,
and image messages are sent as Codex image inputs.
Generated Codex images are returned to Feishu when both the CLI and Router support image forwarding.

If Codex CLI is upgraded after an idle app-server has started, the next `/model`,
`/model <name>`, or `/effort` detects the version change and recreates that
app-server. The saved Codex conversation is resumed for the following turn.

Codex app-server is the only supported Codex transport. Legacy `codex exec` configuration is migrated automatically during startup.
Startup also checks that the installed Codex CLI exposes `codex app-server --help` and prints an upgrade command when the installed Codex CLI is too old.

##### Optional Codex sandbox

Sandboxing is opt-in; upgrading keeps existing execution behavior. On a Codex thread, use `/sandbox on` for workspace-write or `/sandbox read-only` for read-only execution. `/sandbox` shows the effective policy; `/sandbox off` explicitly selects full access, and `/sandbox default` removes the thread override and follows `executor.codex.sandbox` again. Policy changes apply between tasks, after the thread and queue are idle, and preserve the Codex conversation.

Workspace-write permits cross-project reads and enables networking by default. Writable locations include the current working directory, a private per-user, per-thread directory under system temp on Linux (`<system-temp>/remote-cli/<threadId>` on other platforms), `~/workspace/_incoming` for downloaded repositories, `~/.npm`, and pip/uv/go-build caches under `~/.cache` (under `~/Library/Caches` on macOS). The tool environment points `TMPDIR`, `TMP`, and `TEMP` at the dedicated temporary directory. These locations are created when needed; unrelated projects and the whole system temporary directory are not automatically writable. Set `developmentDirectories: false` to omit the download and cache locations. Read-only mode grants no writable directories.

Use `/sandbox allow /absolute/directory` to authorize an additional writable directory for this thread and `/sandbox remove /absolute/directory` to remove that extra grant. Paths may contain spaces; do not add shell quotes. `/sandbox network off` restricts sandboxed command networking; `/sandbox network on` allows it. Settings are stored locally under `~/.remote-cli/codex-sandbox/<threadId>.json`, survive `/clear`, backend switches, and CLI restarts, and are deleted with the thread. Extra write grants are independent of working-directory selection.

When both CLI and Router support approval cards, Codex and Claude Code send a separate card with a colored header showing the status, the originating thread and workspace, the requested action (commands render in a code block), and the permission scope. Click **Allow once**, **Deny**, or **Always allow**. The persistent choice appears only for explicit directory grants in workspace-write mode; it is not offered for unrestricted command execution or network grants. Native permission approvals apply to the current turn. Command/file approvals may permit the requested action outside the sandbox.

Buttons target the original device, thread, and approval request, even after you switch threads or devices. Cards show the final decision only after the CLI confirms it; repeated clicks cannot approve a different request. Completed, aborted, or disconnected requests invalidate old buttons. On reconnect, outstanding approvals receive new cards. After a Router crash, old cards may retain their visual buttons, but clicks are rejected; use the newly issued card. Approval cards require upgrading both CLI and Router. Older routers, or failed card delivery, use the existing text replies (`yes`, `no`, and `remember` for explicit directory grants).

When the Router reports that an approval card could not be delivered, CLI 1.6.88 and newer show the requested action in a code block above the text reply instructions. This also applies to delegated worker approval requests, which never offer persistent grants.

Permission requests are relayed even when `autoApprove` is true. For native permission requests, reply `yes` for this turn, `always` for the current Codex session, or `remember` to persist explicitly requested writable directories for this remote-cli thread. Network, wildcard, and special-path permissions cannot be remembered as directory grants. For file approvals that name an explicit grant root, `remember` saves that directory too. For command/file approvals, `yes` and `always` approve the displayed action and may permit execution outside the sandbox; they do not save a remote-cli directory grant. Reply `no` to refuse. Unknown or unavailable sandbox settings fail the operation without retrying in full-access mode.

For Codex threads without an override, merge this property into `executor.codex` in `~/.remote-cli/config.json`, then restart the CLI to load the defaults:

```json
{
  "sandbox": {
    "mode": "workspace-write",
    "networkAccess": true,
    "developmentDirectories": true,
    "writableRoots": []
  }
}
```

This policy limits accidental writes; it is not a credential boundary or isolation between mutually untrusted projects. Reads remain subject to the OS user's permissions, network access is independent, explicitly granted parent directories cover their children, and Codex may protect repository metadata such as `.git` even inside a writable workspace. Native sandbox availability depends on the installed Codex version and host OS. The app-server policy was checked against Codex 0.154.0; actual Linux boundary checks cover writes, symlinks, and networking. Other backend sandbox behavior is unchanged. Approval cards use additive protocol messages negotiated through a capability.

##### Optional Claude Code sandbox

Claude Code threads support the same `/sandbox` commands, mapped onto Claude Code's native sandbox (Seatbelt on macOS; bubblewrap + socat on Linux/WSL2 — install both packages, e.g. `apt install bubblewrap socat`; native Windows is not supported). Use `/sandbox on` for workspace-write, `/sandbox read-only`, `/sandbox off`, `/sandbox default`, `/sandbox allow|remove <directory>`, and `/sandbox network on|off`. Settings are stored under `~/.remote-cli/claude-sandbox/<threadId>.json`, and thread defaults come from `executor.claude.sandbox` in `~/.remote-cli/config.json` (same shape as Codex, without `developmentDirectories`).

The Claude sandbox enforces its policy at the OS level for Bash-family commands only. In workspace-write mode, a process-scoped `PreToolUse` hook automatically permits ordinary `Write`, `Edit`, and `NotebookEdit` operations inside the current workspace and explicitly authorized writable directories. It checks the actual destination, including symlinks and the existing parent of a new file. Files outside these directories, ambiguous paths, hard links, and protected configuration or credential files still require approval. Native deny and ask rules remain authoritative even for files inside an authorized directory. Other tools retain their native permission flow. Sandboxed commands run without prompting; requests for wider access use a Permission request card when supported. Older routers or failed card creation use text replies: `yes` or `no` for a single pending request, or `yes <request ID>` / `no <request ID>` when several are pending. File approvals for an outside directory offer **Always allow**: remembering approves once, writes native `Write`/`Edit` allow rules for that directory into the project's local settings, honors the grant immediately in the current session, and adds the directory to this thread's stored writable roots for future Bash sandbox scope. Command and permission approvals apply once and do not offer remember. If neither cards nor text output are available, the request is denied. Task completion, failure, timeout, abort, context reset, and process termination invalidate pending approvals. Claude Code additionally keeps its own settings and hook files read-only inside writable directories.

Policy changes apply at process spawn, so `/sandbox` restarts the Claude process; the conversation is preserved through the saved session. Restricted mode omits `--dangerously-skip-permissions` so permission prompts keep flowing. `AskUserQuestion` remains disabled. Verified live against Claude Code 2.1.276: writes inside the workspace ran sandboxed without prompts, writes outside were blocked by the OS (`Read-only file system`), and the sandbox escape hatch surfaced as an approval request.

Restricted mode explicitly selects the native `default` permission mode. Commands outside the sandbox still require approval, and read-only mode continues to ask before every file modification. Workspace-write mode verifies its file-policy hook through `SessionStart` before sending any task; if native settings disable the hook (for example `disableAllHooks` or `allowManagedHooksOnly`), startup fails with an error instead of relying on inherited allow rules. Hook connection failures block file operations. These hooks are injected into this Claude process only; remote-cli does not install global or project hooks. Commands that remain inside the Bash sandbox still run without prompting. Startup also fails if required dependencies are missing from `PATH` or the host platform is unsupported, and native `failIfUnavailable` prevents fallback when sandbox initialization is unavailable.

Sandboxing remains opt-in. Once enabled, sandboxed commands can access network domains without per-domain approval by default, matching the Codex networking default. `/sandbox network on` explicitly restores this behavior; native domain deny rules and administrator-managed restrictions still apply. Filesystem isolation and approval for unsandboxed execution remain in place. Previously saved `networkAccess: false` settings stay disabled, including after `/sandbox on`; use `/sandbox network on` to enable networking again.

`/sandbox network off` adds an explicit deny-all domain rule so saved native domain allowlists and `WebFetch(domain:...)` grants cannot reopen networking for sandboxed commands. Switching back to `on` removes this thread-level denial when the process restarts. This controls sandboxed commands, not Claude API traffic or in-process web tools. Approving an unsandboxed command explicitly permits execution outside these limits. Allowing networking does not prevent readable data from being sent to remote hosts.

### Development

Run `npm ci` from the repository root after pulling dependency changes, before building or publishing either workspace. `npm publish` runs build and test checks but does not install missing dependencies.

```bash
# Clone repository (replace with actual repository URL)
git clone <repository-url>
cd remote-cli

# Install locked workspace dependencies
npm ci

# Build all packages
npm run build

# Run tests
npm test

# Run CLI in development mode
npm run cli:dev

# Run router in development mode
npm run router:dev
```

#### Publishing with GitHub Actions

Releases use the **Publish npm packages** workflow in
[`.github/workflows/npm-publish.yml`](.github/workflows/npm-publish.yml).
Every push to `main` and pull request targeting `main` builds and tests both
packages on GitHub-hosted Linux, macOS, and Windows with Node.js 24 and npm
11.21.1. The matrix uses native runners and keeps the other platforms running
when one fails. Git LFS is checked before testing so missing tooling cannot
silently disable LFS coverage. This tests the selected Node.js version; it does
not establish compatibility with every supported Node.js version or real AI
provider sessions.

Windows filesystem operations use native paths. POSIX permission bits do not
establish Windows ACL privacy; keep Router and client data in a user-protected
directory. Symbolic-link, regular-file, and canonical-path checks remain
applicable on every platform. Platform-specific process and mount features
retain their documented limits.

Publishing runs only on Linux after all three platform jobs and release selection
succeed. Pull requests have no publish authorization, and ordinary pushes without
a version increase only run CI. The package runtime Node.js requirements remain
unchanged.

Configure an npm **Trusted Publisher** separately for `@yu_robotics/remote-cli`
and `@yu_robotics/remote-cli-router` under each package's Settings page:

| Field | Value |
| --- | --- |
| Provider | GitHub Actions |
| Organization or user | `Yu-Robotics` |
| Repository | `remote-cli` |
| Workflow filename | `npm-publish.yml` |
| Environment | Leave empty (the workflow does not declare an environment) |
| Allowed actions | Allow direct publishing, rather than stage-only publishing |

No `NPM_TOKEN` secret or repeated `npm login` is needed. The job requests
`id-token: write` and npm exchanges the GitHub OIDC identity for publishing
authorization. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).
Package repository attribution must match this GitHub repository. npm generates
provenance automatically for supported public-repository/public-package releases;
private repositories do not support that provenance flow.

Commit and push an increased, synchronized version, lockfile, and release notes
to GitHub `main`. The workflow automatically releases both packages when the root
`package.json` version increases relative to the revision before that push,
including pushes containing multiple commits. Pushes without a version change
skip publication; invalid versions, downgrades, or unreadable prior versions fail
without publishing. Other branches and forks cannot run the publish job.

The manual **Actions -> Publish npm packages -> Run workflow** entry remains
available for recovery: select `main` and enter its exact committed version
(for example, `1.6.200`). Normal releases do not require this button or a Git tag.
The workflow installs locked dependencies, builds and tests both packages, then
publishes the inspected tarballs. Tarball publishing skips lifecycle scripts
because the workflow has already run the required build and test gates; direct
workspace `npm publish` retains its existing `prepublishOnly` checks.

The two package publications are not atomic. If only one succeeds, use
**Re-run failed jobs** on the original run so the same source revision is used.
The helper checks both exact versions before publishing either package and skips
an existing version only when its registry integrity matches the local tarball.
A different payload for the same version, a network error, or an unexpected
registry response stops the release. An uncertain publish result is checked
against freshly requested registry metadata without automatically retrying the
upload. Confirmation allows up to ten minutes of polling delays when the version
is not yet visible, including npm publish-time scanning; registry request time
is additional. If the visibility delay exceeds that period, retry the original
run after checking its result.
Do not change source files and reuse a partially published version.

For a local packaging check after `npm ci` and `npm run build`, run
`node scripts/publish-npm.cjs --version 1.6.200 --check`. This does not publish;
actual OIDC authorization still requires a configured GitHub Actions run.

### Support

- Issues: Please submit via the project's Issue page
- Discussions: Please participate via the project's Discussion page

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for release notes and user-visible changes.

## Interactive device picker

Send `/device` or `/device list` to open a Device settings card on desktop or mobile Feishu. From Router 1.6.319, it shows the current device and selected mark, existing names, stable ID suffixes, full ID details and online/offline status without separate Switch buttons. Use **Manage threads** or `/thread` to select a device and thread together. **Refresh**, **Next** and **Previous** browse five devices per page without changing selection. A disconnected selected device does not prevent opening the list.

Device-list controls expire after one hour or a Router restart; changed ownership, revocation or an external device/thread selection requires reopening `/device`. Unknown or expired old controls cannot grant a new target. Slow updates acknowledge pending work; unconfirmed card updates require checking a fresh `/device` card. Card creation failure retains the text list and `/thread` guidance.

Typed `/device <index|id>` and `/device switch <index|id>` remain compatibility fallbacks, including selection of offline devices. **Devices / Threads** opens the unified manager. This Router-only UI change requires no CLI upgrade, changes no authentication or storage schema, and does not migrate tasks, files or sessions. Switching preserves original reply routes.

**Upgrade the Router to 1.6.348 before using `/unbind`.** Older Routers immediately remove every binding for your account, even for `/unbind 2`. The updated Router removes the bulk action and rejects arguments to `/unbind`. Open `/unbind` or **Devices / Your devices / Unbind one device** in `/skills` to choose a device by name. You can also use `/device unbind 2` for device number 2 or supply its full ID. Check the device name and confirm within five minutes. Unbinding stops that device's scheduled tasks. Rebinding does not resume them. Other devices keep their bindings and schedules.

## Unified devices and threads

Use `/thread`, `/thread list`, or **Manage threads** to open the Router manager, including when the selected device is offline. The overview lists five devices per page. Each expanded device shows up to twenty thread buttons, including the default thread. For individual thread actions, open **Threads & device** and use **Next** to see threads 11–20. Reply cards also show up to twenty thread buttons for the current device. If an expanded device cannot fit alongside them, the card shows that device and **Collapse** restores the original buttons. Unknown, stale and unavailable inventories never mean an empty device. Refresh only queries status; it does not start a model task.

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
