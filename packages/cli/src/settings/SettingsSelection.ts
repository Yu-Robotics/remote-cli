import type { ExecuteResult, IExecutor } from '../executor/IExecutor';
import { rejectedAgyModelDiagnostic } from '../executor/agy/AgySessionSettings';
import type { SettingsBackend } from '../types/Settings';

export interface SavedSettingsPreferences {
  readonly model?: string;
  readonly effort?: string;
  readonly speed?: string | null;
  readonly provider?: string;
}

/** Controls are sequential. A failed live combination is fenced, never called a rollback. */
export async function applySettingsSelection(executor: IExecutor, backend: SettingsBackend,
  kind: 'model' | 'effort' | 'speed', candidate: string | undefined,
  saved: Readonly<SavedSettingsPreferences>, preview: boolean, apply: () => Promise<ExecuteResult>,
  bootstrapSavedModel = preview): Promise<ExecuteResult> {
  if (backend === 'claude' || backend === 'codex' || kind === 'speed') return apply();
  const cached = executor.cachedSettingsModels?.();
  if (kind === 'model' && candidate && cached && !cached.some(entry => entry.id === candidate)) {
    return { success: false, error: 'The requested model is absent from the known catalog. Refresh settings.' };
  }
  let mutated = false;
  try {
    // Both previews and exact saved-session controls can start with native defaults.
    // Effort selection still belongs to the saved model, not that bootstrap default.
    if (bootstrapSavedModel && kind === 'effort' && saved.model) {
      mutated = true;
      const selected = await executor.setModel?.(saved.model);
      if (selected?.success === false && selected.settingsMutation === 'none') return selected;
      if (!selected?.success) throw new Error('Configured model confirmation failed.');
    }
    mutated = true;
    let result: ExecuteResult;
    try {
      result = await apply();
    } catch (error) {
      // Scope this exception to the single settled live control. Later effort
      // reconciliation, verification and persistence can still fail after mutation.
      if (backend === 'agy' && kind === 'model' && !preview && executor.isBusy?.() === false) {
        const diagnostic = rejectedAgyModelDiagnostic(error);
        if (diagnostic) return { success: false, settingsMutation: 'none', error: diagnostic };
      }
      throw error;
    }
    if (!result.success) {
      if (result.settingsMutation === 'none') return result;
      // A rejected RPC may follow native mutation; never infer atomic failure.
      if (!preview) executor.fenceSettings?.();
      return preview ? result : { success: false, error: 'Native settings may have partially changed. Execution is blocked; use explicit context recovery. No preference was saved.' };
    }
    if (kind === 'model' && saved.effort) {
      if (!executor.reconcileModelEffort) throw new Error('Native effort confirmation is unavailable.');
      const final = await executor.reconcileModelEffort(candidate, saved.effort);
      if (final.cleared) return { ...result, clearedEffort: true,
        output: `${result.output ?? 'Model confirmed.'} Native effort ${final.effort} selected; the previous effort override was removed.` };
    }
    if (!executor.verifySettingsSelection) throw new Error('Native selection confirmation is unavailable.');
    await executor.verifySettingsSelection(kind === 'model' ? candidate : saved.model,
      kind === 'model' ? saved.effort : candidate === 'auto' ? undefined : candidate, saved.provider, kind === 'effort' && (candidate === undefined || candidate === 'auto'));
    return result;
  } catch {
    if (mutated && !preview) executor.fenceSettings?.();
    return { success: false, error: mutated && !preview
      ? 'Native settings may have partially changed. Execution is blocked; use explicit context recovery. No preference was saved.'
      : 'The requested model and saved preferences could not be confirmed. No preference was saved.' };
  }
}
