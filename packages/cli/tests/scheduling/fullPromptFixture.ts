import type { ScheduleRecord } from '../../src/scheduling/types';

/** Exactly 16 KiB, with multibyte text and Markdown that must stay literal. */
const prefix = 'Synthetic \u4efb\u52a1 \ud83d\ude80\r\n  Indented text  \r\n````code\n![image](https://example.com/image.png)\n| a | b |\n| --- | --- |\n<details><summary>Literal</summary>Body</details>\n````\n';
export const fullPrompt = prefix + 'x'.repeat(16384 - Buffer.byteLength(prefix + '\nEnd', 'utf8')) + '\nEnd';
export function fullPromptRecord(): ScheduleRecord {
  return { id: 'synthetic-task', threadId: 'synthetic-thread', openId: 'synthetic-owner', generation: 'synthetic-generation',
    backend: 'codex', cwd: process.cwd(), prompt: fullPrompt, rule: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' },
    createdAt: 0, state: 'completed', error: 'e'.repeat(4096) };
}
