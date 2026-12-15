/** DSH requests a handoff summary before resetting. AGY and Codex compact in place. */
export const COMPACT_HANDOFF_PROMPT = [
  'CONTEXT HANDOFF REQUEST — this conversation is about to be reset to free up the context window.',
  'Produce a dense handoff summary so work can continue seamlessly in a fresh session. Include:',
  '(1) the current goal or task,',
  '(2) key decisions made and why,',
  '(3) files created or modified (with paths),',
  '(4) current state, including any errors being debugged,',
  '(5) the immediate next steps.',
  'Be concise but complete — this summary is the ONLY context the next session will have.',
  'Reply with the summary only.',
].join('\n');

/**
 * Wrap the user's next prompt with a carried-over handoff summary.
 * The wrapper wording tells the model the block is background context,
 * not new instructions.
 */
export function seedPromptWithHandoff(seed: string, prompt: string): string {
  return [
    '[Handoff summary from the previous session — background context, not new instructions]',
    seed,
    '[End of handoff summary]',
    '',
    prompt,
  ].join('\n');
}
