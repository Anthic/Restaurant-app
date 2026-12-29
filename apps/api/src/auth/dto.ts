import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { PIN_REGEX } from './pin.policy';

const code = z.string().trim().min(6).max(20); // 6-digit TOTP or a recovery code

export const loginDto = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(256), // max stops giant "passwords" eating CPU in argon2
});
export const mfaDto = z.object({ mfaToken: z.string().min(1).max(2000), code });
export const enableDto = z.object({ code: z.string().regex(/^\d{6}$/) });
/** Passwords someone CHOOSES (not the login check): long enough to resist guessing, capped so argon2 cannot be fed megabytes. */
export const newPasswordRule = z.string().min(10).max(256);
export const changePasswordDto = z
  .object({
    currentPassword: z.string().min(1).max(256),
    newPassword: newPasswordRule,
    code: code.optional(),
  })
  .refine((d) => d.newPassword !== d.currentPassword, {
    path: ['newPassword'],
    message: 'Must be different from the current password',
  });
export const pinLoginDto = z.object({
  staffId: z.string().uuid(),
  pin: z.string().regex(PIN_REGEX),
});
export const disableDto = z.object({ password: z.string().min(1).max(256), code });

/** Validate at the boundary. Unknown fields (role, tenantId...) are dropped, never trusted. */
export function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) {
    throw new BadRequestException({
      code: 'VALIDATION_FAILED',
      message: 'Some fields are not valid',
      // field name + rule only. Zod never includes the submitted value.
      details: r.error.issues.map((i) => ({ field: i.path.join('.'), issue: i.message })),
    });
  }
  return r.data;
}
