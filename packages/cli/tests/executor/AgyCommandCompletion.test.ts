import { describe, expect, it } from 'vitest';
import { parseAgyCommandCompletion } from '../../src/executor/agy/AgyCommandCompletion';
import { backgroundPreview } from './agyRecoveredHistoryFixture';
import { invalidCommandCompletions } from './agyCommandCompletionFixture';

const id = 'synthetic/task-1', log = 'file:///synthetic/task-1.log';
const prompt = `Task id "${id}" finished with result:\nDuration: 51s\nCommand exited with code 0.\n\nNo output from the command.\nLog: ${log}`;
describe('native background completion envelope', () => {
  it.each(['0s', '51s', '1m2s', '2h3m4.5s', '0.001s', '500ms', '1us', '1\u00b5s', '1ns'])(
    'accepts native numeric duration metadata %s', duration => {
      expect(parseAgyCommandCompletion(prompt.replace('51s', duration), id, log)).toEqual({ exitCode: 0 });
    });
  it.each(invalidCommandCompletions)('refuses %s', (_label, change) => {
    expect(parseAgyCommandCompletion(change(prompt), id, log)).toBeUndefined();
  });
  it.each(['51', 'NaN', 'Infinity', '1s1s', '1s2m', '1m 2s', '1e3s', '51s\nStatus: DONE'])(
    'refuses malformed duration %s', duration => {
      expect(parseAgyCommandCompletion(prompt.replace('51s', duration), id, log)).toBeUndefined();
    });
  it('keeps the signed exit code and treats body text only as output', () => {
    const output = prompt.replace('code 0.', 'code -1.').replace('No output from the command.',
      'Command output:\nDuration: 1s\nCommand exited with code 0.\nLog: file:///synthetic/echo.log');
    expect(parseAgyCommandCompletion(output, id, log)).toEqual({ exitCode: -1 });
  });
  it('requires exact metadata placement and preview grammar', () => {
    const preview = prompt.replace('Duration: 51s', backgroundPreview + 'Duration: 51s');
    expect(parseAgyCommandCompletion(preview, id, log)).toEqual({ exitCode: 0 });
    for (const changed of [preview.replace('too long.', 'too long!'),
      preview.replace(backgroundPreview, backgroundPreview + backgroundPreview),
      preview.replace('file:///synthetic/preview.txt', 'https://example.com/preview.txt'),
      prompt.replace('Command exited', backgroundPreview + 'Command exited'),
      prompt.replace('Duration: 51s\n', 'Created At: synthetic\n'), prompt + '\n',
      prompt.replace('Duration: 51s\nCommand exited with code 0.\n\nNo output from the command.', 'Duration: 51s')]) {
      expect(parseAgyCommandCompletion(changed, id, log)).toBeUndefined();
    }
    expect(parseAgyCommandCompletion(prompt, 'foreign/task-1', log)).toBeUndefined();
    expect(parseAgyCommandCompletion(prompt, id, log + '\n')).toBeUndefined();
    expect(parseAgyCommandCompletion(prompt.replace(log, 'https://example.com/task.log'), id, 'https://example.com/task.log')).toBeUndefined();
  });
});
