import { z } from 'zod';
import { newPasswordRule } from '../auth/dto';
import { assignableRole } from '../staff/staff.dto';

export const createInviteDto = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().email().max(254),
  role: assignableRole,
});

export const acceptInviteDto = z.object({
  token: z.string().min(20).max(200),
  password: newPasswordRule,
});
