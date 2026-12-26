import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';

export const StaffErrors = {
  // Also what another restaurant's staff id looks like: RLS hides it, so we cannot tell the two apart.
  notFound: () => new NotFoundException({ code: 'STAFF_NOT_FOUND', message: 'Staff member not found' }),
  ownerProtected: () =>
    new ForbiddenException({
      code: 'STAFF_OWNER_PROTECTED',
      message: 'Owner accounts cannot be changed here',
    }),
  emailTaken: () =>
    new ConflictException({
      code: 'STAFF_EMAIL_TAKEN',
      message: 'A staff member with this email already exists',
    }),
};
