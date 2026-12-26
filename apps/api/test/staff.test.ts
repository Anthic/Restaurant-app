import { describe, expect, it } from 'vitest';
import { generatePassword } from '../src/staff/temp-password';

describe('generatePassword', () => {
  it('is 16 characters from an alphabet without look-alikes (0 O 1 l I)', () => {
    for (let i = 0; i < 200; i++) {
      const p = generatePassword();
      expect(p).toHaveLength(16);
      expect(p).toMatch(/^[A-HJ-NP-Za-km-z2-9]+$/);
    }
  });
  it('never repeats (92 bits of randomness)', () => {
    const seen = new Set(Array.from({ length: 2000 }, () => generatePassword()));
    expect(seen.size).toBe(2000);
  });
});
