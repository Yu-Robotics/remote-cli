import { describe, expect, it } from 'vitest';
import { executionKey } from '../src/utils/ExecutionKey';

describe('execution identity', () => {
  it('keeps delimiter-like and escaped device/message pairs distinct', () => {
    const pairs = [['a:b', 'c'], ['a', 'b:c'], ['a', 'b'], ['b', 'a'],
      ['a","b', 'c'], ['a', 'b","c'], ['device', 'message\\name'], ['device', 'message/name']];
    expect(new Set(pairs.map(([device, message]) => executionKey(device, message))).size).toBe(pairs.length);
  });
});
