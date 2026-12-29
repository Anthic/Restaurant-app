import { ConflictException, NotFoundException, UnauthorizedException } from '@nestjs/common';

export const DeviceErrors = {
  invalid: () =>
    new UnauthorizedException({
      code: 'DEVICE_INVALID',
      message: 'This device is not registered. Ask the owner for a new setup code.',
    }),
  enrollInvalid: () =>
    new UnauthorizedException({ code: 'DEVICE_ENROLL_INVALID', message: 'That setup code is not valid' }),
  notFound: () => new NotFoundException({ code: 'DEVICE_NOT_FOUND', message: 'Device not found' }),
  limit: () =>
    new ConflictException({
      code: 'DEVICE_LIMIT',
      message: 'Too many registered devices. Remove ones you no longer use.',
    }),
};
