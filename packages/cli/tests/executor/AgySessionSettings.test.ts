import { describe, expect, it, vi } from 'vitest';
import { agyNativeSettingsError, agySettingsDiagnostic, AgySessionSettingsError, applyAgySessionSettings, rejectedAgyModelDiagnostic } from '../../src/executor/agy/AgySessionSettings';

const state = (model = 'synthetic-model', thought = 'low') => ({ configOptions: [
  { id: 'model', category: 'model', type: 'select', currentValue: model },
  { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: thought },
] });

describe('AGY initial session settings confirmation', () => {
  it('requires original AGY refusal metadata and never relays a mutated diagnostic', () => {
    const refusal = new AgySessionSettingsError('model', 'unknown-model', -32602);
    refusal.message = 'private';
    expect(rejectedAgyModelDiagnostic(refusal)).toContain('unknown-model');
    expect(rejectedAgyModelDiagnostic(refusal)).not.toContain('private');
    expect(rejectedAgyModelDiagnostic({ ...refusal })).toBeUndefined();
    expect(rejectedAgyModelDiagnostic(new AgySessionSettingsError('model', 'timeout', -32602))).toBeUndefined();
  });
  it('leaves unspecified native defaults untouched', async () => {
    const configure = vi.fn(); await applyAgySessionSettings({}, configure, {});
    expect(configure).not.toHaveBeenCalled();
  });
  it('confirms a model alias before applying an explicit thought-level override', async () => {
    const configure = vi.fn().mockResolvedValueOnce(state('synthetic-model', 'high')).mockResolvedValueOnce(state('synthetic-model', 'low'));
    await expect(applyAgySessionSettings(state(), configure, { model: 'synthetic-model-high', effort: 'low' }))
      .resolves.toBe('synthetic-model');
    expect(configure.mock.calls).toEqual([['model', 'synthetic-model-high'], ['thought_level', 'low']]);
  });
  it.each(['low', 'medium', 'high', 'xhigh'])('accepts exact canonical model/thought aliases for %s', async thought => {
    const configure = vi.fn().mockResolvedValue(state('synthetic-model', thought));
    await applyAgySessionSettings(state(), configure, { model: `synthetic-model-${thought}` });
    expect(configure).toHaveBeenCalledOnce();
  });
  it.each(['other-model-high', 'synthetic-model-auto', 'synthetic-model-high-extra'])('rejects noncorresponding aliases (%s)', async model => {
    await expect(applyAgySessionSettings(state(), vi.fn().mockResolvedValue(state('synthetic-model', 'high')), { model })).rejects.toThrow('model selection could not be confirmed');
  });
  it('does not invent an effort configuration ID', async () => {
    const configure = vi.fn();
    await expect(applyAgySessionSettings({ configOptions: state().configOptions.slice(0, 1) }, configure, { effort: 'high' })).rejects.toThrow('thought_level selection');
    expect(configure).not.toHaveBeenCalled();
  });
  it('changes only thought level when effort is the only explicit setting', async () => {
    const configure = vi.fn().mockResolvedValue(state('synthetic-default', 'high'));
    await applyAgySessionSettings(state('synthetic-default'), configure, { effort: 'high' });
    expect(configure.mock.calls).toEqual([['thought_level', 'high']]);
    await expect(applyAgySessionSettings(state('synthetic-default'),
      vi.fn().mockResolvedValue(state('unexpected-model', 'high')), { effort: 'high' })).rejects.toThrow('thought_level selection');
  });
  it('rejects ambiguous advertised options before any control is sent', async () => {
    const session = state(); session.configOptions.push({ ...session.configOptions[0], id: 'other-model' });
    const configure = vi.fn();
    await expect(applyAgySessionSettings(session, configure, { model: 'synthetic-model' })).rejects.toThrow('model selection');
    expect(configure).not.toHaveBeenCalled();
  });
  it.each([{}, { configOptions: [] }, state('different'), { configOptions: [{ id: 'model', type: 'select' }] }])('rejects missing or mismatched model confirmations', async reply => {
    await expect(applyAgySessionSettings(state(), vi.fn().mockResolvedValue(reply), { model: 'synthetic-model' })).rejects.toThrow('model selection');
  });
  it('rejects a thought-level response that changes the confirmed model', async () => {
    const configure = vi.fn().mockResolvedValueOnce(state()).mockResolvedValueOnce(state('other', 'high'));
    await expect(applyAgySessionSettings(state(), configure, { model: 'synthetic-model', effort: 'high' })).rejects.toThrow('thought_level selection');
  });
  it('rejects mismatched thought levels and hides raw native error material', async () => {
    await expect(applyAgySessionSettings(state(), vi.fn().mockResolvedValue(state()), { effort: 'high' })).rejects.toThrow('thought_level selection');
    const configure = vi.fn().mockRejectedValue(new Error('Synthetic private native material'));
    const error = await applyAgySessionSettings(state(), configure, { model: 'synthetic-model' }).catch(error => error);
    expect(error.message).not.toContain('private'); expect(error.cause).toBeUndefined();
  });
  it('confirms an advertised mode and rejects missing or mismatched acknowledgements', async () => {
    const mode = (value: string) => ({ configOptions: [...state().configOptions,
      { id: 'mode', category: 'mode', type: 'select', currentValue: value }] });
    const configure = vi.fn().mockResolvedValue(mode('plan'));
    await applyAgySessionSettings(mode('default'), configure, { mode: 'plan' });
    expect(configure).toHaveBeenCalledWith('mode', 'plan');
    await expect(applyAgySessionSettings(mode('default'), vi.fn().mockResolvedValue(mode('default')), { mode: 'plan' })).rejects.toThrow('mode selection');
    await expect(applyAgySessionSettings(state(), configure, { mode: 'plan' })).rejects.toThrow('mode selection');
  });

});


