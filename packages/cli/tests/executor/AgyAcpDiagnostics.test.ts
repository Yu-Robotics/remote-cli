import { agyNativeSettingsError, AgySessionSettingsError } from '../../src/executor/agy/AgySessionSettings';
import { AgyHookOwnershipError } from '../../src/scheduling/agy/AgyHookOwnership';
import { describe, expect, it } from 'vitest';
import { AgyAcpStartupError, describeAgyAcpFailure } from '../../src/executor/agy/AgyAcpDiagnostics';

describe('AGY ACP startup diagnostics', () => {
  it('distinguishes a worker creation timeout from loading a saved conversation', () => {
    const failure = new AgyAcpStartupError('session-create', new Error('ACP session/new timed out after 60000ms'));
    const wrapped = new AgyAcpStartupError('startup', failure);
    expect(wrapped.message).toBe(failure.message);
    expect(wrapped.message).toContain('stage=session-create, reason=timeout');
    expect(wrapped.message).toContain('60 seconds for a new conversation');
    expect(wrapped.message).toContain('No prompt was sent');
    expect(wrapped.message).not.toContain('Verify AGY');
    const remote = new AgyAcpStartupError('session-create', new Error('Synthetic remote timeout'));
    expect(remote.message).toContain('Creating the conversation timed out');
    expect(remote.message).not.toContain('60 seconds');
    expect(remote.message).not.toContain('Synthetic');
  });

  it('gives safe same-thread retry guidance when a saved session load times out', () => {
    const failure = new AgyAcpStartupError('session-load', new Error('ACP session/load timed out after 60000ms'));
    const wrapped = new AgyAcpStartupError('startup', failure, new Error('Synthetic cleanup timeout'));
    expect(wrapped.message).toContain('stage=session-load, reason=timeout');
    expect(wrapped.message).toContain('same thread');
    expect(wrapped.message).toContain('60 seconds');
    const remote = new AgyAcpStartupError('session-load', new Error('Synthetic remote timeout'));
    expect(remote.message).toContain('same thread');
    expect(remote.message).not.toContain('60 seconds');
    expect(remote.message).not.toContain('Synthetic');
    expect(wrapped.message).toContain('stage=cleanup, reason=timeout');
    expect(wrapped.message).not.toContain('Verify AGY');
  });

  it.each(['active', 'unknown', 'changed'] as const)('gives precise %s overlay guidance without blaming native helpers', category => {
    const error = new AgyHookOwnershipError(category);
    const wrapped = new AgyAcpStartupError('hooks', error);
    expect(wrapped.message).toBe(error.message); expect(wrapped.message).not.toContain('Verify AGY');
  });
  it.each([
    ['ACP error -32000: Authentication required', 'authentication-required', 'rpc=-32000'],
    ['Error: flags provided but not defined: -model', 'unsupported-argument', undefined],
    ['ACP error -32602: Unknown model ID: synthetic', 'unsupported-setting', 'rpc=-32602'],
    ['AGY ACP model selection could not be confirmed. No prompt was sent.', 'unsupported-setting', undefined],
    ['ACP session/new timed out after 10000ms', 'timeout', undefined],
    ['AGY ACP transcript handle support is unavailable.', 'initialization-failed', undefined],
    ['Managed native cleanup support is unavailable for this platform or architecture', 'native-helper-unavailable', undefined],
    ['ACP process exited: code=1 signal=null', 'process-exited', undefined],
  ])('classifies %s without forwarding native text', (message, reason, code) => {
    const result = describeAgyAcpFailure(new Error(message), 'initialize');
    expect(result).toContain('stage=initialize');
    expect(result).toContain(`reason=${reason}`);
    if (code) expect(result).toContain(code);
  });

  it.each(['ENOENT', 'EACCES', 'EPERM', 'EADDRINUSE'])('retains only known system code %s', code => {
    expect(describeAgyAcpFailure(Object.assign(new Error('synthetic'), { code }))).toContain(`system=${code}`);
  });

  it('never includes arbitrary errors, paths, credentials, stderr or server data', () => {
    const secret = 'synthetic-private-value';
    const error = Object.assign(new Error(`ACP error -32602: Unknown model ID: ${secret}; https://example.com/${secret}`), { code: secret });
    const wrapped = new AgyAcpStartupError('session-settings', error);
    expect(wrapped.message).toContain('stage=session-settings, reason=unknown');
    expect(wrapped.message).toContain('reason=unknown');
    expect(wrapped.message).not.toContain('Verify AGY');
    expect(wrapped.cause).toBeUndefined();
    expect(JSON.stringify(wrapped)).not.toContain(secret);
    expect(describeAgyAcpFailure(wrapped)).toBe(wrapped.message);
    expect(describeAgyAcpFailure(secret)).not.toContain(secret);
    expect(describeAgyAcpFailure(Object.assign(new Error(secret), { code: secret }))).not.toContain(secret);
    const cleanup = new AgyAcpStartupError('startup', wrapped, new Error(secret));
    expect(cleanup.message).toContain('stage=session-settings');
    expect(cleanup.message).toContain('stage=cleanup');
    expect(cleanup.message).not.toContain(secret);
  });
});


it('retains safe structured settings evidence across nested startup wrapping and cleanup', () => {
  const native = Object.assign(new Error('PRIVATE'), { code: -32602, rpcMessage: 'Unknown model ID: PRIVATE', data: 'PRIVATE' });
  const failure = agyNativeSettingsError('model', native);
  const wrapped = new AgyAcpStartupError('session-settings', failure);
  expect(wrapped.message).toContain('model selection could not be confirmed');
  expect(wrapped.message).toContain('reason=unknown-model, rpc=-32602');
  expect(wrapped.message).toContain('stage=session-settings, reason=unknown-model');
  expect(wrapped.message).toContain('/model');
  expect(wrapped.message).not.toContain('Verify AGY');
  const nested = new AgyAcpStartupError('startup', wrapped, new Error('ACP initial session setup timed out.'));
  expect(nested.message).toContain(wrapped.message);
  expect(nested.message).toContain('stage=cleanup, reason=timeout');
  expect(nested.message).not.toContain('PRIVATE');
  expect(nested.cause).toBeUndefined();
  wrapped.message = 'PRIVATE';
  expect(describeAgyAcpFailure(wrapped)).not.toContain('PRIVATE');
});
it.each(['model', 'thought_level', 'mode'] as const)('keeps the failed %s control in startup guidance', setting => {
  const wrapped = new AgyAcpStartupError('session-settings', new AgySessionSettingsError(setting, 'missing-control'));
  expect(wrapped.message).toContain(`${setting} selection`);
  expect(wrapped.message).toContain('reason=missing-control');
  expect(wrapped.message).not.toContain('Verify AGY');
});
it('sanitizes malformed diagnostic stages and native property getters', () => {
  const error = Object.defineProperty({}, 'code', { get() { throw new Error('PRIVATE'); } });
  expect(describeAgyAcpFailure(error, 'PRIVATE' as never)).toBe('AGY ACP startup failed (stage=startup, reason=initialization-failed).');
  const forged = Object.create(AgyAcpStartupError.prototype);
  forged.message = 'PRIVATE';
  expect(describeAgyAcpFailure(forged)).not.toContain('PRIVATE');
  const hook = new AgyHookOwnershipError('active'); hook.message = 'PRIVATE';
  expect(new AgyAcpStartupError('hooks', hook).message).not.toContain('PRIVATE');
});
