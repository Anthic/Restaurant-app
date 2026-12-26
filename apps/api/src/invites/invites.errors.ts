import { BadRequestException, HttpException, NotFoundException } from '@nestjs/common';

export const InviteErrors = {
  notFound: () => new NotFoundException({ code: 'INVITE_NOT_FOUND', message: 'Invitation not found' }),
  // One answer for unknown, used, revoked and expired: a stranger learns nothing about which it was.
  invalid: () =>
    new BadRequestException({
      code: 'INVITE_INVALID',
      message: 'This invitation link is invalid or has expired',
    }),
  tooMany: () =>
    new HttpException(
      { code: 'INVITE_RATE_LIMITED', message: 'Too many invitations were sent this hour. Try again later.' },
      429,
    ),
};
