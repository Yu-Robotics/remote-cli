# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Code Language Requirement

**CRITICAL: Code, comments, technical documentation, commit messages, and identifiers MUST be written in English. Approved localization exceptions are the Chinese user-facing release summaries and the user-requested Tips resources described below.**

- Literal Chinese is allowed only in `RELEASE_NOTES_ZH.md`, its generated release-note package artifact, `packages/router/src/tips/catalog.zh-CN.json`, `packages/router/src/tips/ui.zh-CN.json`, and their generated Tips illustrations/package assets and preview gallery. The user explicitly requested plain-language Chinese Tips with an illustration for each on 2026-10-25. Source code, comments, tests, and technical documentation remain English; localized tests use Unicode escapes or resource imports.
- All JSDoc comments must be in English
- All error messages and other user-facing strings must be in English; upgrade summaries may use the approved localized release notes.
- Commit messages must be in English
- Variable names, function names, and identifiers must use English words
- Code review comments and PR descriptions must be in English

This is a **strictly enforced** rule - unapproved Chinese text must not be added to code or technical documentation.

### User Release Summary Requirement

- Keep `CHANGELOG.md` as the English technical record and `RELEASE_NOTES_ZH.md` as the concise Chinese upgrade summary.
- Every new release must have a matching, nonempty version entry in both files. The CLI build validates both documents before packaging.
- Each user summary must contain one short `###` heading and one to six single-line bullets describing user-visible changes, not internal implementation details. Keep each summary within 2 KiB.
- Prefix each bullet with `[topic-id|Display title]`, using a stable English feature identifier and a stable user-facing title. The build strips this metadata from display Markdown and validates consistent titles across releases.
- Bundle summaries with their English technical details at build time; do not fetch, translate, or summarize them with a model at runtime.
- Aggregate the entire per-device upgrade range by feature and deduplicate identical items only. Preserve distinct changes in version details. Bound the overview and report omissions explicitly; never aggregate only the current detail page.
- Preserve silent first adoption, cumulative upgrade ranges, and old-peer compatibility when changing upgrade-card presentation.

### Communication vs Code

- **During conversation**: You may communicate in any language (Chinese, English, etc.)
- **Code submissions**: Code, comments, technical documentation, and commit messages MUST be in English; only the approved release summaries and Tips localization resources/generated artifacts may contain Chinese text.
- **Consistency**: Maintain the same language within a conversation context for better understanding

## Privacy and Secret Review Requirement

**CRITICAL: Before every commit, inspect the exact staged changes and all newly added artifacts for secrets and private information. Before every push, inspect the entire outgoing commit range, not only the final working tree. Do not publish until findings are resolved or confirmed to be non-sensitive fixtures.**

- Never commit credentials, API keys, access or refresh tokens, passwords, private keys, session cookies, authenticated URLs, webhook secrets, or unredacted logs and transcripts.
- Treat real deployment IP addresses, internal hostnames and endpoints, device and user identifiers, personal email addresses, home-directory paths, and customer or organization data as private unless explicitly approved for publication. Public project URLs, public attribution, and intentional Git author identity require classification, not automatic deletion.
- Use synthetic fixtures, `example.com`, reserved documentation IP addresses, and generic paths in tests and examples. Loopback addresses are not private deployment addresses. Do not copy real values into fixtures or allowlists.
- Check documentation, configuration examples, scripts, commit messages, generated files, screenshots, attachments, and binary metadata as well as source code. Secret scanners do not replace manual review for IP addresses and other identifying information.
- Report findings using type, file, line, and commit identifiers; never echo complete secret values or add them to audit reports, logs, review comments, or new commits. Do not upload repository contents or candidate secrets to external scanning services, and do not test discovered credentials against live services.
- Removing a value from the latest tree does not remove it from Git history. When auditing history, include all available branch and tag histories and clearly state unavailable refs, binary/OCR limitations, and other coverage gaps.
- Exposed credentials require revocation or rotation by their owner. History rewriting, force-pushing, deleting refs or artifacts, and changing deployed credentials require explicit user authorization; never perform them as an automatic cleanup step.
- Record the checks performed and unresolved limitations at handoff. Do not claim that a scanner result proves the repository contains no private information.

## README Synchronization Requirement

**CRITICAL: When modifying any README file, you MUST update ALL README files to maintain consistency.**

This project maintains two README files:
- `README.md` - English documentation (default)
- `README_ZH.md` - Chinese documentation

**Rules:**
1. **Always modify both files** when updating documentation
2. **Keep section structure identical** - same order, same hierarchy
3. **Keep content equivalent** - English and Chinese should convey the same information
4. **Update links** - Ensure cross-references between READMEs are correct
5. **Verify both files** before committing

**Example:** If you add a new feature to Features section in README.md, you MUST also add it to README_ZH.md in the same position.

**Customer-facing change rule:** Any change that affects user-visible behavior, commands, configuration, backend usage, help text, setup steps, or operational workflows MUST include a review of `README.md` and `README_ZH.md`. Update both files when the change requires documentation, even if the initial code change does not touch a README file. Keep the two files structurally aligned and verify them before committing.

## Version Bump Requirement

**CRITICAL: When bumping version numbers, you MUST update ALL package.json files to maintain consistency.**

**CRITICAL: After completing any source-code change that affects actual runtime behavior, you MUST proactively bump the project version before handing off the change. This does not apply to comment-only changes or test-only changes.**

Behavior changes include new commands, changed command semantics, backend behavior, protocol handling, user-visible output, configuration behavior, and operational workflows. The version bump must be included in the same change set and kept synchronized across all package manifests and the lockfile when applicable.

This project maintains version numbers in three locations:
- `package.json` - Root package version
- `packages/cli/package.json` - CLI package (`@yu_robotics/remote-cli`)
- `packages/router/package.json` - Router package (`@yu_robotics/remote-cli-router`)

**Rules:**
1. **Always update all three package.json files** when bumping versions
2. **Keep versions synchronized** - all packages must use the same version number
3. **Commit together** - version bumps must be committed as a single commit
4. **Verify before pushing** - ensure all version numbers match

**Example:** When bumping from 1.1.0 to 1.1.1:
```bash
# Update all three package.json files
# package.json
# packages/cli/package.json
# packages/router/package.json

# Verify
npm run build

# Commit as single commit
git commit -m "chore: bump version to 1.1.1"
```

## Testing Requirement

**CRITICAL: All code changes MUST include corresponding test coverage.**

- **For new features**: Write unit tests, integration tests, and update E2E tests if needed
- **For bug fixes**: Add regression tests that verify the fix
- **For refactoring**: Ensure existing tests pass and add new tests for changed behavior
- **For new files**: Create corresponding test files in the `tests/` directory
- **Minimum coverage**: 80% code coverage

**Test file organization:**
- Unit tests: `packages/*/tests/*.test.ts` - Test individual components
- Command tests: `packages/*/tests/commands/*.test.ts` - Test CLI commands
- Integration tests: `packages/*/tests/integration/*.test.ts` - Test complete workflows

Every commit that modifies source code MUST include the corresponding test changes. Test files are an integral part of the project and must be committed together with the source code.

### Cross-Platform Test Compatibility

**CRITICAL: Every implementation and test change MUST be reviewed for Linux, macOS, and Windows compatibility. A passing Linux run alone does not establish cross-platform correctness.**

