import { DirectoryGuard } from '../security/DirectoryGuard';
import { ClaudePersistentExecutor } from './ClaudePersistentExecutor';
import { AgyExecutor, type AgyExecutorOptions } from './AgyExecutor';
import { CodexAppServerExecutor } from './CodexAppServerExecutor';
import { OpenCodeExecutor } from './OpenCodeExecutor';
import { KimiExecutor } from './KimiExecutor';
import { ZCodeExecutor } from './ZCodeExecutor';
import { PiExecutor } from './PiExecutor';
import { DshExecutor } from './DshExecutor';
import type { IExecutor } from './IExecutor';
import type { ExecutorConfig } from '../types/config';

export type { PersistentClaudeOptions, PersistentClaudeResult } from './ClaudePersistentExecutor';
export type {
  PersistentClaudeOptions as ClaudeExecuteOptions,
  PersistentClaudeResult as ClaudeExecuteResult,
} from './ClaudePersistentExecutor';
export { ClaudePersistentExecutor } from './ClaudePersistentExecutor';
export { AgyExecutor } from './AgyExecutor';
export { CodexAppServerExecutor } from './CodexAppServerExecutor';
export { OpenCodeExecutor } from './OpenCodeExecutor';
export { KimiExecutor } from './KimiExecutor';
export { ZCodeExecutor } from './ZCodeExecutor';
export { PiExecutor } from './PiExecutor';
export { DshExecutor } from './DshExecutor';
export type { ExecutorModelInfo, ExecutorEffortInfo, ExecutorSpeedInfo, IExecutor } from './IExecutor';
export {
  ActivityTracker,
  normalizeActivity,
  activityFromTool,
  extractTodoPlan,
  sanitizeActivityText,
} from './Activity';

/**
 * Executor type
 */
export type ExecutorType = 'persistent' | 'spawn' | 'auto';

/**
 * Create an appropriate Claude executor (legacy API — preserved for backward compatibility)
 *
 * @param directoryGuard Directory guard instance
 * @param type Executor type. The legacy 'spawn' value is mapped to persistent mode.
 * @param initialWorkingDirectory Optional initial working directory for persistent executor
 * @returns Executor instance
 */
export function createClaudeExecutor(
  directoryGuard: DirectoryGuard,
  type: ExecutorType = 'auto',
  initialWorkingDirectory?: string
): ClaudePersistentExecutor {
  if (type === 'spawn') {
    console.warn('[ExecutorFactory] Claude spawn mode was removed; using persistent mode.');
  }
  console.log('[ExecutorFactory] Using persistent Claude executor');
  return new ClaudePersistentExecutor(directoryGuard, initialWorkingDirectory);
}

/**
 * Create an executor based on the executor config.
 * Supports Claude (persistent), AGY (ACP), Codex (app-server),
 * OpenCode and Kimi Code (ACP), official ZCode (app-server), and Pi (RPC).
 *
 * @param directoryGuard Directory guard instance
 * @param executorConfig Executor config from remote-cli config (defaults to auto)
 * @param initialWorkingDirectory Optional initial working directory
 * @returns IExecutor instance
 */
