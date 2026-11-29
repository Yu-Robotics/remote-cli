import { describe, expect, it } from 'vitest';
import { isRetiredMachineCommand } from '../src/feishu/RetiredCommands';

describe('retired machine commands', () => {
  it.each([
    '/proxy',
    '/machine',
    '/machines',
    '/containers',
    '/search',
    '/view',
    '/replace',
    '/restore',
    '/backups',
    '/cancel',
  ])('matches only the complete first token for %s', command => {
    expect(isRetiredMachineCommand(command)).toBe(true);
    expect(isRetiredMachineCommand(command.toUpperCase() + ' synthetic-sensitive-argument')).toBe(true);
    expect(isRetiredMachineCommand(' \t' + command + '\nsynthetic-sensitive-argument')).toBe(true);
  });

  it.each([
    '/abort',
    '/schedule cancel synthetic-schedule',
    '/machine-learning',
    '/machineship',
    '/containers-status',
    '/searchable',
    '/viewpoint',
    '/replacement',
    '/restored',
    '/backup',
    '/cancelled',
    '/proxy-status',
    'ordinary text mentioning /machine',
  ])('preserves non-retired input %s', content => {
    expect(isRetiredMachineCommand(content)).toBe(false);
  });
});
