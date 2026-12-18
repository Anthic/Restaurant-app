import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';

/** Every auth error has a stable `code` the front end can switch on. Messages are written by us, never by libraries. */
export const AuthErrors = {
  invalidCredentials: () =>
    new UnauthorizedException({ code: 'AUTH_INVALID_CREDENTIALS', message: 'Invalid credentials' }),
  tokenInvalid: () =>
    new UnauthorizedException({
      code: 'AUTH_TOKEN_INVALID',
      message: 'Session expired. Refresh or sign in again.',
    }),
  refreshInvalid: () =>
    new UnauthorizedException({ code: 'AUTH_REFRESH_INVALID', message: 'Please sign in again' }),
  forbidden: () => new ForbiddenException({ code: 'AUTH_FORBIDDEN', message: 'Your role cannot do this' }),
  twoFaAlreadyEnabled: () =>
    new ConflictException({ code: 'AUTH_2FA_ALREADY_ENABLED', message: 'Two-factor is already on' }),
  twoFaSetupRequired: () =>
    new BadRequestException({ code: 'AUTH_2FA_SETUP_REQUIRED', message: 'Start two-factor setup first' }),
  twoFaNotForRole: () =>
    new ForbiddenException({
      code: 'AUTH_2FA_NOT_FOR_ROLE',
      message: 'Two-factor is not used for your role. Sign in with your PIN on a registered device.',
    }),
  twoFaCodeInvalid: () =>
    new BadRequestException({ code: 'AUTH_2FA_CODE_INVALID', message: 'That code is not valid' }),
};
