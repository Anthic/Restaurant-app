import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DeviceErrors } from './devices.errors';

export const createDeviceDto = z.object({ label: z.string().trim().min(1).max(60) });
export const deviceId = z.string().uuid();

export const enrollDto = z.object({
  code: z
    .string()
    .max(40)
    .transform((s) => s.replace(/[\s-]/g, '').toUpperCase())
    .pipe(z.string().length(10)),
});

export function deviceCreds(req: FastifyRequest): { id: string; key: string } {
  const id = req.headers['x-device-id'];
  const key = req.headers['x-device-key'];
  if (typeof id !== 'string' || typeof key !== 'string') throw DeviceErrors.invalid();
  if (!deviceId.safeParse(id).success || key.length < 20 || key.length > 100) throw DeviceErrors.invalid();
  return { id, key };
}
