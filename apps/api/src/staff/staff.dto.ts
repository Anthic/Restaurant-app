import { z } from 'zod';
import { newPasswordRule } from '../auth/dto';
import { PIN_REGEX } from '../auth/pin.policy';

/** OWNER is deliberately missing: nobody can create or promote an owner through the API. */
export const assignableRole = z.enum(['MANAGER', 'KITCHEN', 'WAITER']);

export const createStaffDto = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().email().max(254),
  role: assignableRole,
  /** Leave it out and the server makes a strong one and shows it once. */
  password: newPasswordRule.optional(),
});

export const updateStaffDto = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    role: assignableRole.optional(),
    isActive: z.boolean().optional(),
  })
  .refine((d) => Object.keys(d).length > 0, { message: 'Nothing to change' });

export const resetPasswordDto = z.object({ password: newPasswordRule.optional() });

export const setPinDto = z.object({ pin: z.string().regex(PIN_REGEX).optional() });

export const staffId = z.string().uuid();