- Build host-native fixture paths with `path.join`, `path.resolve`, `os.tmpdir`, and isolated temporary directories. Do not hard-code `/tmp`, `/home`, `/Users`, a drive letter, a path separator, or a PATH delimiter unless that exact platform syntax is the subject of the test. Use `path.posix` and `path.win32` explicitly when testing platform-specific path semantics on another host.
- Canonicalize temporary roots with `fs.realpath` before configuring directory guards, allowlists, or identity comparisons. Account for macOS aliases such as `/var` versus `/private/var`; do not weaken production symlink or canonical-path checks to make fixtures pass.
- Isolate home-dependent tests by mocking `os.homedir()` consistently with the fixture, and restore all environment changes and mocks afterward. Consider `HOME`, `USERPROFILE`, and Windows home-drive variables where the code uses them. Never let a test read or modify real credentials, configuration, or sessions because one platform ignores an environment override.
- Cover relevant differences in drive letters, UNC paths, case sensitivity, trailing separators, and symlink privileges. Detect unsupported filesystem capabilities explicitly and document narrowly scoped skips; do not skip entire Windows or macOS suites to hide fixture failures.
- Use Node filesystem and process APIs for portable fixtures. Review executable extensions, argv quoting, shell availability, `path.delimiter`, process signals, and process-group support. Keep POSIX-only helpers explicitly platform-scoped, and close file handles and await child exit before cleanup so Windows file locking does not invalidate tests.
- For a platform-specific regression, add coverage for the failing platform behavior as well as the ordinary path. Mocked `process.platform`, `path.win32`, and synthetic fixtures test selected branches; they do not replace execution on that operating system.
- Run affected tests and builds on available Linux, macOS, and Windows runners or CI jobs. At handoff, state which platforms actually ran and which remain unverified. Require native runner or CI evidence before claiming that all three platforms pass.

## Project Overview

This is a remote CLI tool that allows developers to control Claude Code CLI from their mobile phones via Feishu (飞书) messaging. The system enables developers to write code remotely when away from their computers, providing a mobile-friendly interface to Claude Code's capabilities.

**Core Architecture:**
- **Monorepo structure** with two main packages:
  - `packages/cli`: Local client that runs on the developer's machine
  - `packages/router`: Routing server that manages user binding and message forwarding via Feishu
- **Local client** connects to a router server via WebSocket and executes Claude Code commands
- **Security model**: Working-directory selection controls + device authentication; backend processes retain OS user permissions; Codex supports opt-in native command sandboxing

## Development Commands

### Building
```bash
# Build all packages
npm run build

# Build specific workspace
npm run build -w @yu_robotics/remote-cli        # CLI package
npm run build -w @yu_robotics/remote-cli-router # Router package
```

### Testing
```bash
# Run all tests
npm test

# Run tests for CLI package only
npm test -w @yu_robotics/remote-cli

# Run tests with coverage
npm run test:coverage -w @yu_robotics/remote-cli

# Run a single test file
npm test -w @yu_robotics/remote-cli -- DirectoryGuard.test.ts

# Run tests for a specific command
npm test -w @yu_robotics/remote-cli -- commands/init.test.ts

# Run integration tests
npm test -w @yu_robotics/remote-cli -- integration/full-workflow.test.ts
```

### Development Mode
```bash
# Run CLI in dev mode (with file watching)
npm run cli:dev

# Run router in dev mode
npm run router:dev
```

## Architecture Decisions

### ConfigManager Pattern (CRITICAL for Tests)

The ConfigManager uses a **static factory pattern** that reads configuration from disk on initialization:

```typescript
// Each call creates a NEW instance reading from disk
const config1 = await ConfigManager.initialize();
config1.set('key', 'value');
await config1.save();

// This will see the NEW value because it reads from disk again
const config2 = await ConfigManager.initialize();
config2.get('key'); // Returns 'value'
```

**Why this matters for tests:**
- Commands like `startCommand()` and `stopCommand()` modify config and save it to disk
- Any `config` variable you hold in memory becomes **stale** after commands run
- You MUST call `ConfigManager.initialize()` again to see updated values
- Example: After `startCommand()`, reload config to verify `service.running` changed:
  ```typescript
  await startCommand();
  // OLD: const running = config.get('service.running'); // WRONG - stale!
  // NEW: Must reload
  const freshConfig = await ConfigManager.initialize();
  const running = freshConfig.get('service.running'); // Correct
  ```

### Test Isolation on macOS

The CLI uses `os.homedir()` to locate the config directory (`~/.remote-cli/`). On macOS, `os.homedir()` does NOT respect `process.env.HOME` changes. Tests must mock it:

```typescript
import os from 'os';
import { vi } from 'vitest';

// Capture the original function before mocking to avoid recursive fallback.
const originalHomedir = os.homedir.bind(os);
vi.spyOn(os, 'homedir').mockImplementation(() => process.env.HOME || originalHomedir());
```

Without this mock, tests will write to the real home directory and contaminate each other.

### Security Architecture

**DirectoryGuard** validates working-directory selections and explicitly guarded local image reads:
1. **Path normalization**: Resolves `~`, relative paths, and absolute paths
2. **Whitelist enforcement**: Checks selected paths against `config.security.allowedDirectories`
3. **Scope**: These checks do not intercept arbitrary file access or shell commands inside backend processes

The security model has **two application-level layers**:
1. **Directory whitelist**: `DirectoryGuard.isSafePath()` checks working directories
2. **Device authentication**: Router server binds devices to specific users via Feishu binding flow

remote-cli does not install a global Claude Code `PreToolUse` hook. DirectoryGuard controls which working directory a thread may select, but it is not a process sandbox; AI backend processes inherit the permissions of the operating-system user.

## Key Implementation Patterns

### Message Flow
```
User's Phone → Feishu → Router Server → WebSocket → Local CLI → Claude Code
                                                                      ↓
User's Phone ← Feishu ← Router Server ← WebSocket ← Local CLI ← Results
```

### Error Handling
- Commands return `{ success: boolean, message?: string, data?: any }`
- Always provide user-friendly error messages
- For validation errors, include what was expected vs what was provided

### Testing Strategy
The test suite follows TDD principles:
- **Unit tests**: Test individual components (`DirectoryGuard`, `ConfigManager`, `WebSocketClient`)
- **Command tests**: Test CLI commands in isolation with mocked dependencies
- **Integration tests**: Test complete workflows (init → start → stop)
- **Coverage requirement**: 80%+ (unit + integration + E2E)

Integration tests validate:
- Full user journey (init, start, status, stop)
- Config persistence across operations
- Error handling (network failures, missing configs)

## CLAUDE.md and AGENTS.md Link Requirement

**CRITICAL: When creating a new `CLAUDE.md` at any directory level, you MUST also create an `AGENTS.md` symbolic link next to it that points to that `CLAUDE.md`.**

- The `AGENTS.md` link must live in the same directory as the new `CLAUDE.md`
- The link target should be the sibling `CLAUDE.md` file (for example: `AGENTS.md -> CLAUDE.md`)
- Do this for every new `CLAUDE.md`, including nested package or subdirectory files
- Binding flow simulation

## File Structure Conventions