describe('structured AGY setting failures', () => {
  const rpc = (rpcMessage: string, code = -32602) => Object.assign(new Error('PRIVATE raw text'), {
    code, rpcMessage, data: { token: 'PRIVATE data' }, cause: new Error('PRIVATE cause'),
  });
  it.each([
    ['Unknown model ID: PRIVATE', 'unknown-model'],
    ['Model is unavailable: PRIVATE', 'unknown-model'],
    ['Authentication required', 'authentication-required'],
    ['Not logged in', 'authentication-required'],
    ['Request timed out', 'timeout'],
    ['Invalid params', 'native-rejection'],
    ['Provider failure; Unknown model ID: PRIVATE', 'native-rejection'],
  ])('preserves only the explicit native reason: %s', async (message, reason) => {
    const configure = vi.fn().mockRejectedValue(rpc(message));
    const error = await applyAgySessionSettings(state(), configure, { model: 'synthetic-model' }).catch(e => e);
    expect(error).toMatchObject({ stage: 'model', reason, rpcCode: -32602 });
    expect(error.message).toContain('rpc=-32602');
    expect(error.message).not.toContain('PRIVATE');
    expect(JSON.stringify(error)).not.toContain('PRIVATE');
    expect(error.cause).toBeUndefined(); expect(error.data).toBeUndefined();
    expect(configure).toHaveBeenCalledOnce();
  });
  it('separates local control validation from reply mismatch without claiming model removal', async () => {
    const configure = vi.fn().mockResolvedValue(state('different'));
    for (const session of [{}, { configOptions: [{ id: 'model', type: 'select' }] },
      { configOptions: [state().configOptions[0], state().configOptions[0]] }]) {
      const error = await applyAgySessionSettings(session, configure, { model: 'synthetic-model' }).catch(e => e);
      expect(error.reason).toBe('missing-control');
      expect(error.message).not.toContain('explicitly reported');
    }
    expect(configure).not.toHaveBeenCalled();
    const mismatch = await applyAgySessionSettings(state(), configure, { model: 'synthetic-model' }).catch(e => e);
    expect(mismatch.reason).toBe('confirmation-mismatch');
    expect(mismatch.rpcCode).toBeUndefined();
  });
  it.each(['missing-control', 'timeout', 'confirmation-mismatch', 'native-rejection', 'unknown'] as const)(
    'does not instruct users to replace their model for %s alone', reason => {
      const error = new AgySessionSettingsError('model', reason);
      expect(error.message).not.toContain('choose an available model');
      expect(agySettingsDiagnostic(error, true)).toContain(`stage=session-settings, reason=${reason}`);
    });
  it('distinguishes invalid local effort and mode rejection', async () => {
    const configure = vi.fn();
    const effort = await applyAgySessionSettings(state(), configure, { effort: 'invalid' }).catch(e => e);
    expect(effort).toMatchObject({ stage: 'thought_level', reason: 'invalid-effort' });
    expect(configure).not.toHaveBeenCalled();
    const modeState = { configOptions: [{ id: 'mode', type: 'select', currentValue: 'default' }] };
    configure.mockRejectedValue(rpc('Unknown config option: PRIVATE'));
    const mode = await applyAgySessionSettings(modeState, configure, { mode: 'plan' }).catch(e => e);
    expect(mode).toMatchObject({ stage: 'mode', reason: 'native-rejection', rpcCode: -32602 });
    configure.mockResolvedValue(modeState);
    expect(await applyAgySessionSettings(modeState, configure, { mode: 'plan' }).catch(e => e))
      .toMatchObject({ stage: 'mode', reason: 'confirmation-mismatch' });
  });
  it('uses transport timeout identity but never arbitrary raw error or data for model claims', () => {
    expect(agyNativeSettingsError('model', new Error('ACP session/set_config_option timed out after 30000ms')).reason).toBe('timeout');
    for (const error of [new Error('Unknown model ID: PRIVATE'), { code: -32602, data: 'Unknown model ID: PRIVATE' },
      { code: '-32602', rpcMessage: 'Unknown model ID: PRIVATE' }, rpc('Invalid params'), null]) {
      expect(agyNativeSettingsError('model', error).reason).not.toBe('unknown-model');
    }
    expect(agyNativeSettingsError('model', rpc('Invalid params', -99999)).rpcCode).toBeUndefined();
    expect(agyNativeSettingsError('model', { code: -32602, data: 'Unknown model ID: PRIVATE' }))
      .toMatchObject({ reason: 'unknown', rpcCode: -32602 });
  });
  it('handles malformed inputs and mutable errors without invoking getters or exporting text', () => {
    const getter = vi.fn(() => { throw new Error('PRIVATE'); });
    const hostile = Object.defineProperties({}, { code: { get: getter }, rpcMessage: { get: getter }, message: { get: getter } });
    const proxy = new Proxy({}, { getOwnPropertyDescriptor: getter, getPrototypeOf: getter });
    for (const value of [hostile, proxy, Symbol('PRIVATE'), { code: { toString: getter } }]) {
      expect(agyNativeSettingsError('model', value).reason).toBe('unknown');
    }
    expect(getter).toHaveBeenCalledTimes(3); // Only proxy descriptor traps, caught internally.
    const error = new AgySessionSettingsError('PRIVATE' as never, 'PRIVATE' as never, 'PRIVATE' as never);
    error.message = 'PRIVATE';
    expect(agySettingsDiagnostic(error)).not.toContain('PRIVATE');
    expect(agySettingsDiagnostic({ stage: 'model', reason: 'unknown-model', message: 'PRIVATE' })).toBeUndefined();
  });
});