export function createExecutor(
  directoryGuard: DirectoryGuard,
  executorConfig: ExecutorConfig = { type: 'auto' },
  initialWorkingDirectory?: string,
  threadId?: string,
  model?: string,
  effort?: string,
  runtime: { lifecycleHooks?: boolean; delegationWorker?: boolean; disposableWorkerCheckout?: string; agyAssignment?: AgyExecutorOptions['agyAssignment']; speed?: string | null; scheduleCatalog?: string; controlBootstrap?: 'inherit' | 'native-default' } = {},
): IExecutor {
  // Settings-only omission is explicit: undefined would reapply a global override.
  const nativeDefault = runtime.controlBootstrap === 'native-default';
  const executorType = executorConfig.type as string;
  switch (executorType) {
    case 'agy':
      console.log('[ExecutorFactory] Using AGY CLI executor (ACP-only; legacy selections require explicit clear)');
      return new AgyExecutor(directoryGuard, {
        // Per-thread model (set via /model, persisted on the thread) wins.
        model: nativeDefault ? undefined : model ?? executorConfig.agy?.model,
        effort: nativeDefault ? undefined : effort,
        autoApprove: executorConfig.agy?.autoApprove ?? true,
        forceFileTokenStorage: executorConfig.agy?.forceFileTokenStorage,
        initialWorkingDirectory,
        agyCommand: executorConfig.agy?.command,
        agyAssignment: runtime.agyAssignment,
        disposableWorkerCheckout: runtime.disposableWorkerCheckout,
        delegationWorker: runtime.delegationWorker,
        threadId,
      });

    case 'codex':
      if ((executorConfig.codex as Record<string, unknown> | undefined)?.transport === 'exec') {
        console.warn('[ExecutorFactory] Codex exec transport was removed; using app-server.');
      }
      console.log('[ExecutorFactory] Using Codex app-server executor');
      return new CodexAppServerExecutor(directoryGuard, {
        // Per-thread model (set via /model, persisted on the thread) wins
        model: model ?? executorConfig.codex?.model,
        effort,
        speed: runtime.speed,
        autoApprove: executorConfig.codex?.autoApprove ?? true,
        sandbox: executorConfig.codex?.sandbox,
        initialWorkingDirectory,
        codexCommand: executorConfig.codex?.command,
        delegationWorker: runtime.delegationWorker,
        threadId,
      });

    case 'opencode':
      console.log('[ExecutorFactory] Using OpenCode ACP executor');
      return new OpenCodeExecutor(directoryGuard, {
        model: nativeDefault ? undefined : model ?? executorConfig.opencode?.model,
        effort: nativeDefault ? undefined : effort,
        autoApprove: executorConfig.opencode?.autoApprove ?? true,
        initialWorkingDirectory,
        openCodeCommand: executorConfig.opencode?.command,
        delegationWorker: runtime.delegationWorker,
        threadId,
      });

    case 'kimi':
      console.log('[ExecutorFactory] Using Kimi Code ACP executor');
      return new KimiExecutor(directoryGuard, {
        model: nativeDefault ? undefined : model ?? executorConfig.kimi?.model,
        effort: nativeDefault ? undefined : effort,
        autoApprove: executorConfig.kimi?.autoApprove ?? true,
        initialWorkingDirectory,
        kimiCommand: executorConfig.kimi?.command,
        delegationWorker: runtime.delegationWorker,
        threadId,
      });

    case 'zcode':
      console.log('[ExecutorFactory] Using official ZCode app-server executor');
      return new ZCodeExecutor(directoryGuard, {
        model: nativeDefault ? undefined : model ?? executorConfig.zcode?.model,
        effort: nativeDefault ? undefined : effort,
        autoApprove: executorConfig.zcode?.autoApprove ?? true,
        initialWorkingDirectory,
        zcodeCommand: executorConfig.zcode?.command,
        delegationWorker: runtime.delegationWorker,
        threadId,
      });

    case 'pi':
      console.log('[ExecutorFactory] Using Pi RPC executor');
      return new PiExecutor(directoryGuard, {
        model: nativeDefault ? undefined : model ?? executorConfig.pi?.model,
        effort: nativeDefault ? undefined : effort,
        provider: nativeDefault ? undefined : executorConfig.pi?.provider,
        autoApprove: executorConfig.pi?.autoApprove ?? true,
        initialWorkingDirectory,
        piCommand: executorConfig.pi?.command,
        delegationWorker: runtime.delegationWorker,
        threadId,
      });

    case 'dsh':
      console.log('[ExecutorFactory] Using DeepSeek Harness ACP executor');
      return new DshExecutor(directoryGuard, {
        model: nativeDefault ? undefined : model ?? executorConfig.dsh?.model,
        effort: nativeDefault ? undefined : effort,
        autoApprove: executorConfig.dsh?.autoApprove ?? true,
        initialWorkingDirectory,
        dshCommand: executorConfig.dsh?.command,
        delegationWorker: runtime.delegationWorker,
        threadId,
        scheduleCatalog: runtime.scheduleCatalog,
      });

    case 'claude-persistent':
      console.log('[ExecutorFactory] Using Claude persistent executor');
      return new ClaudePersistentExecutor(directoryGuard, initialWorkingDirectory, threadId, nativeDefault ? undefined : model,
        executorConfig.claude?.sandbox, executorConfig.claude?.command, runtime.lifecycleHooks, runtime.delegationWorker, nativeDefault ? undefined : effort);

    case 'claude-spawn':
      console.warn('[ExecutorFactory] Claude spawn mode was removed; using persistent mode.');
      return new ClaudePersistentExecutor(directoryGuard, initialWorkingDirectory, threadId, nativeDefault ? undefined : model,
        executorConfig.claude?.sandbox, executorConfig.claude?.command, runtime.lifecycleHooks, runtime.delegationWorker, nativeDefault ? undefined : effort);

    case 'auto':
    default:
      console.log('[ExecutorFactory] Using Claude persistent executor (auto)');
      return new ClaudePersistentExecutor(directoryGuard, initialWorkingDirectory, threadId, nativeDefault ? undefined : model,
        executorConfig.claude?.sandbox, executorConfig.claude?.command, runtime.lifecycleHooks, runtime.delegationWorker, nativeDefault ? undefined : effort);
  }
}
