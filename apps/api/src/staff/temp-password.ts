import { randomInt } from 'node:crypto';

// No 0/O, 1/l/I: staff may read this off a screen or a slip of paper.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/** 16 characters from a 54-letter alphabet = about 92 bits. randomInt() is unbiased (no modulo trick). */
export function generatePassword(length = 16): string {
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[randomInt(ALPHABET.length)];
  return out;
}