### Source Code Organization
```
packages/cli/src/
  commands/      # CLI command implementations (init, start, stop, status, config)
  client/        # WebSocket client and message handling
  config/        # Configuration management
  executor/      # AI CLI integration (ClaudePersistentExecutor, AgyExecutor, CodexAppServerExecutor, PiExecutor, IExecutor)
  hooks/         # Claude Code hooks and Feishu notification adapter
  security/      # Directory guard and legacy Claude hook cleanup
  types/         # TypeScript type definitions
  utils/         # Utility functions (FeishuMessageFormatter, stripAnsi)

packages/router/src/
  binding/       # User-device binding management (BindingManager)
  commands/      # Router CLI commands (config, start, stop, status)
  config/        # Router configuration management
  feishu/        # Feishu API client and long connection handler (FeishuLongConnHandler)
  storage/       # Data persistence (JsonStore, MemoryStore)
  types/         # TypeScript type definitions
  utils/         # Utility functions (PidManager)
  websocket/     # WebSocket connection hub
```

### Test Organization
```
packages/cli/tests/
  *.test.ts              # Unit tests (named after source file)
  commands/              # Command-specific tests
  integration/           # Full workflow integration tests

packages/router/tests/
  *.test.ts              # Unit tests for router components
```

## Implementation Notes

### Router Server
The router server is fully implemented with:
- `websocket/ConnectionHub.ts`: Manage WebSocket connections from local clients
- `binding/BindingManager.ts`: Manage user-device bindings with JSON file storage
- `feishu/FeishuClient.ts`: Feishu API wrapper for sending messages
- `feishu/FeishuLongConnHandler.ts`: Feishu long connection handler (receives messages from Feishu and routes to clients)
- `storage/JsonStore.ts`: Persistent JSON file storage (replaces Redis)
- `storage/MemoryStore.ts`: In-memory storage with TTL support
- `utils/PidManager.ts`: Server process management

### WebSocket Protocol

Use the current [CLI types](packages/cli/src/types/index.ts), [Router types](packages/router/src/types/index.ts), [WebSocketClient](packages/cli/src/client/WebSocketClient.ts), and [Router dispatcher](packages/router/src/server.ts) as the protocol reference. The Router's generic `WSMessage` envelope does not describe every wire message: registration uses nested `data`, while commands, streaming output, and final responses carry their payload fields at the top level.

- Registration exchanges the protocol version and optional capabilities such as `queueStarted`, `taskRecovery`, and `approvalCards`.
- `threadId` associates commands and output with a remote-cli thread; a backend's session ID is a separate identifier.
- Streaming supports text, tools, images, filtered-thinking notices, and plan messages. Native background terminal events remain internal; Router 1.6.228 and newer quietly discard legacy `task_notification` frames.
- Queue-start and task-recovery messages establish fresh execution cards before subsequent output is routed to them. Recovery sends metadata and later output, not a replay of disconnected output.
- Follow the Protocol Versioning section below and both compatibility test files when changing the wire format.

### Redacted Thinking Handling

`ClaudePersistentExecutor` recognizes `redacted_thinking` messages and assistant content blocks. It invokes `onRedactedThinking()` instead of streaming encrypted content. The Router receives `streamType: 'redacted_thinking'` and renders a filtered-reasoning notice.

Claude Code owns API history and session persistence. The executor's output buffer is not an API transcript: assistant blocks add a truncated diagnostic marker rather than the original encrypted block. Do not use this buffer to reconstruct API history or claim that remote-cli replays encrypted reasoning itself.

The [historical investigation](REDACTED_THINKING_ANALYSIS.md) records the original analysis and proposed tests; its model-specific assumptions are not a current backend support matrix.

## AGY CLI (Antigravity) Support

