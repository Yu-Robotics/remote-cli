const retiredMachineCommands = new Set([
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
]);

export const RETIRED_MACHINE_COMMAND_MESSAGE = 'This retired command is no longer available.';

export function isRetiredMachineCommand(content: string): boolean {
  const command = content.trimStart().split(/\s+/, 1)[0];
  return retiredMachineCommands.has(command.toLowerCase());
}
