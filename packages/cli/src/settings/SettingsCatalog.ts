import { randomUUID } from 'crypto';
import { createExecutor } from '../executor';
import type { IExecutor } from '../executor/IExecutor';
import { CodexSandbox } from '../executor/CodexSandbox';
import { ClaudeSandbox } from '../executor/claude/ClaudeSandbox';
import type { DirectoryGuard } from '../security/DirectoryGuard';
import type { Thread } from '../thread/types';
import { resolveThreadModel } from '../thread/ThreadExecutorPool';
import type { ExecutorConfig } from '../types/config';
import type { SettingsBackend } from '../types/Settings';
import type { SettingsCatalog } from './SettingsService';

type Factory = typeof createExecutor;

/** Resolve policy under the real identity before using any synthetic preview ID. */
export function metadataConfiguration(config: ExecutorConfig, guard: DirectoryGuard, threadId: string,
  coordinator: SettingsBackend, target: SettingsBackend): ExecutorConfig {
  const read = (backend: SettingsBackend) => backend === 'codex'
    ? new CodexSandbox(guard, config.codex?.sandbox, threadId).getConfig()
    : backend === 'claude' ? new ClaudeSandbox(guard, config.claude?.sandbox, threadId).getConfig() : undefined;
  const parentPolicy = read(coordinator);
  if ((parentPolicy?.mode === 'workspace-write' || parentPolicy?.mode === 'read-only') && coordinator !== target) {
    throw new Error('Catalog queries for a different backend are unavailable while the coordinator sandbox is enabled.');
  }
  const result: ExecutorConfig = { ...config, type: target === 'claude' ? 'claude-persistent' : target };
  if (target === 'codex') result.codex = { ...config.codex, sandbox: read(target) };
  if (target === 'claude') result.claude = { ...config.claude, sandbox: read(target) };
  return result;
}

export function configuredBackendModel(config: ExecutorConfig, backend: SettingsBackend): string | undefined {
  return (config[backend] as { model?: string } | undefined)?.model;
}

/** Catalog previews never share direct/Worker pointers and never enter ThreadExecutorPool. */
export class SettingsCatalogReader {
  constructor(private readonly guard: DirectoryGuard, private readonly factory: Factory = createExecutor,
    private readonly timeoutMs = 10_000, private readonly cleanupTimeoutMs = 10_000) {}