The CLI supports AGY CLI (Google Antigravity's agentic CLI, binary `agy`) as an alternative AI backend via its persistent **ACP** protocol (native acceptance baseline: AGY 1.5.10).

### Setup

AGY CLI is auto-detected if already installed on the local machine (`agy --version`). No installation is performed by remote-cli.

1. Install and authenticate AGY CLI (Google OAuth in browser):
   ```bash
   curl -fsSL https://antigravity.google/cli/install.sh | bash
   agy  # first launch walks through login
   ```

2. Switch backend via Feishu chat (no manual config needed):
   ```
   /backend
   /backend <index>
   /backend <index> @
   ```

   Use the index shown by `/backend`. The command without `@` switches all
   threads and clears per-thread overrides; adding `@` switches only the
   current thread. Use `/backend default @` to follow the global backend again.

3. The successful `/backend` response applies the switch to future commands immediately; no service restart is required. A global switch is rejected while any thread is running.

### Executor Config Fields (`executor` in config)

| Field | Values | Default | Description |
|-------|--------|---------|-------------|
| `executor.type` | `auto`, `claude-persistent`, `agy`, `codex`, `opencode`, `kimi`, `zcode`, `pi` | `auto` | Which AI CLI backend to use (managed via `/backend` command) |
| `executor.agy.model` | model slug from `agy models` (e.g. `gemini-3.8-flash-low`) | *(unset)* | Model to use. Must be a slug from `agy models`; invalid slugs are rejected by agy with a clear error. Unset = agy default. |
| `executor.agy.autoApprove` | `true`/`false` | `true` | Auto-approve tool permissions via `--dangerously-skip-permissions` |
| `executor.agy.command` | binary command | `agy` | Override agy binary |

### Architecture (AGY)

`AgyExecutor` owns one `AgyAcpRuntime` per active thread. There is no persistent
stream-json execution path or fallback. ACP initial settings are confirmed before
prompt admission; live model/effort and AGY-specific mode controls require an idle
host without retained schedules. Loading or changing controls cannot grant fresh
scheduling admission. Shared ACP defaults for other backends remain unchanged.

From CLI 1.6.260, AGY main conversations and managed workers use ACP exclusively.
AGY 1.5.10 is the native acceptance baseline. Linux, macOS and Windows x64/ARM64
require the matching published remote-cli native helper. Missing helpers or unsupported
native controls fail visibly; no conversation transport fallback is attempted.
Legacy stream-json selections refuse execution. Use explicit main `/clear`, a worker
card's Clear action, or parent `/clear` after task and artifact closeout. No history is
silently migrated, replaced or erased; existing ownership and deletion guards remain.

Live `/model` and `/effort` changes use confirmed native controls on the same ACP
session. They require idle chat without retained schedules. Settings and managed-tool
reconnection permanently disable scheduling on that host; loading never creates fresh
schedule admission. Manual permissions use existing approval cards or text replies.
Cancellation uses ACP cancel. Completed tool effects remain. From CLI 1.6.304,
ordinary main conversations use native request completion rather than reconstructed
tool-success receipts to admit the next human message or idle model control.
A returned native error, missing observational hooks, or incomplete tool history
does not permanently block the conversation. Native failures still report failure.
Failed AGY worker startup retains its runtime until exact process-group exit can
be checked. Missing allocation or native-history receipts keep their recovery and
deletion restrictions, but do not independently block ordinary workspace execution
after the original worker group is confirmed stopped.
An outstanding native request, including one whose local cancellation (5 s) or
`session/set_config_option` (10 s) wait timed out, must settle or undergo confirmed
process-group retirement via `close()` before another request (from CLI 1.6.307,
timed-out waits stay attached so late native replies settle on the same live host,
explicit `/abort` retires unsettled non-active requests via `close()` and stays
retryable if `close()` fails, and actual child exit clears pending request flags).
Automation, worker reuse, task mutation and durable checkpoints keep their separate
ownership and history checks; ordinary continuation does not grant those rights.
From CLI 1.6.307, healthy live main hosts remain on the ordinary `execute()` path
without consulting `agy-confirmations.json`, non-main turns preserve streamed ACP
output on `end_turn` without hook `Stop` unless native schedules are retained
(while separating truthful `success: false` display for non-error `Stop` failures
such as `MAX_ITERATIONS` from runtime settlement on `end_turn`),
corrupt session pointers are durably quarantined to `<pointer>.corrupt-*` while OS
read errors propagate, failed `session/load` does not set `allocationUnconfirmed`,
and model catalog failures log bounded redacted AGY-local diagnostics.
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

A new assignment on a reused AGY worker lane can load the same native
conversation after an interrupted task. Remote CLI verifies the identity of
the saved conversation and the exit of the previous managed process group.
The old shell result may still be missing even when both checks pass.
The new assignment receives the earlier conversation as context and starts
with its own objective. The old assignment keeps its recorded outcome.
A missing terminal receipt or a denied tool in that history does not require
the user to clear the worker. Commands and permissions from the previous
assignment are not replayed or carried forward. Nonforeground permission
requests are denied; only the current foreground turn uses approval cards/text.
No automatic schedule recovery, replay, checkpoint restoration or exit-time model
handoff is used.

AGY hook overlays use a per-HOME kernel gate and durable child-process ownership
journal. After a crash, explicit clear can be followed by fresh startup only when
the previous owner and exact native group are proved absent. A dead parent alone
is insufficient. Unrelated hook groups and edits are preserved. Unknown older
overlays, changed files, unresolved launches and uncertain descendant exit are
refused with ownership guidance; preserve the affected thread/lane and use a new
one pending inspection. Windows crash leftovers without an exact tree-exit receipt
remain refused until same-host reboot evidence is available. No saved conversation
is loaded by overlay restoration. Worker-card Clear refuses unidentified allocation
or schedule ownership instead of reporting success while leaving execution blocked.

With CLI and Router 1.6.286, an ordinary message from the bound Feishu user
can resume the same saved main ACP conversation after host loss, including
when the clean checkpoint is missing. Verify the original session and message
route. From CLI 1.6.297, a bound timer may also reload the same verified native
session for its new occurrence. An old timer lacking verifiable binding or a
matching creation receipt still requires an authenticated message. Explicit `/clear`
may archive a selection when ownership guards permit,
without executing or erasing its native history. Unconfirmed allocation and schedule
ownership remain blockers; use a new thread when guided to do so. Thread data erasure
has stricter proof requirements than selection reset. From CLI 1.6.270, an idle
thread with only detached main ACP history can be deleted with `/thread delete`.
From CLI 1.6.307, idle AGY threads with recovery markers, post-restart ACP
pointers without prior `/clear`, or retained AGY worker native files also permit
logical `/thread delete` with native files preserved byte-identically on disk
(unretired `.native-schedules`, active processes, busy queues, and unconfirmed
shutdowns still block deletion). From CLI 1.6.308, `loadAgySessionPointer`
preserves pre-R1 read/continuity/detach admission for valid symlinks, dangling
symlinks (treated as absent), hardlinks, and >64 KiB valid JSON without touching
external link targets while keeping physical native erasure strictly canonical
(`retain-only` otherwise), `shouldRetainAgyWorkerLaneFiles` retains unproven-exit
`agy-homes/<executorId>` content when the pointer is absent and fails safe by
retaining on observational `EACCES`/`EIO` errors, startup-loaded dirty AGY
restart-orphan worker lanes with a verified Part B sidecar permit AGY-only logical
`/delegation reset` and `/thread delete` (including `/thread delete` after `/clear`
or `/new` queued `nativeDeleteRequested`, keeping the lane record and exit-gated
deletion queue intact), `resetWorkerLanes` preserves per-lane partial-success
semantics without a preflight (`closeoutRemovedLane` still refuses non-AGY or
ineligible Part B orphans), and AGY worker capture/reuse tolerate unrelated
unparseable sibling pointers while keeping erasure verification strict. Non-AGY
reset/deletion gates and `DelegationOwnership` locks remain unchanged (uncertain
ownership metadata and live foreign writers remain explicit fenced gaps).
Its name and thread slot become available immediately. On supported local Linux
volumes, the CLI can erase the old history on startup after a subsequent host
reboot if it can still verify the files and their ownership. On other platforms
or when ownership is uncertain, it keeps the files under the deleted thread's ID.

From CLI 1.6.287, a successful idle native Stop and ACP end_turn on the original
main chat allow a fresh authenticated Feishu follow-up despite incomplete tool
receipts. Keep automation, worker reuse, process-group cleanup and durable
checkpoints on their separate ownership checks. A failed or unconfirmed
native terminal cannot provide this foreground admission.

Per-thread HOME links share authentication/configuration and programs while native
conversation storage remains per-thread. These links are not an OS sandbox.
Preserve current-owned-host retirement before clear, exact group joins, in-turn
schedule purge and outbox receipts. Read-only `agy models` and `agy -p` helpers may
remain; conversational slash text must never masquerade as a local information result.

---

## Codex CLI (OpenAI) Support

The CLI supports OpenAI's Codex CLI (binary `codex`) as an alternative AI backend via the persistent **`codex app-server`** transport.

### Setup

Codex CLI is auto-detected if already installed on the local machine (`codex --version`). No installation is performed by remote-cli.

1. Install and authenticate:
   ```bash
   npm install -g @openai/codex
   codex login
   ```

2. Switch backend via Feishu chat (no manual config needed):
   ```
   /backend
   /backend <index>
   /backend <index> @
   ```

   Use the index shown by `/backend`. The command without `@` switches all
   threads and clears per-thread overrides; adding `@` switches only the
   current thread. Use `/backend default @` to follow the global backend again.

3. The successful `/backend` response applies the switch to future commands immediately; no service restart is required. A global switch is rejected while any thread is running.

### Executor Config Fields (`executor` in config)

| Field | Values | Default | Description |
|-------|--------|---------|-------------|
| `executor.type` | `auto`, `claude-persistent`, `agy`, `codex`, `opencode`, `kimi`, `zcode`, `pi` | `auto` | Which AI CLI backend to use (managed via `/backend` command) |
| `executor.codex.model` | model name (e.g. `gpt-5.2-codex`) | *(unset)* | Model passed as `-m`. Unset = codex default. |
| `executor.codex.autoApprove` | `true`/`false` | `true` | Use full access unless a restricted sandbox mode is configured; restricted modes relay approvals |
| `executor.codex.sandbox` | Optional sandbox configuration object | *(unset)* | Native mode, networking, development directories, and extra writable roots; see README |
| `executor.codex.command` | binary command | `codex` | Override codex binary |
| `executor.claude.sandbox` | Optional sandbox configuration object | *(unset)* | Native mode, networking, and extra writable roots for Claude Code; see README |
| `executor.claude.command` | binary command | `claude` | Override claude binary |

### Architecture (Codex)

```
packages/cli/src/executor/
  CodexAppServerExecutor.ts # persistent app-server executor (implements IExecutor)
```

CodexAppServerExecutor keeps one app-server process per active thread. It uses app-server requests for turns, model catalog lookup, reasoning effort updates, compaction, and turn interruption. The persisted Codex thread id is resumed after process recreation, backend switches, and service restarts while the working directory stays the same. Changing directory clears the binding and starts a fresh conversation on the next command.

- `/model` stores the selection under `thread.models.codex`; bare `/model` queries the app-server model catalog. `/effort` stores the per-thread override under `thread.efforts.codex`; `auto` clears it and restores the selected model's default reasoning effort.
- Startup verifies that the installed Codex CLI exposes `codex app-server --help` and prints an upgrade command when it does not.
- Initialization uses the native `codex-backend` exemption to preserve app-server User-Agent construction rather than assigning the integration name as its originator or appending a remote-cli suffix. Keep truthful product title/version metadata and the required handshake. Do not hard-code a replacement HTTP User-Agent, copy the TUI identity, or change global Codex configuration. This relies on a native internal-name convention verified against Codex 0.166.0; recheck it when changing supported native versions.
- Configurations from remote-cli 1.6.30 or earlier are migrated on load: `claude-spawn` becomes `claude-persistent`, and `executor.codex.transport` is removed.

Known gaps vs Claude backend: no native Claude hook events. The app-server path supports Codex image inputs.

Codex background command and sub-agent terminal tracking remains process-local and depends on native event availability. Keep the `onTaskNotification` completion callback installed for native item consumption and deduplication, but do not publish these events to Feishu. Standalone background terminal cards are retired from 1.6.228; see [Background Task Notifications](README.md#background-task-notifications).

**Slash passthrough (Codex)**: none — app-server has no interactive TUI slash-command protocol, so backend-specific slash commands are rejected. remote-cli's built-in commands (`/clear`, `/compact`, `/model`, `/effort`, ...) are handled locally.

**Compact**: `/compact` uses app-server thread compaction.

**Approval cards**: Codex and Claude Code emit optional `onApprovalRequest`/`onApprovalResolved` callbacks. `MessageHandler` negotiates `approvalCards` and forwards request IDs independently of task-output recovery; pending approvals are replayed on registration. Router `ApprovalCards` owns rendering and validates the original user, device, card, and request before returning an `approval_response`. Only a CLI `approval_resolved` acknowledgement marks the card approved; terminal events invalidate remaining requests. Old peers and failed card creation retain text input. Claude uses one-time approvals, with `yes` / `no` text fallback and request IDs to disambiguate concurrent approvals. Its pending requests capture the original resolution callback and expire with their task or process. Other backends do not emit these callbacks yet.

**Sandbox**: `/sandbox` works for Codex and Claude Code threads. `CodexSandbox.ts` resolves native thread/turn policies and persists per-thread overrides in `~/.remote-cli/codex-sandbox/`. Workspace-write permits broad reads and networking, with writes to the current workspace, dedicated temporary/download paths, common caches, and explicit directory grants. Restricted modes never automatically accept requests to widen permissions. Native permission requests support `remember` for persistent writable-directory grants. Conversation resets retain these settings; deleting a thread revokes them. See [Optional Codex sandbox](README.md#optional-codex-sandbox). The Claude Code variant lives in `executor/claude/ClaudeSandbox.ts` (overrides in `~/.remote-cli/claude-sandbox/`); it injects native sandbox settings and an embedded permission-prompt MCP server (`executor/claude/approvalMcpServer.ts`) at process spawn, so policy changes recycle the Claude process and restricted mode omits `--dangerously-skip-permissions`. Claude's OS sandbox covers Bash-family commands. In workspace-write mode, `filePolicyHook.ts` uses the local socket to request a `ClaudeFilePolicy.ts` path decision before native permission evaluation; ordinary files inside the workspace or explicit writable roots are allowed, while outside writes and protected paths ask. Native deny/ask rules retain precedence. A SessionStart handshake verifies the process-scoped hook before any task is sent; disabled hooks fail startup. Read-only mode retains blanket file approvals. No global or project hook files are installed. Sandboxed command networking is enabled by default with a native domain wildcard; explicit native denials and managed domain restrictions still apply. `/sandbox network off` injects a deny-all rule, and stored network-off overrides survive later `/sandbox on` calls. Network policy changes retain filesystem isolation and approval for unsandboxed commands. See [Optional Claude Code sandbox](README.md#optional-claude-code-sandbox).

---

## OpenCode CLI Support

The CLI supports OpenCode through a persistent `opencode acp` child process. `AcpClient` implements the ACP JSON-RPC transport without an extra runtime dependency. `OpenCodeExecutor` configures the shared `AcpExecutor`, which owns session persistence and maps session updates onto `IExecutor` callbacks.

- Session pointers are stored per thread under `~/.remote-cli/opencode-sessions/` and loaded after process recreation or backend switches.
- `/model` and `/effort` read and update ACP session configuration options.
- `/compact` is sent through the ACP prompt protocol, `/abort` sends `session/cancel`, and image inputs use ACP image content blocks.
- With `executor.opencode.autoApprove: true` (the default), tool permission requests choose an allow option. The managed child process merges valid inherited `OPENCODE_PERMISSION` rules with a final `question: 'deny'` rule and sets `OPENCODE_ENABLE_QUESTION_TOOL=false`; invalid inherited rules fail startup explicitly. This does not modify global or project configuration or the parent environment. With `false`, remote-cli adds no question override and relays permissions through mobile input, preserving native interactive behavior.
- Any recognized ACP ask-user choices that still arrive remain interactive and accept an option name or number; they are never automatically answered. OpenCode ACP normally omits the question tool, and explicitly enabling it does not establish native question-event support. Ordinary assistant text can still contain questions.
- OpenCode-specific slash commands, including `/skills`, are sent through ACP.

Architecture:

```
packages/cli/src/executor/
  OpenCodeExecutor.ts       # OpenCode-specific ACP configuration
  AcpExecutor.ts            # Shared execution and session persistence
  acp/AcpClient.ts          # ACP process and JSON-RPC transport
  acp/AcpTypes.ts           # ACP transport types
```

## Kimi Code CLI Support

The CLI supports Kimi Code through its official persistent `kimi acp` server. `KimiExecutor` configures the shared ACP execution path for Kimi-specific session storage and the `thinking` configuration option.

- Install with `npm install --global @moonshot-ai/kimi-code` and authenticate with `kimi login`.
- Session pointers are stored per thread under `~/.remote-cli/kimi-sessions/`.
- `/model` uses the ACP model option; `/effort` maps to Kimi's `thinking` option, where `auto` sends `on` so Kimi chooses the model's default effort.
- After every new or restored session, and after applying configured model/effort settings, remote-cli requires an advertised ACP `mode` option and confirms the returned mode before prompting. `executor.kimi.autoApprove: true` (the default) selects native Never Ask mode (`auto`); `false` selects Kimi's interactive mode (`default`), including when restoring a previously automatic session. Unsupported, rejected, or unconfirmed mode setup fails before a task is sent. Adding a root `--auto` flag to `kimi acp` alone does not apply this policy.
- Native Never Ask disables Kimi's question tool and exits plan mode, but does not guarantee question-free assistant text. Recognized ACP ask-user choices that still arrive use the interactive fallback rather than automatic answers.
- Image inputs, slash commands, tool events, permission requests, ask-user choices, and cancellation use ACP.

Architecture:

```
packages/cli/src/executor/
  KimiExecutor.ts           # Kimi-specific ACP configuration
  AcpExecutor.ts            # Shared persistent executor implementation
  acp/AcpClient.ts          # ACP process and JSON-RPC transport
```

## ZCode Support

The official ZCode backend uses `zcode app-server --stdio`, including the bundled `zcode.cjs` entry point when discovered. It does not use an ACP bridge. `ZCodeExecutor` reuses `AcpExecutor` through the `zcode/ZCodeClient.ts` transport adapter, with launch discovery in `zcode/ZCodeCommand.ts`.

Session pointers live under `~/.remote-cli/zcode-sessions/`. Model and effort controls, compaction, cancellation, images, permission prompts, and model questions use the ZCode transport. `/skills` maps to ZCode's native `/skill`. See [Using ZCode](README.md#using-zcode) for installation and authentication constraints.

## Pi Agent Support

The CLI supports Pi (`@earendil-works/pi-coding-agent`, binary `pi`) through its persistent `--mode rpc` JSONL transport.

- Pi currently requires Node.js 22.19.0 or newer. Install with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` and authenticate with interactive `pi`.
- Session pointers are stored per thread under `~/.remote-cli/pi-sessions/`; RPC session files live in `~/.remote-cli/pi-sessions/store/` so Feishu threads do not reuse interactive `~/.pi` sessions.
- `/model` uses RPC `get_available_models` / `set_model` (`provider/id`). `/effort` maps to Pi thinking levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`); `auto` clears the override.
- `/compact` uses RPC `compact`, `/abort` sends `abort`, and image inputs use Pi image content blocks.
- `/skills` lists Pi skills via `get_commands`. Extension commands, prompt templates, and `/skill:name` skills advertised by that RPC call are sent as RPC prompts; TUI-only built-ins are rejected.
- `executor.pi.autoApprove` controls Pi's official project trust flags: true passes `--approve`, while false passes `--no-approve`. Extension UI dialogs are always relayed through the mobile input flow because their meaning is extension-defined.
- Changing the working directory starts a fresh Pi session because the session header owns its original working directory.

Architecture:

```
packages/cli/src/executor/
  PiExecutor.ts             # IExecutor implementation and session persistence
  pi/PiClient.ts            # pi --mode rpc JSONL transport
  pi/PiTypes.ts             # RPC helpers and launch args
```

## Backend Switching and Session Persistence

Each backend keeps its own per-thread session pointer (claude session file, `~/.remote-cli/agy-sessions/<threadId>.json`, `~/.remote-cli/codex-sessions/<threadId>.json`, `~/.remote-cli/opencode-sessions/<threadId>.json`, `~/.remote-cli/kimi-sessions/<threadId>.json`, `~/.remote-cli/zcode-sessions/<threadId>.json`, `~/.remote-cli/pi-sessions/<threadId>.json`). `ThreadExecutorPool.destroyThread(threadId, { deleteData })` controls whether that pointer is wiped:

- `/thread delete` → `deleteData: true` (default) — session data deleted.
- `/backend` switch (`switchBackend` → `destroyAll({ deleteData: false })`) — executor processes are torn down but session files are PRESERVED, so switching back to a backend resumes each thread's previous conversation on it, provided the working directory has not changed and the backend permits resume. AGY saved main selections remain refused; use explicit guarded `/clear`.
- `/cd` to a different normalized directory goes through `ThreadExecutorPool.setWorkingDirectory`: validate the destination, remove all seven backend pointers for the thread, reset the active executor's context, and persist the new directory. Returning to an earlier directory does not restore its previous conversation. The same directory is a no-op. Thread preferences and native transcript files are preserved.

AGY never replaces a missing or refused saved selection with an implicit new conversation. Legacy main selections require explicit `/clear`; worker selections use their card Clear action after ownership and artifact checks. Codex retains its native missing-rollout refusal.

---

## Cross-Backend Delegation

From CLI 1.6.121, delegation defaults to on for new and existing threads without
a saved preference (`/delegation on|off|reset [backend]`). Resolve this with
`isDelegationEnabled()`; never migrate historical thread metadata to implement
the default. Explicit `delegation: false` opts out and survives upgrades,
context resets, backend switches, and restarts. Missing threads stay disabled.
Default-on exposes tools but does not automatically start workers.
The selected backend remains the coordinator and owns the user-facing answer.
Claude Code, Codex, Pi, AGY, OpenCode, Kimi, ZCode, and DSH can use registered local
tools to start independent worker sessions on any eligible installed backend.
From CLI 1.6.142, this includes the coordinator backend, without ever reusing the
coordinator conversation. Prefer a different backend for independent cross-review;
native backend task/subagent tools remain unchanged. Workers cannot recursively
use managed delegation, inherit the coordinator transcript, or become user-facing
threads.

`DelegatedWorkerSessionStore` owns durable isolated worker lanes keyed by
`(parent thread ID, target backend, workspace generation)`. Each lane receives
a synthetic `delegate-lane-<uuid>` executor ID, so it cannot read, overwrite,
or delete the parent backend's direct conversation pointer. A lane retains only
its own earlier delegated context and its worker process is destroyed after each
task. It becomes reusable only after process exit is confirmed. From 1.6.177,
`/clear` and `/new` reset all direct backend bindings and all managed worker
continuations for the current thread while preserving files, artifacts, archived
transcripts, and settings. Persist reset intent before changing any pointer;
failed/interrupted resets must block old context reuse across CLI restarts and
remain retryable. Backend switches and `/delegation off/on` preserve context
unless cleared; `/cd` increments the workspace generation and invalidates old lanes.
`/delegation reset [backend]` removes idle lane state without starting a backend;
`/thread delete` removes all lane state. Never migrate or adopt an old direct
session pointer into a worker lane.

From 1.6.137, Worker card context clearing is an additive `workerContextReset`
capability. Router sends `worker_context_reset` with `messageId`, `threadId`,
`laneId`, and `generation`; CLI replies `worker_context_reset_result` with the
same message ID and an explicit success/error. Validate exact lane ownership and
generation under the lane-store write queue, persist reset intent before unlinking,
and remove native continuation pointers only. Never reuse full lane cleanup:
workspaces, artifacts, archived native transcripts, login, and settings must survive.
Increment the context epoch on both lane reuse and successful clearing; reject
active or uncertain lanes and stale cards. Router controls are owner/device/card
bound and ephemeral; decorate actual cached chunks under the streaming root lock,
including finalization and thread-footer updates, and never claim success before
CLI acknowledgement. Clearing context does not run a task or replay prior input.
Persist each acquired lane's pooling mode. A successful reset must not revive a
superseded shared-directory lane; retain its metadata and archived data without
queuing full cleanup. Treat unknown legacy mode conservatively. Ambiguous shared
ready duplicates are preserved, not implicitly authorized for native deletion.

`MessageHandler` creates a `DelegationScope` for an enabled coordinator turn and
activates its `DelegationBridge`. The bridge accepts only authenticated loopback
calls while that scope is active. Backend adapters register the five tools via
MCP or the Pi extension without modifying global backend configuration.
`BackendRegistry` discovers configured executables; `DelegationManager` owns
task IDs, limits, workspace reservations, child executors, results, cancellation,
and cleanup. `WorkerPolicy` resolves the coordinator's effective sandbox against
the real parent thread before creating a synthetic worker identity. Unrestricted
coordinators launch unrestricted workers without loading the target's separate
sandbox settings. Sandboxed coordinators have no eligible workers, including on
the same backend, until scope-aware worker sandbox preservation is supported;
`read_only` remains a recognized
but unavailable compatibility value. Discovery and launch use the same policy.
`DelegationStore`
keeps bounded diagnostic task records and marks queued/running work interrupted
after restart without replaying it. From CLI 1.6.130, one request may accept
multiple independent tasks. Git-backed tasks run in reusable per-lane worktrees
with up to 20 occupied execution slots per CLI from 1.6.260 (up to 12 per request).
From CLI 1.6.347, consecutive non-Git tasks explicitly declared as
`parallelReview: true` can run together for independent, non-writing analysis.
This declaration leaves inherited permissions unchanged. Each review receives
the no-write instruction and uses a separate pool of worker conversations.
All other non-Git tasks remain exclusive FIFO barriers. The manager keeps the source lease
until the queue drains and confirms exit before releasing slots. Queued tasks have no execution
timestamp or progress card and can be cancelled without constructing an executor.
Their status is local tool JSON and existing notice text, never a new Router phase.
The cumulative 12 accepted-task limit spans coordinator continuations; failures
and cancellations do not refund it. Queue waits expire one hour after admission.
Other roots with conflicting workspaces or no initial global execution slot are
rejected, not queued. Never enable shared-checkout parallelism or peer tools implicitly.
Sibling results are not explicitly forwarded; native lane reuse still retains
that lane's own earlier task context. Uncertain native setup/exit retains its occupied global slot and quarantines the
overlapping workspace until exit is confirmed; from CLI 1.6.308, executors exposing
`waitForManagedProcessGroupExit` undergo bounded unref'd same-handle exit re-probing
(plus on-demand `/abort` and `assertExecutionSafe` triggers, never signaling raw stored
PIDs), resuming the shared post-exit finalization once and releasing the global slot,
workspace lease, detached scope/thread maps, and `liveTaskIds` exactly once before
pumping waiting tasks. Backends without process-group confirmation and unconfirmable
OS hangs remain quarantined without falsely promising automatic recovery.
From 1.6.140, await Git lane acquisition, baseline capture, checkout preparation,
and repository-lock waits outside the native startup deadline. Cancellation must
wait for owned mutations to settle and recheck startability before construction.
After confirmed exit, await artifact collection and lane finalization without
racing their writes against the native-stop deadline. A failed Git finalization
preserves the affected lane for recovery but releases unrelated global capacity.
Do not weaken native exit confirmation or change non-Git deadline behavior.
Bound accepted Git launch/cancel response waits to the remaining 20-second
tool-call budget, below the adapter timeout. Return the existing task ID with a
pending status detail instead of timing out or claiming dispatch/cleanup is done.
Polling and scope close still observe the same task; close/drain await full
settlement. A bounded tool response never releases ownership or cancels Git work.

`GitCheckpoint` captures working input using a temporary index, including
staged/unstaged/nonignored untracked changes without modifying the user's index.
Repository size and file count do not limit capture, artifact collection, or
checkout verification. Git command deadlines and buffered-output limits still apply.
Reject assume-unchanged and skip-worktree entries in the copied checkpoint index:
Git add can silently omit their edits. Never clear the source index flags or infer
deletions from absent sparse files. This applies to input, output, and integration
checkpoints; unresolved worker files remain available for manual recovery.
From 1.6.141, initialized local submodules and embedded repositories contribute
working files to private flattened trees through their own temporary indexes.
Preserve source HEADs, indexes, gitlinks, and hidden-index rejection. Stream local
objects without remote fetching; do not copy nested Git metadata or history into
worker checkouts. Include nested state and identity in delivery revisions.
Uninitialized gitlinks stay empty. Worker-created Git metadata or changes to
opaque paths require manual recovery and explicit retention, even when file
content is unchanged. Never replace a live nested repository boundary on apply.
Reject ancestor worktrees and gitfiles outside trusted ancestor module stores.
Reject nested-local filter commands and partial-clone hydration; existing global
Git configuration remains trusted, not sandboxed. Preserve copied index stat data
and its original timestamp for racy-clean detection. Cache only completed object
transfers within one stable capture. Receive packs in a per-transfer quarantine,
publish complete packs with indexes last, and clean that quarantine only after
both children exit. Inventory changes exposed by removed gitlinks require another
discovery pass. Trust a linked root's own module store as well as its common
repository's module store, without permitting nested worktrees of that repository.
`DelegatedWorkspaceManager` owns stable worktree paths, fresh detached task
checkouts, private `refs/remote-cli/*`, and durable artifact metadata independent
of diagnostic pruning. Use an executor-only DirectoryGuard grant for the exact
owned cwd; do not mutate global allowed directories. Worktrees are not sandboxes.
Never publish private checkpoint refs, initialize non-Git projects implicitly,
overwrite unknown dirty/ignored files, or reuse a lane with pending artifacts.
Every worker prompt identifies its new baseline and warns that previous context
does not establish the current file state. Ignored dependencies are not copied.

The coordinator owns semantic integration. `remote_cli_integrate` inspects an
artifact and delivery revision, then applies or explicitly retains it after all
workers finish. Conflicts are preflighted in a separate recovery worktree. Apply
must revalidate scope, ownership, lifecycle, and revision; it never stages,
commits, or pushes. Worker success is not artifact integration. Preserve artifacts
and unknown files on reset, deletion, or failure for manual recovery.
Successful pending output also counts as historically delivered when its recorded
artifact snapshot commit is an ancestor of delivery HEAD, including equality.
Later reverts do not reopen delivery. Reconcile only exited ready lanes matching
the current thread/cwd/generation at admission or idle closure, plus guarded
inspection. Admission is metadata-only; deletion still requires independent
reclamation checks. Persist observed HEAD before clearing the pending marker,
repair interrupted marker clears idempotently, disable replacement objects, and
fail soft on unknown ancestry. Never substitute the input baseline, native worker
HEAD, copied files, or tree equality. A non-idle/conflicting close defers its pass.
File application is not an atomic transaction: preserve before/target recovery
refs and a durable pending receipt before applying. Failed or interrupted apply
requires manual comparison, not an assumed rollback or automatic retry. Validate
captured tree entries after clean filters and both endpoints of renames at scope checks.
Native executor behavior and Router protocol version 1 remain unchanged. Multiple
waiting workers must not receive an ambiguously addressed plain-text reply.

Legacy checkouts without `disposalPolicy: 1` retain the conservative reclamation
policy introduced in CLI 1.6.135: reclaim only successful no-change output or a
durably applied successful artifact, with verified lane/task identity, refs,
detached HEAD, and checkout bytes. Audit ignored files, extra directories,
symlinks, file modes, and Git index flags; Git status and non-forced worktree
removal alone do not protect ignored files. Never force automatic legacy removal.

From CLI 1.6.191 on Linux, newly created checkouts may carry `disposalPolicy: 1`.
Only this policy permits guarded `git worktree remove --force` to remove the
entire disposable checkout, including ignored dependencies and temporary extras.
Require confirmed native managed-process-group exit, matching durable closeout
and applied/retained artifact receipts, recoverable captured output and declared
exports, canonical ownership/path and mount-boundary checks, verified refs,
detached HEAD, tracked bytes, and Git index flags. Failed captured changes become
retained immutable artifacts for recovery without automatic merging; their checkout
may then be reclaimed under the same checks. Pending successful changes wait for
apply or explicit retention. Unconfirmed exit, uncaptured edits, incomplete
exports, unsafe boundaries, or unresolved parent-application recovery hold cleanup.
macOS and Windows retain the conservative policy; existing legacy checkouts never
implicitly adopt disposal policy 1.

For both policies, keep native context pointers, lane IDs, artifacts, and private
history refs. Never prune registrations automatically. Persist
present/reclaiming/reclaimed state and an exact output receipt before/after removal.
Recreate only an absent, unregistered owned path with a valid receipt; legacy
missing paths and partial state fail closed.
Serialize lane lifecycle operations and repository worktree metadata operations
in process. Do not mark a lane ready until awaited best-effort reclamation settles;
never race removal against the worker-stop deadline or change task success when
optional reclamation fails. This is not protection against external writers.
Full byte audits and interrupted-intent validation hold only the lane guard;
the shared repository guard covers worktree metadata mutations and their final
registration/intent checks, not hashing. If preparation of an existing Git lane
fails, block it and retain native context rather than running new-lane cleanup.
Before preparation starts, a confirmed setup failure may return the untouched
reused lane to ready. Once preparation starts, retain uncertain state and report
checkout failures separately from executor setup failures.
Valid ready reclaiming receipts are lazily resolved; do not blanket-exclude them
and abandon an otherwise resumable context after a benign removal refusal.

Worker completion and terminal-result delivery are separate states. While results
are missing from the active execution, `MessageHandler` suppresses coordinator prose/plans/images while
keeping program-owned progress and genuine input prompts visible. A successful
early return drains pending launches and results, then resumes the same session
without replaying the original request or attachments. The parent stays busy
until summarization finishes. Results staged through a continuation or result
tool are acknowledged only when that coordinator execution succeeds. Recovery
uses a per-execution launch revision: completed historical workers do not disable
model recovery or compaction, but an execution that accepts a new launch is not
replayed. The bridge is inactive between executions and during compaction. A
terminal failure displays bounded retained results without replaying workers;
abort and shutdown suppress this fallback and further continuation. There is no
automatic cross-request result recovery.

From CLI 1.6.136, final success also requires artifact closeout for started Git
workers in the current request. Wait for accepted tool calls, task collection,
and confirmed cleanup; validate durable owned receipts under their lane guards
without requiring an idle source checkout. Only unresolved outcomes require
history reconciliation with the source lease and a second validation pass.
Never substitute cached result dispositions. No-change/applied
or explicitly retained outcomes settle the check. Missing/corrupt receipts,
failed collection, pending changes, and unretained recovery remain unresolved.
Combine unread results with actionable closeout issues in the same coordinator
session. Recheck unresolved artifacts with capped backoff. A missing receipt for
a checkout explicitly held for non-retryable manual recovery stays unresolved.
When only those holds remain, report their task IDs and end the request through
the ordinary failure path. Preserve the checkout and its recovery evidence.
A delivery workspace quarantined by unconfirmed worker cleanup is a terminal
closeout blocker for the current request, including mixed pending artifacts.
Report failure once without more model turns; retain workspace guards, files,
and unresolved obligations while supported backends recheck exit confirmation
automatically or on `/abort`. Historical pre-collect missing-artifact lanes from
prior CLI lifetimes (strict `ENOENT` with an existing canonical `artifacts/`
directory, dirty lane state, no holds or live/active/detached ownership) are
silently retired via a durable metadata-only sidecar under
`delegation-workspaces/retired-obligations/` (created lazily only during
retirement, not during global workspace initialization) bound to `(laneId, taskId)` under
`ensureOwnership()` + `withLane()`, without Git operations, worktree removal,
or relaxing the fixed two-round closeout limit for real pending or recovery artifacts.
Coordinator failure/abort/shutdown never triggers more model turns. A
failed or cancelled worker's edits still require disposition unless the whole
request is cancelled. Explicit retention preserves artifacts, including recovery
refs, without claiming delivery. Do not use this gate to force file deletion,
automatically replay old requests, or certify the semantic correctness of edits.

The Router receives existing task, tool, approval, and response events; the
wire protocol remains version 1. Explicitly disabled threads bypass delegation
setup and admission checks, apart from clearing tools on backends recorded as
owned. An implicit default does not prove that a native session registered
tools; preserve the legacy explicit-on cleanup fallback without treating all
unset preferences as previously owned. Managed worker cleanup must be confirmed
before releasing its workspace reservation. See `DELEGATION_PLAN.md` for the product contract,
limits, and validation matrix.

## Full Scheduled-Task Lookup

From CLI 1.6.310, `remote_cli_schedule_get({scheduleId})` and `/schedule show <id>`
read the exact stored prompt, up to 16 KiB UTF-8, plus its byte count and public
schedule metadata. Lists and result cards remain previews. Creation trims outer
whitespace; lookup preserves the stored string, including CRLF and internal spaces.
This is not conversation history or composed runtime context. Lookup is scoped like
catalog list, includes all states and backends, and never invokes native tools,
creates receipts or cards, or changes execution admission. Check context freshness
before and after reads. AGY terminal/context history recognizes exact lookup receipts
and bounded errors, including errors rejecting invalid arguments. Updated CLI tools
are required; a Router-only upgrade cannot add the lookup to an old CLI. There is
no protocol version bump or change to the 1.6.309 scheduled-result card renderer.

## Common Pitfalls

1. **Forgetting to reload ConfigManager**: Always call `initialize()` again after commands that modify config
2. **Not mocking os.homedir()**: Tests will fail on macOS without the homedir mock
3. **Path handling**: Always use DirectoryGuard for path validation - never trust user input directly
4. **WebSocketClient state**: The client maintains connection state - always check `isConnected` before sending

## Protocol Versioning

The CLI and Router communicate over WebSocket using a versioned protocol. Breaking changes to the wire format MUST be managed carefully because users run the CLI locally and may not upgrade immediately.

### Key constants

| Constant | Location | Purpose |
|---|---|---|
| `PROTOCOL_VERSION` | `packages/cli/src/types/index.ts` | Version this CLI speaks |
| `PROTOCOL_VERSION` | `packages/router/src/types/index.ts` | Current router version |
| `MIN_SUPPORTED_CLI_VERSION` | `packages/router/src/types/index.ts` | Oldest CLI version the router accepts |

### What requires a version bump

**Do NOT bump — these are safe (additive) changes:**
- Adding a new optional field to any message
- Adding a new message type that the other side can safely ignore
- Relaxing a field constraint (required → optional)

**MUST bump `PROTOCOL_VERSION` in both packages AND bump `MIN_SUPPORTED_CLI_VERSION` in router:**
- Removing or renaming any field
- Changing a field's type or semantics
- Removing a message type
- Changing the handshake sequence

### How to bump

1. Increment `PROTOCOL_VERSION` in `packages/cli/src/types/index.ts`
2. Increment `PROTOCOL_VERSION` in `packages/router/src/types/index.ts`
3. Set `MIN_SUPPORTED_CLI_VERSION` in `packages/router/src/types/index.ts` to the new version
4. Update the snapshot tests in `packages/*/tests/compatibility/protocol-compat.test.ts`
5. Announce to users: they must upgrade before the new router is deployed

### Change detector tests

`packages/router/tests/compatibility/protocol-compat.test.ts` and
`packages/cli/tests/compatibility/protocol-compat.test.ts` are **wire format snapshot tests**.
If changes to the code cause these tests to fail, stop and ask:
> "Is this a breaking wire format change? Do I need to bump the protocol version?"

## References

- See [PLAN.md](PLAN.md) for complete implementation plan with architecture diagrams, security design, and deployment strategies
- Claude Agent SDK: `@anthropic-ai/claude-agent-sdk` version ^0.2.0
- Testing requirements: Minimum 80% coverage (unit + integration + E2E)
