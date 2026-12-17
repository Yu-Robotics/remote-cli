import { describe, expect, it, vi } from 'vitest';
import { CommandMenu } from '../src/feishu/CommandMenu';

function fixture() {
  const menu = new CommandMenu('Test device / project');
  const update = vi.fn(async (_elements: any[]) => {});
  const run = vi.fn(async (_command: string) => {});
  const click = (rev: number, op: string, value?: string, form?: unknown) => menu.click({ rev, op, value }, form, update, run);
  return { menu, click, update, run };
}

describe('Feishu command menu', () => {
  it('submits full instruction lookup from the schedule menu without a mutation confirmation', async () => {
    const { menu, click, run } = fixture();
    await click(0, 'group', 'Schedules');
    await click(1, 'choose', '/schedule show');
    expect(JSON.stringify(menu.render())).toContain('Schedule ID');
    await click(2, 'run', undefined, { argument: 'synthetic-task' });
    expect(run.mock.calls).toEqual([['/schedule show synthetic-task']]);
  });

  it('omits machine and file commands while retaining abort and schedule cancellation', async () => {
    const { menu, click, run } = fixture();
    expect(JSON.stringify(menu.render())).not.toContain('Machines');
    await expect(click(0, 'group', 'Machines')).rejects.toThrow('This command is unavailable.');

    await click(0, 'group', 'Conversation');
    expect(JSON.stringify(menu.render())).toContain('/abort');
    expect(JSON.stringify(menu.render())).not.toContain('/cancel');

    await click(1, 'back');
    await click(2, 'group', 'Schedules');
    expect(JSON.stringify(menu.render())).toContain('/schedule cancel');
    expect(run).not.toHaveBeenCalled();
  });

  it('opens the same list again on the displayed revision and coalesces overlapping reads', async () => {
    const { menu, click, update } = fixture();
    await click(0, 'choose', '/schedule');
    let finish!: () => void;
    let started!: () => void;
    const opening = new Promise<void>(resolve => { started = resolve; });
    const execute = vi.fn(async () => {
      started();
      await new Promise<void>(resolve => { finish = resolve; });
    });
    const button = { rev: 1, op: 'choose', value: '/schedule list' };
    const first = menu.click(button, undefined, update, execute);
    await opening;
    await expect(menu.click(button, undefined, update, execute)).resolves.toContain('already opening');
    finish();
    await first;
    execute.mockResolvedValueOnce(undefined);
    await menu.click(button, undefined, update, execute);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('accepts a newly displayed button before the first patch acknowledgement or command finishes', async () => {
    const { menu, update } = fixture();
    let acknowledge!: () => void;
    let displayed!: () => void;
    const visible = new Promise<void>(resolve => { displayed = resolve; });
    update.mockImplementationOnce(async () => {
      displayed();
      await new Promise<void>(resolve => { acknowledge = resolve; });
    });
    let finish!: () => void;
    const run = vi.fn(async () => new Promise<void>(resolve => { finish = resolve; }));
    const model = menu.click({ rev: 0, op: 'choose', value: '/model' }, undefined, update, run);
    await visible;
    const navigate = menu.click({ rev: 1, op: 'choose', value: '/schedule' }, undefined, update, run);
    acknowledge();
    await navigate;
    expect(JSON.stringify(menu.render())).toContain('list · Scheduled tasks');
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await model;
  });

  it('unbinds a bound device by its displayed name and resolves its original ID', async () => {
    const menu = new CommandMenu('Desktop', [{ deviceName: 'Laptop', deviceId: '2-original' }]);
    const run = vi.fn(async (_cmd: string) => {});
    const click = (rev: number, op: string, value?: string, form?: unknown) => menu.click({ rev, op, value }, form, async () => {}, run);
    await click(0, 'group', 'Devices');
    await click(1, 'choose', '/device');
    await click(2, 'choose', '/device unbind');
    const picker = menu.render().find(element => element.tag === 'form').elements[0];
    expect(picker).toMatchObject({ tag: 'select_static', options: [{ text: { content: 'Laptop (1)' }, value: '0' }] });
    await expect(click(3, 'run', undefined, { argument: '2-other' })).rejects.toThrow();
    await click(3, 'run', undefined, { argument: '0' });
    expect(run).not.toHaveBeenCalled();
    expect(JSON.stringify(menu.render())).toContain('Unbind Laptop (1)? Scheduled tasks on this device will stop.');
    const confirm = menu.render().find(item => item.text?.content === 'Unbind this device').behaviors[0].value;
    await expect(click(4, 'run', undefined, { argument: '0' })).rejects.toThrow('Invalid or expired');
    await expect(click(4, 'confirm_unbind', 'wrong')).rejects.toThrow('Invalid or expired');
    await expect(click(3, confirm.op, confirm.value)).resolves.toContain('refreshed');
    expect(run).not.toHaveBeenCalled();
    await click(confirm.rev, confirm.op, confirm.value, { argument: '2-other' });
    await expect(click(confirm.rev, confirm.op, confirm.value)).rejects.toThrow('closed');
    expect(run.mock.calls).toEqual([['/device unbind 2-original']]);
  });

  it('removes the all-devices action from the Devices menu and rejects old controls', async () => {
    const { menu, click, run } = fixture();
    await click(0, 'group', 'Devices');
    expect(JSON.stringify(menu.render())).not.toMatch(/Unbind all|\/unbind/);
    await expect(click(1, 'choose', '/unbind')).rejects.toThrow('Choose an available command');
    await expect(click(1, 'run')).rejects.toThrow('unavailable');
    expect(run).not.toHaveBeenCalled();
  });

  it('expires a device confirmation after five minutes and closes the standalone card on cancel', async () => {
    vi.useFakeTimers();
    try {
      const menu = new CommandMenu('Devices', [{ deviceName: 'Laptop', deviceId: 'device-a' }], { index: 0 });
      const { update, run } = fixture();
      const confirm = menu.render().find(item => item.text?.content === 'Unbind this device').behaviors[0].value;
      vi.advanceTimersByTime(5 * 60_000);
      await expect(menu.click(confirm, undefined, update, run)).rejects.toThrow('expired');
      await menu.click({ rev: 0, op: 'back' }, undefined, update, run);
      await expect(menu.click(confirm, undefined, update, run)).rejects.toThrow('closed');
      expect(run).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('requires a successful card update and consumes a confirmation once across concurrent clicks', async () => {
    const { update, run } = fixture();
    const menu = new CommandMenu('Devices', [{ deviceName: 'Laptop', deviceId: 'device-a' }], {});
    await menu.click({ rev: 0, op: 'run' }, { argument: '0' }, update, run);
    const confirm = menu.render().find(item => item.text?.content === 'Unbind this device').behaviors[0].value;
    update.mockRejectedValueOnce(new Error('patch failed'));
    await expect(menu.click(confirm, undefined, update, run)).rejects.toThrow('Could not update');
    expect(run).not.toHaveBeenCalled();
    const attempts = await Promise.allSettled([menu.click(confirm, undefined, update, run), menu.click(confirm, undefined, update, run)]);
    expect(attempts.map(a => a.status)).toEqual(['fulfilled', 'rejected']);
    expect(run.mock.calls).toEqual([['/device unbind device-a']]);
  });

  it('offers Threads instead of Switch device and rejects stale switch choices', async () => {
    const { menu, click, run } = fixture();
    await click(0, 'group', 'Devices');
    expect(JSON.stringify(menu.render())).toContain('Threads');
    expect(JSON.stringify(menu.render())).not.toMatch(/Switch device|device switch/);
    await click(1, 'choose', '/thread');
    expect(run.mock.calls).toEqual([['/thread']]);
    await click(2, 'choose', '/device');
    expect(JSON.stringify(menu.render())).toContain('/device unbind');
    expect(JSON.stringify(menu.render())).not.toContain('/device switch');
    await expect(click(3, 'choose', '/device switch')).rejects.toThrow('Choose an available command');
    expect(run).toHaveBeenCalledOnce();
  });

  it('retains the empty device guard for name-based unbinding', async () => {
    const { click, run } = fixture();
    await click(0, 'group', 'Devices'); await click(1, 'choose', '/device');
    await expect(click(2, 'choose', '/device unbind')).rejects.toThrow('No devices to select');
    expect(run).not.toHaveBeenCalled();
  });

  it('browses workspace sessions, worker resets and tips through separate feature groups', async () => {
    const { click, run } = fixture();
    await click(0, 'group', 'Workspace');
    await click(1, 'choose', '/resume');
    await click(2, 'choose', '/resume search');
    await click(3, 'run', undefined, { argument: 'token', selection: 'project notes' });
    await click(4, 'back');
    await click(5, 'back');
    await click(6, 'group', 'Settings');
    await click(7, 'choose', '/delegation');
    await click(8, 'choose', '/delegation reset');
    await click(9, 'choose', '/delegation reset codex');
    await click(10, 'run');
    await click(11, 'back');
    await click(12, 'back');
    await click(13, 'back');
    await click(14, 'group', 'Help and tips');
    await click(15, 'choose', '/tips');
    await click(16, 'choose', '/tips list');
    expect(run.mock.calls).toEqual([['/resume search token project notes'], ['/delegation reset codex'], ['/tips list']]);
  });

  it('opens the schedule shortcut, lists only on selection, and navigates legacy cleanup one level at a time', async () => {
    const { menu, click, run } = fixture();
    await expect(click(0, 'choose', '/schedule list')).rejects.toThrow();
    await click(0, 'choose', '/schedule');
    expect(JSON.stringify(menu.render())).toContain('list · Scheduled tasks');
    await expect(click(1, 'choose', '/schedule cleanup confirm')).rejects.toThrow();
    await click(1, 'choose', '/schedule cleanup');
    await click(2, 'choose', '/schedule cleanup confirm');
    await click(3, 'back');
    expect(JSON.stringify(menu.render())).toContain('review · Review legacy schedules');
    expect(run).not.toHaveBeenCalled();
    await click(4, 'choose', '/schedule cleanup review');
    await click(5, 'back');
    await click(6, 'choose', '/schedule list');
    await click(6, 'back');
    expect(JSON.stringify(menu.render())).toContain('Quick access');
    expect(run.mock.calls).toEqual([['/schedule cleanup review'], ['/schedule list']]);
  });

  it.each([
    ['Devices', '/device', '/device list'],
    ['Conversation', '/queue', '/queue'],
    ['Workspace', '/files', '/files'],
    ['Workspace', '/thread', '/thread list'],
    ['Conversation', '/goal', '/goal status'],
  ])('keeps %s navigation local until a leaf is selected', async (group, parent, leaf) => {
    const { menu, click, run, update } = fixture();
    await click(0, 'group', group);
    update.mockRejectedValueOnce(new Error('patch failed'));
    await expect(click(1, 'choose', parent)).rejects.toThrow();
    await click(1, 'choose', parent);
    expect(run).not.toHaveBeenCalled();
    await click(2, 'choose', leaf);
    await click(['/queue', '/files', '/device list'].includes(leaf) ? 2 : 3, 'back');
    expect(JSON.stringify(menu.render())).toContain('**' + group + '**');
    expect(run.mock.calls).toEqual([[leaf]]);
  });

  it('submits reviewed cleanup only from its confirmation form with all three fields', async () => {
    const { menu, click, run } = fixture();
    await click(0, 'choose', '/schedule');
    await click(1, 'choose', '/schedule cleanup');
    await click(2, 'choose', '/schedule cleanup confirm');
    const fields = menu.render().find(element => element.tag === 'form').elements;
    expect(fields.filter((field: any) => field.tag === 'input').map((field: any) => field.name))
      .toEqual(['argument', 'request_id', 'native_ids']);
    const form = { argument: 'token', request_id: 'request', native_ids: 'first,second' };
    await expect(click(3, 'run', undefined, { ...form, native_ids: '' })).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    await click(3, 'run', undefined, form);
    expect(run.mock.calls).toEqual([['/schedule cleanup confirm token request first,second']]);
  });

  it('opens a shortcut once and ignores replay and forged choices', async () => {
    const { menu, click, run } = fixture();
    expect(JSON.stringify(menu.render())).toContain('Schedules');
    await expect(click(0, 'choose', '/unbind')).rejects.toThrow();
    await expect(click(0, 'group', '__proto__')).rejects.toThrow();
    await click(0, 'choose', '/model');
    await expect(click(0, 'choose', '/model')).resolves.toContain('refreshed');
    expect(run.mock.calls).toEqual([['/model']]);
  });

  it.each([
    ['/schedule after', '5m', '/schedule after 5m -- Run tests'],
    ['/schedule at', '2099-02-02T09:00:00Z', '/schedule at 2099-02-02T09:00:00Z -- Run tests'],
    ['/schedule cron', '0 9 * * 1-5', '/schedule cron "0 9 * * 1-5" --tz Asia/Shanghai -- Run tests'],
  ])('builds %s from separate fields and consumes the submit once', async (command, argument, result) => {
    const { menu, click, run } = fixture();
    await click(0, 'group', 'Schedules');
    await click(1, 'choose', command);
    const form = menu.render().find(element => element.tag === 'form');
    expect(form.elements.at(-1)).toMatchObject({ form_action_type: 'submit', name: 'submit' });
    expect(run).not.toHaveBeenCalled();
    await expect(click(2, 'run', undefined, { argument })).rejects.toThrow();
    await click(2, 'run', undefined, { argument, timezone: 'Asia/Shanghai', prompt: 'Run tests' });
    await expect(click(2, 'run')).resolves.toContain('refreshed');
    expect(run.mock.calls).toEqual([[result]]);
  });

  it('allows backing out of a destructive command, and retries a failed card patch without executing', async () => {
    const { menu, click, run, update } = fixture();
    await click(0, 'group', 'Conversation');
    await click(1, 'choose', '/clear');
    expect(JSON.stringify(menu.render())).toContain('local schedules');
    await click(2, 'back');
    await click(3, 'choose', '/clear');
    update.mockRejectedValueOnce(new Error('offline'));
    await expect(click(4, 'run')).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    await click(4, 'run');
    expect(run.mock.calls).toEqual([['/clear']]);
  });
});