  async withExecutor<T>(config: ExecutorConfig, thread: Thread, coordinator: SettingsBackend,
    target: SettingsBackend, body: (executor: IExecutor) => Promise<T>, withoutModelOverride = false, controlBootstrap: 'inherit' | 'native-default' = 'native-default'): Promise<T> {
    const resolved = metadataConfiguration(config, this.guard, thread.id, coordinator, target);
    const id = `settings-meta-${randomUUID()}`;
    const model = withoutModelOverride ? configuredBackendModel(resolved, target) : resolveThreadModel(thread, resolved);
    const executor = this.factory(this.guard, resolved, thread.workingDirectory, id, model,
      thread.efforts?.[target], { lifecycleHooks: false, delegationWorker: true, controlBootstrap,
        ...(thread.speeds?.[target] !== undefined ? { speed: thread.speeds[target] } : {}) });
    let removeMetadata: (() => Promise<void>) | undefined;
    try { removeMetadata = executor.prepareMetadataCleanup?.(id); }
    catch { /* Missing creation authority retains resources, never skips shutdown. */ }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const operation = Promise.resolve().then(() => body(executor));
    // A late observer cannot persist preferences or restore admission.
    void operation.then(() => { settled = true; }, () => { settled = true; });
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('The backend settings query timed out.')), this.timeoutMs);
    });
    try { return await Promise.race([operation, expired]); }
    finally {
      if (timer) clearTimeout(timer);
      // Attempt retirement before returning. An uncertain stop retains preview
      // data and never authorizes parent cleanup.
      let cleanupTimer: NodeJS.Timeout | undefined;
      // Exact native preview release is best effort; it never suppresses shutdown.
      let exited = false;
      const cleanup = Promise.resolve().then(async () => {
        if (settled && removeMetadata) {
          let releaseTimer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([Promise.resolve().then(() => executor.releaseMetadataSession?.()),
              new Promise<never>((_, reject) => { releaseTimer = setTimeout(() => reject(new Error('Metadata release timed out.')), Math.min(2_000, this.cleanupTimeoutMs / 2)); })]);
          } catch { /* Unsupported native release retains native history, then stops the process. */ }
          finally { if (releaseTimer) clearTimeout(releaseTimer); }
        }
        await executor.destroy();
        if (executor.waitForExit) await executor.waitForExit();
        else if (executor.isProcessRunning?.() !== false) throw new Error('Metadata process exit could not be confirmed. Preview data was retained.');
        exited = true;
      });
      let removal: Promise<void> | undefined;
      const remove = () => settled && exited && removeMetadata
        ? (removal ??= removeMetadata().catch(() => undefined)) : Promise.resolve();
      void Promise.all([operation.catch(() => undefined), cleanup]).then(remove).catch(() => undefined);
      try {
        await Promise.race([
          cleanup.then(remove),
          new Promise<never>((_, reject) => { cleanupTimer = setTimeout(() => reject(new Error(exited
            ? 'Metadata cleanup did not finish within its deadline. Some preview data may remain.'
            : 'Metadata process exit could not be confirmed. Preview data was retained.')), this.cleanupTimeoutMs); }),
        ]);
      } finally {
        if (cleanupTimer) clearTimeout(cleanupTimer);
      }
    }
  }

  async read(config: ExecutorConfig, thread: Thread, coordinator: SettingsBackend,
    target: SettingsBackend, kind: 'model' | 'effort', includeSpeed = false): Promise<SettingsCatalog> {
    return this.withExecutor(config, thread, coordinator, target, async executor => {
      if (kind === 'model') {
        if (!executor.listModels) throw new Error('This backend does not expose a structured model catalog.');
        const models = target === 'agy' && target === coordinator
          ? await executor.listModels({ threadId: thread.id }) : await executor.listModels();
        const speed = includeSpeed && executor.listSpeeds && executor.setSpeed ? await executor.listSpeeds(models) : undefined;
        const configured = resolveThreadModel(thread, { ...config, type: target === 'claude' ? 'claude-persistent' : target })
          ?? configuredBackendModel(config, target);
        return {
          choices: models.map(model => ({ value: model.id, label: model.displayName, description: model.description })),
          effectiveValue: configured,
          effectiveSource: configured ? 'configured' : 'unknown',
          defaultValue: models.find(model => model.isDefault)?.id,
          supportsReset: Boolean(executor.clearModel || (configuredBackendModel(config, target) && executor.setModel)),
          ...(speed ? { speed: { choices: speed.choices.map(choice => ({ value: choice.value, label: choice.displayName, description: choice.description })),
            configuredValue: thread.speeds?.[target] ?? undefined, defaultValue: speed.default } } : {}),
        };
      }
      const configured = resolveThreadModel(thread, { ...config, type: target === 'claude' ? 'claude-persistent' : target })
        ?? configuredBackendModel(config, target);
      if (target !== 'codex' && configured && executor.setModel) {
        const selected = await executor.setModel(configured);
        if (!selected?.success) throw new Error('The saved model could not provide an effort catalog.');
      }
      if (!executor.listEfforts) throw new Error('This backend does not expose model-specific effort choices.');
      const efforts = await executor.listEfforts();
      return {
        choices: efforts.choices.map(choice => ({ value: choice.value, label: choice.displayName, description: choice.description })),
        effectiveValue: thread.efforts?.[target], defaultValue: efforts.default,
        effectiveSource: thread.efforts?.[target] ? 'configured' : 'unknown',
        supportsReset: efforts.supportsReset && typeof executor.setEffort === 'function',
        unavailableReason: efforts.unavailableReason,
      };
    });
  }
}
