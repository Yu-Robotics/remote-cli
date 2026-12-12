// Archived background previews omit synchronous Created At / Completed At lines.
// The preview locator is display metadata, never a task identity or a file to read.
const backgroundPreview = /^The tool's output was truncated due to being too long\. You can find the full output in a file at file:\/\/[^\r\n]+\.\n\nHere is a preview with the middle of the output truncated:\n/;
// Native duration text is nonnegative, with ordered hours/minutes/seconds or a
// subsecond unit. It is optional display metadata, never evidence of an exit.
const duration = /^(?:\d+h)?(?:\d+m)?\d+(?:\.\d+)?s$|^\d+(?:\.\d+)?(?:ms|us|\u00b5s|ns)$/;

/** Parse only the native background completion envelope. Callers must separately
 * prove the system row, task creation/ownership, ordering and terminal admission.
 * A nonzero exit proves termination, not successful command execution. */
export function parseAgyCommandCompletion(prompt: string, taskId: string, log: string): { exitCode: number } | undefined {
  const heading = `Task id "${taskId}" finished with result:\n`;
  const trailer = '\nLog: ' + log;
  if (!/^file:\/\/[^\r\n]+$/.test(log) || !prompt.startsWith(heading) || !prompt.endsWith(trailer)) return;
  let completion = prompt.slice(heading.length, -trailer.length).replace(backgroundPreview, '');
  if (completion.startsWith('Duration: ')) {
    const newline = completion.indexOf('\n');
    if (newline < 0 || !duration.test(completion.slice('Duration: '.length, newline))) return;
    completion = completion.slice(newline + 1);
  }
  const match = /^Command exited with code (-?\d+)\.\n\n(?:Command output:\n[\s\S]*|No output from the command\.)$/.exec(completion);
  if (!match || match[0] !== completion) return;
  const exitCode = Number(match[1]);
  return Number.isSafeInteger(exitCode) ? { exitCode } : undefined;
}
/** Descriptions may contain example log lines. The final native field owns the path. */
export function agyCommandLog(text: string): string | undefined {
  const marker = '\nTask logs are available at: ';
  const index = text.lastIndexOf(marker);
  if (index < 0) return;
  return /^(file:\/\/[^\r\n]+)(?:\r?\n|$)/.exec(text.slice(index + marker.length))?.[1];
}
