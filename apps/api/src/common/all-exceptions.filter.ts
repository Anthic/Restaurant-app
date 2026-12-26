import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

export interface ApiError {
  status: number;
  code: string;
  message: string;
  details?: unknown;
  retryAfter?: number;
  event?: string; // goes to logs only, for alerting
}

const DEFAULT_CODE: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
  503: 'SERVICE_UNAVAILABLE',
};
const DEFAULT_MESSAGE: Record<number, string> = {
  400: 'Bad request',
  401: 'Authentication required',
  403: 'You do not have permission',
  404: 'Not found',
  409: 'Conflict',
  413: 'Request too large',
  415: 'Unsupported content type',
  429: 'Too many requests, slow down',
  503: 'Service temporarily unavailable, please retry',
};
const GENERIC_500 = 'Something went wrong on our side';

const codeFor = (s: number) => DEFAULT_CODE[s] ?? (s >= 500 ? 'INTERNAL' : 'BAD_REQUEST');
const messageFor = (s: number) => DEFAULT_MESSAGE[s] ?? (s >= 500 ? GENERIC_500 : 'Bad request');

// ---- database errors -------------------------------------------------------

interface DbLike {
  code?: string;
  message?: string;
  constraint?: string;
  table?: string;
  cause?: unknown;
}

const NETWORK = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);
// 57P01 admin shutdown, 57P02 crash, 57P03 starting up, 53xxx = out of disk/memory/connections
const SQLSTATE_DOWN = new Set(['57P01', '57P02', '57P03', '53100', '53200', '53300']);
const POOL_MSG =
  /timeout exceeded when trying to connect|Connection terminated|Cannot use a pool after calling end|too many clients/i;

/** Drizzle wraps the real pg error in `.cause`. Walk down to it. */
function dbCause(err: unknown): DbLike | null {
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur && typeof cur === 'object'; i++) {
    const e = cur as DbLike;
    if (typeof e.code === 'string' || POOL_MSG.test(e.message ?? '')) return e;
    cur = e.cause;
  }
  return null;
}

function classifyDb(c: DbLike | null): ApiError | null {
  if (!c) return null;
  const code = c.code ?? '';
  if (
    NETWORK.has(code) ||
    code.startsWith('08') ||
    SQLSTATE_DOWN.has(code) ||
    (!c.code && POOL_MSG.test(c.message ?? ''))
  ) {
    return {
      status: 503,
      code: 'DB_UNAVAILABLE',
      message: DEFAULT_MESSAGE[503]!,
      retryAfter: 5,
      event: 'db_unavailable',
    };
  }
  switch (code) {
    case '57014': // statement_timeout
      return {
        status: 503,
        code: 'DB_TIMEOUT',
        message: DEFAULT_MESSAGE[503]!,
        retryAfter: 2,
        event: 'db_timeout',
      };
    case '23505':
      return { status: 409, code: 'ALREADY_EXISTS', message: 'This already exists' };
    case '23503':
      return { status: 409, code: 'RELATED_RECORD', message: 'Related record is missing or still in use' };
    case '23514':
      return { status: 400, code: 'INVALID_DATA', message: 'Some values are not allowed' };
    case '22P02':
      return { status: 400, code: 'INVALID_ID', message: 'Invalid identifier' };
    // Row-Level Security refused a write: a bug or an attack. Answer like "not found", and alert.
    case '42501':
      return { status: 404, code: 'NOT_FOUND', message: DEFAULT_MESSAGE[404]!, event: 'rls_violation' };
    default:
      return null;
  }
}

// ---- main ------------------------------------------------------------------

export function normalise(err: unknown): ApiError {
  if (err instanceof HttpException) {
    const status = err.getStatus();
    const body = err.getResponse();
    const o = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    // A message reaches the client ONLY if we wrote it ourselves (it carries a `code`).
    // Framework messages like "Cannot GET /<anything the user typed>" are replaced.
    const authored = typeof o.code === 'string' && status < 500;
    return {
      status,
      code: typeof o.code === 'string' ? o.code : codeFor(status),
      message: authored && typeof o.message === 'string' ? o.message : messageFor(status),
      details: authored ? o.details : undefined,
      retryAfter:
        status === 503 ? 5 : status === 429 && typeof o.retryAfter === 'number' ? o.retryAfter : undefined,
    };
  }

  // Fastify's own errors (bad JSON, body too large, rate limit) carry statusCode.
  const sc = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof sc === 'number' && sc >= 400 && sc < 500) {
    return { status: sc, code: codeFor(sc), message: messageFor(sc) };
  }

  return classifyDb(dbCause(err)) ?? { status: 500, code: 'INTERNAL', message: GENERIC_500 };
}

/**
 * What we are allowed to log. Drizzle puts the SQL *and its parameters* (emails, hashes)
 * into its error message, so for database errors we log only the Postgres code/constraint/table.
 */
function describe(err: unknown, withStack: boolean) {
  const c = dbCause(err);
  if (c) return { db: { code: c.code, constraint: c.constraint, table: c.table, message: c.message } };
  if (err instanceof Error) {
    return err.name === 'DrizzleQueryError'
      ? { name: err.name }
      : { name: err.name, message: err.message, ...(withStack ? { stack: err.stack } : {}) };
  }
  return { thrown: typeof err };
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const req = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    const e = normalise(err);

    const fields = { code: e.code, status: e.status, event: e.event, ...describe(err, e.status >= 500) };
    if (e.status >= 500 || e.event === 'rls_violation') req.log.error(fields, 'request failed');
    else if (e.status === 401 || e.status === 403 || e.status === 429)
      req.log.warn(fields, 'request rejected');
    else req.log.info(fields, 'request refused');

    if (e.retryAfter) reply.header('Retry-After', String(e.retryAfter));
    void reply.status(e.status).send({
      error: { code: e.code, message: e.message, details: e.details, requestId: req.id },
    });
  }
}
