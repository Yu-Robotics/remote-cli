import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ClaudePersistentExecutor } from '../../src/executor/ClaudePersistentExecutor';
import { DirectoryGuard } from '../../src/security/DirectoryGuard';

describe('ClaudePersistentExecutor approval channel', () => {
  let executor: ClaudePersistentExecutor;
  let socketPath: string;
  let home: string;

  async function requestApproval(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      let buffer = '';
      socket.on('connect', () => socket.write(JSON.stringify(payload) + '\n'));
      socket.on('data', (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        try {
          resolve(JSON.parse(buffer.slice(0, newline)));
        } catch (error) {
          reject(error);
        }
        socket.end();
      });
      socket.on('error', reject);
    });
  }

  beforeEach(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-approval-')));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    executor = new ClaudePersistentExecutor(
      new DirectoryGuard([home]),
      home,
      'approval-test',
      undefined,
      { mode: 'workspace-write' },
    );
    socketPath = await (executor as any).ensureApprovalServer();
    Object.assign(executor, { isProcessing: true, approvalTurnActive: true,
      currentCommandResolve: vi.fn(), currentCommandReject: vi.fn() });
  });

  afterEach(async () => {
    await executor?.destroy();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('owns and removes its IPC endpoint without removing unrelated files', async () => {
    const endpointDirectory = (executor as any).approvalSocketDirectory;
    const unrelated = path.join(home, 'keep.txt');
    fs.writeFileSync(unrelated, 'fixture');
    if (process.platform === 'win32') {
      expect(socketPath.startsWith('\\\\.\\pipe\\')).toBe(true);
      expect(endpointDirectory).toBeUndefined();
    } else {
      expect(fs.statSync(endpointDirectory).mode & 0o777).toBe(0o700);
      expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    }
    await executor.destroy();
    if (endpointDirectory) expect(fs.existsSync(endpointDirectory)).toBe(false);
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('fixture');
    await expect(requestApproval({})).rejects.toThrow();
  });

  it('cleans up a failed listener and can allocate a fresh endpoint on retry', async () => {
    await executor.destroy();
    executor = new ClaudePersistentExecutor(new DirectoryGuard([home]), home, 'retry-test');
    let failedEndpoint = '';
    vi.spyOn(net.Server.prototype, 'listen').mockImplementationOnce(function (this: net.Server, endpoint: any) {
      failedEndpoint = endpoint;
      queueMicrotask(() => this.emit('error', new Error('Synthetic listener failure')));
      return this;
    });
    await expect((executor as any).ensureApprovalServer()).rejects.toThrow('Synthetic listener failure');
    expect((executor as any).approvalServer).toBeNull();
    if (process.platform !== 'win32') expect(fs.existsSync(path.dirname(failedEndpoint))).toBe(false);
    socketPath = await (executor as any).ensureApprovalServer();
    expect(socketPath).not.toBe(failedEndpoint);
    expect((executor as any).approvalServer.listening).toBe(true);
  });

  it('waits for pending listener startup and removes its endpoint when destroyed', async () => {
    await executor.destroy();
    executor = new ClaudePersistentExecutor(new DirectoryGuard([home]), home, 'startup-destroy-test');
    const listen = net.Server.prototype.listen;
    let release!: () => void;
    const listening = new Promise<net.Server>(resolve => {
      vi.spyOn(net.Server.prototype, 'listen').mockImplementationOnce(function (this: net.Server, endpoint: any, callback: any) {
        return Reflect.apply(listen, this, [endpoint, () => { release = callback; resolve(this); }]);
      });
    });
    const startup = (executor as any).ensureApprovalServer();
    const rejected = expect(startup).rejects.toThrow('destroyed');
    const server = await listening;
    const endpoint = server.address() as string;
    let finished = false;
    const destruction = executor.destroy().then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    release();
    await Promise.all([rejected, destruction]);
    expect(server.listening).toBe(false);
    expect((executor as any).approvalServer).toBeNull();
    if (process.platform !== 'win32') expect(fs.existsSync(path.dirname(endpoint))).toBe(false);
    await expect((executor as any).ensureApprovalServer()).rejects.toThrow('destroyed');
  });

  it('shares a pending listener between simultaneous startup requests', async () => {
    await executor.destroy();
    executor = new ClaudePersistentExecutor(new DirectoryGuard([home]), home, 'shared-startup-test');
    const listen = vi.spyOn(net.Server.prototype, 'listen');
    const endpoints = await Promise.all([(executor as any).ensureApprovalServer(), (executor as any).ensureApprovalServer()]);
    expect(endpoints[0]).toBe(endpoints[1]);
    expect(listen).toHaveBeenCalledTimes(1);
    socketPath = endpoints[0];
  });

  it.skipIf(process.platform === 'win32')('closes the Unix listener when private socket permissions cannot be set', async () => {
    await executor.destroy();
    executor = new ClaudePersistentExecutor(new DirectoryGuard([home]), home, 'permissions-test');
    let failedEndpoint = '';
    vi.spyOn(fs, 'chmodSync').mockImplementationOnce(endpoint => {
      failedEndpoint = String(endpoint);
      throw new Error('Synthetic socket permission failure');
    });
    await expect((executor as any).ensureApprovalServer()).rejects.toThrow('Synthetic socket permission failure');
    expect(fs.existsSync(path.dirname(failedEndpoint))).toBe(false);
    expect((executor as any).approvalServer).toBeNull();
    socketPath = await (executor as any).ensureApprovalServer();
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
  });

  it('keeps native approval requests interactive even after the file hook allows an ordinary edit', async () => {
    const approval = vi.fn(() => true);
    Object.assign(executor, { filePolicyToken: 'active-token', filePolicyRoots: [fs.realpathSync(home)],
      claudeProcess: {}, currentApprovalRequestCallback: approval });
    const file = path.join(fs.realpathSync(home), 'new.txt');
    try {
      const policy = { type: 'file_policy', token: 'active-token', tool_name: 'Write', input: { file_path: file } };
      expect(await requestApproval({ ...policy, token: 'stale-token' })).toMatchObject({ decision: 'deny' });
      expect(await requestApproval(policy)).toMatchObject({ decision: 'allow' });
      expect(approval).not.toHaveBeenCalled();
      // Native ask rules run after the hook and must still reach the user.
      const response = requestApproval({ id: 'native-ask', tool_name: 'Write', input: { file_path: file } });
      await vi.waitFor(() => expect(approval).toHaveBeenCalledOnce());
      expect(executor.respondToApproval('native-ask', 'deny')).toBe(true);
      expect(await response).toMatchObject({ behavior: 'deny' });
      (executor as any).approvalTurnActive = false;
      expect(await requestApproval(policy)).toMatchObject({ decision: 'deny' });
    } finally {
      (executor as any).claudeProcess = null;
    }
  });

  it('forwards a Bash permission prompt as an approval card and allows on approve', async () => {
    const onApprovalRequest = vi.fn(() => true);
    const onApprovalResolved = vi.fn();
    (executor as any).currentApprovalRequestCallback = onApprovalRequest;
    (executor as any).currentApprovalResolvedCallback = onApprovalResolved;

    const pending = requestApproval({ id: 'req-1', tool_name: 'Bash',
      input: { command: 'touch /tmp/x', description: 'make file' }, tool_use_id: 'tool-1' });
    await vi.waitFor(() => expect(onApprovalRequest).toHaveBeenCalledOnce());
    const request = onApprovalRequest.mock.calls[0][0];
    expect(request).toMatchObject({ requestId: 'req-1', kind: 'command', canRemember: false });
    expect(request.description).toContain('touch /tmp/x');

    expect(executor.respondToApproval('req-1', 'approve')).toBe(true);
    await expect(pending).resolves.toMatchObject({ id: 'req-1', behavior: 'allow',
      updatedInput: { command: 'touch /tmp/x', description: 'make file' } });
    expect(onApprovalResolved).toHaveBeenCalledWith('req-1', 'approved');
  });

  it('maps file tools to the file kind and denies with a message', async () => {
    const onApprovalRequest = vi.fn(() => true);
    (executor as any).currentApprovalRequestCallback = onApprovalRequest;

    const pending = requestApproval({ id: 'req-2', tool_name: 'Write', input: { file_path: '/etc/hosts' } });
    await vi.waitFor(() => expect(onApprovalRequest).toHaveBeenCalledOnce());
    expect(onApprovalRequest.mock.calls[0][0]).toMatchObject({ kind: 'file' });
    expect(onApprovalRequest.mock.calls[0][0].description).toContain('/etc/hosts');

    expect(executor.respondToApproval('req-2', 'deny')).toBe(true);
    await expect(pending).resolves.toMatchObject({ id: 'req-2', behavior: 'deny', message: 'Denied by user' });
  });

  it('fails closed and resolves the request when neither cards nor text can be delivered', async () => {
    const resolved = vi.fn();
    (executor as any).currentApprovalRequestCallback = () => false;
    (executor as any).currentApprovalResolvedCallback = resolved;
    await expect(requestApproval({ id: 'req-3', tool_name: 'Bash', input: { command: 'rm -rf /' } }))
      .resolves.toMatchObject({ id: 'req-3', behavior: 'deny' });
    expect((executor as any).pendingApprovals.size).toBe(0);
    expect(resolved).toHaveBeenCalledWith('req-3', 'denied');
  });

  it('does not advertise a prose-based input guess as a structured request', () => {
    (executor as any).isWaitingForInput = true;
    expect(executor.isWaitingInput()).toBe(true);
    expect(executor.hasStructuredInput()).toBe(false);
  });

  it.each([false, true])('accepts text replies with card support=%s and keeps invalid replies pending', async cardSupported => {
    const stream = vi.fn();
    const resolved = vi.fn();
    Object.assign(executor, { currentApprovalRequestCallback: () => cardSupported,
      currentStreamCallback: stream, currentApprovalResolvedCallback: resolved });
    const pending = requestApproval({ id: 'text-request', tool_name: 'Bash', input: { command: 'touch /other/file' } });
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(true));
    expect(executor.hasStructuredInput()).toBe(true);
    if (!cardSupported) expect(stream).toHaveBeenCalledWith(expect.stringContaining('Reply yes or no'));
    expect(executor.sendInput('some unrelated message')).toBe(false);
    expect(executor.respondToApproval('text-request', 'remember')).toBe(false);
    expect(executor.respondToApproval('text-request', 'invalid' as any)).toBe(false);
    expect(executor.isWaitingInput()).toBe(true);
    expect(executor.sendInput('YES')).toBe(true);
    await expect(pending).resolves.toMatchObject({ behavior: 'allow' });
    expect(resolved).toHaveBeenCalledWith('text-request', 'approved');
    expect(executor.hasStructuredInput()).toBe(false);
    expect(executor.isWaitingInput()).toBe(false);
    expect(executor.respondToApproval('text-request', 'approve')).toBe(false);
  });

  it('offers remember for file writes and applies the directory grant on remember', async () => {
    const onApprovalRequest = vi.fn(() => true);
    (executor as any).currentApprovalRequestCallback = onApprovalRequest;

    const target = path.join(fs.realpathSync(home), 'shared', 'notes.txt');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const pending = requestApproval({ id: 'req-remember', tool_name: 'Write',
      input: { file_path: target, content: 'x' } });
    await vi.waitFor(() => expect(onApprovalRequest).toHaveBeenCalledOnce());
    const request = onApprovalRequest.mock.calls[0][0];
    expect(request).toMatchObject({ kind: 'file', canRemember: true });
    expect(request.writableRoots).toEqual([fs.realpathSync(path.dirname(target))]);

    expect(executor.respondToApproval('req-remember', 'remember')).toBe(true);
    const answer = await pending;
    expect(answer).toMatchObject({ behavior: 'allow' });
    const update = (answer.updatedPermissions as any[])[0];
    expect(update).toMatchObject({ type: 'addRules', behavior: 'allow', destination: 'localSettings' });
    expect(update.rules.map((rule: any) => rule.ruleContent)).toEqual([
      `${fs.realpathSync(path.dirname(target))}/**`, `${fs.realpathSync(path.dirname(target))}/**`,
    ]);
    expect(update.rules.map((rule: any) => rule.toolName)).toEqual(expect.arrayContaining(['Write', 'Edit']));
    // The directory is also persisted for future Bash sandbox scope.
    expect((executor as any).sandbox.getConfig()?.writableRoots).toContain(fs.realpathSync(path.dirname(target)));
    // The file policy hook honors the grant immediately within this session.
    expect((executor as any).filePolicyRoots).toContain(fs.realpathSync(path.dirname(target)));
  });

  it('does not offer remember for command approvals', async () => {
    const onApprovalRequest = vi.fn(() => true);
    (executor as any).currentApprovalRequestCallback = onApprovalRequest;
    const pending = requestApproval({ id: 'req-cmd', tool_name: 'Bash', input: { command: 'npm install' } });
    await vi.waitFor(() => expect(onApprovalRequest).toHaveBeenCalledOnce());
    expect(onApprovalRequest.mock.calls[0][0].canRemember).toBe(false);
    expect(executor.respondToApproval('req-cmd', 'remember')).toBe(false);
    expect(executor.respondToApproval('req-cmd', 'approve')).toBe(true);
    await expect(pending).resolves.toMatchObject({ behavior: 'allow' });
  });

  it('requires a request ID when multiple approvals are pending', async () => {
    Object.assign(executor, { currentApprovalRequestCallback: () => false, currentStreamCallback: vi.fn() });
    const first = requestApproval({ id: 'first', tool_name: 'Write', input: { file_path: '/one' } });
    const second = requestApproval({ id: 'second', tool_name: 'Write', input: { file_path: '/two' } });
    await vi.waitFor(() => expect((executor as any).pendingApprovals.size).toBe(2));
    expect(executor.sendInput('yes')).toBe(false);
    expect(executor.sendInput('yes missing')).toBe(false);
    expect(executor.sendInput('no second')).toBe(true);
    await expect(second).resolves.toMatchObject({ behavior: 'deny' });
    expect(executor.sendInput('yes first')).toBe(true);
    await expect(first).resolves.toMatchObject({ behavior: 'allow', updatedInput: { file_path: '/one' } });
  });

  it.each(['completed', 'failed', 'reset'] as const)('expires approvals when the task is %s and rejects late replies', async outcome => {
    const resolved = vi.fn();
    Object.assign(executor, { currentApprovalRequestCallback: () => true, currentApprovalResolvedCallback: resolved });
    const pending = requestApproval({ id: 'old-request', tool_name: 'Bash', input: { command: 'echo test' } });
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(true));
    if (outcome === 'reset') executor.resetContext();
    else (executor as any).completeCurrentCommand(outcome === 'completed', 'test failure');
    await expect(pending).resolves.toMatchObject({ behavior: 'deny' });
    expect(resolved).toHaveBeenCalledTimes(1);
    expect(resolved).toHaveBeenCalledWith('old-request', 'expired');
    expect(executor.respondToApproval('old-request', 'approve')).toBe(false);
    expect(executor.isWaitingInput()).toBe(false);
    await expect(requestApproval({ id: 'late-request', tool_name: 'Bash', input: {} }))
      .resolves.toMatchObject({ behavior: 'deny', message: 'Approval request is no longer active.' });
  });

  it('keeps cleanup bound to the callback that created the request', async () => {
    const original = vi.fn();
    const replacement = vi.fn();
    Object.assign(executor, { currentApprovalRequestCallback: () => true, currentApprovalResolvedCallback: original });
    const pending = requestApproval({ id: 'bound-request', tool_name: 'Write', input: {} });
    await vi.waitFor(() => expect(executor.isWaitingInput()).toBe(true));
    (executor as any).currentApprovalResolvedCallback = replacement;
    expect(executor.respondToApproval('bound-request', 'deny')).toBe(true);
    await pending;
    expect(original).toHaveBeenCalledWith('bound-request', 'denied');
    expect(replacement).not.toHaveBeenCalled();
  });

  it('rejects delayed data from a connection opened during the previous task', async () => {
    const socket = net.createConnection(socketPath);
    try {
      await new Promise<void>(resolve => socket.on('connect', resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      (executor as any).completeCurrentCommand(true);
      const onRequest = vi.fn(() => true);
      Object.assign(executor, { isProcessing: true, approvalTurnActive: true,
        currentCommandResolve: vi.fn(), currentApprovalRequestCallback: onRequest });
      const answer = new Promise<string>(resolve => socket.once('data', data => resolve(String(data))));
      socket.write(JSON.stringify({ id: 'delayed', tool_name: 'Write', input: {} }) + '\n');
      expect(JSON.parse(await answer)).toMatchObject({ id: 'delayed', behavior: 'deny' });
      expect(onRequest).not.toHaveBeenCalled();
    } finally {
      socket.destroy();
    }
  });

  it('expires unanswered approvals and resolves the card', async () => {
    vi.useFakeTimers();
    try {
      const onApprovalResolved = vi.fn();
      (executor as any).currentApprovalRequestCallback = () => true;
      (executor as any).currentApprovalResolvedCallback = onApprovalResolved;
      const socket = net.createConnection(socketPath);
      await new Promise<void>(resolve => socket.on('connect', resolve));
      socket.write(JSON.stringify({ id: 'req-4', tool_name: 'Bash', input: { command: 'sleep 1' } }) + '\n');
      await vi.waitFor(() => expect((executor as any).pendingApprovals.size).toBe(1));
      vi.advanceTimersByTime(5 * 60 * 1000);
      expect((executor as any).pendingApprovals.size).toBe(0);
      expect(onApprovalResolved).toHaveBeenCalledWith('req-4', 'expired');
      expect(executor.respondToApproval('req-4', 'approve')).toBe(false);
      socket.end();
    } finally {
      vi.useRealTimers();
    }
  });

  it('denies every pending approval on abort', async () => {
    const onApprovalResolved = vi.fn();
    (executor as any).currentApprovalRequestCallback = () => true;
    (executor as any).currentApprovalResolvedCallback = onApprovalResolved;
    (executor as any).isProcessing = true;

    const pending = requestApproval({ id: 'req-5', tool_name: 'Bash', input: { command: 'ls' } });
    await vi.waitFor(() => expect((executor as any).pendingApprovals.size).toBe(1));
    await executor.abort();
    await expect(pending).resolves.toMatchObject({ id: 'req-5', behavior: 'deny' });
    expect(onApprovalResolved).toHaveBeenCalledWith('req-5', 'expired');
  });
});
