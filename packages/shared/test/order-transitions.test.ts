import { describe, expect, it } from 'vitest';
import { ORDER_STATUSES, ORDER_TRANSITIONS, canTransition } from '../src';

describe('order state machine', () => {
  it('allows the normal happy path', () => {
    expect(canTransition('PENDING', 'ACCEPTED')).toBe(true);
    expect(canTransition('ACCEPTED', 'IN_PROGRESS')).toBe(true);
    expect(canTransition('IN_PROGRESS', 'READY')).toBe(true);
    expect(canTransition('READY', 'SERVED')).toBe(true);
    expect(canTransition('SERVED', 'COMPLETED')).toBe(true);
  });

  it('rejects going backwards or skipping steps', () => {
    expect(canTransition('READY', 'PENDING')).toBe(false);
    expect(canTransition('PENDING', 'READY')).toBe(false);
    expect(canTransition('ACCEPTED', 'SERVED')).toBe(false);
  });

  it('has no way out of a finished order', () => {
    for (const s of ['REJECTED', 'CANCELLED', 'COMPLETED'] as const) {
      expect(ORDER_TRANSITIONS[s]).toHaveLength(0);
    }
  });

  it('defines transitions for every status', () => {
    for (const s of ORDER_STATUSES) expect(ORDER_TRANSITIONS[s]).toBeDefined();
  });
});
