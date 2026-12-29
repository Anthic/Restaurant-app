import { randomInt } from 'node:crypto';
import type { StaffRole } from '@ros/shared';

export const roleUsesPin = (role: StaffRole) => role === 'KITCHEN' || role === 'WAITER';
export const PIN_REGEX = /^\d{6}$/;

/** Refuse the PINs everybody tries first: 111111, 123456, 654321, 121212, 123123, 112233. */
export function isWeakPin(pin: string): boolean {
  if (/^(\d)\1{5}$/.test(pin)) return true;
  const d = [...pin].map(Number);
  const steps = d.slice(1).map((x, i) => x - d[i]!);
  if (steps.every((s) => s === 1) || steps.every((s) => s === -1)) return true;
  if (pin.slice(0, 2) === pin.slice(2, 4) && pin.slice(2, 4) === pin.slice(4, 6)) return true;
  if (pin.slice(0, 3) === pin.slice(3)) return true;
  if (/^(\d)\1(\d)\2(\d)\3$/.test(pin)) return true;
  return false;
}

export function generatePin(): string {
  for (;;) {
    const pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
    if (!isWeakPin(pin)) return pin;
  }
}
