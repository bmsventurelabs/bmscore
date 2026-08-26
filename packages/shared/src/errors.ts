/**
 * Application error hierarchy.
 *
 * Every error carries an HTTP status and a stable machine-readable `code` so the
 * API layer can translate it without re-deriving intent from the message.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, statusCode: number, code: string, details?: unknown) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Error.captureStackTrace?.(this, new.target);
  }
}

export class BadRequestError extends AppError {
  constructor(message = 'Bad request', details?: unknown) {
    super(message, 400, 'bad_request', details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required', details?: unknown) {
    super(message, 401, 'unauthorized', details);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden', details?: unknown) {
    super(message, 403, 'forbidden', details);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Not found', details?: unknown) {
    super(message, 404, 'not_found', details);
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Conflict', details?: unknown) {
    super(message, 409, 'conflict', details);
  }
}

/**
 * Raised whenever a caller attempts to resolve or reach tenant infrastructure they
 * do not hold a membership for.
 *
 * This is the enforcement point for the launch-blocking rules in plan.md §54:
 * "Tenant A cannot resolve Tenant B runtime" and "Browser organisation ID is never
 * trusted by itself". The message is deliberately generic — it must never disclose
 * whether the organisation exists, only that this caller cannot have it.
 */
export class TenantAccessDeniedError extends AppError {
  constructor(details?: unknown) {
    super('Organisation not found or access denied', 403, 'tenant_access_denied', details);
  }
}

/** The tenant exists and the caller is a member, but its data plane is not usable yet. */
export class TenantNotReadyError extends AppError {
  constructor(status: string, details?: unknown) {
    super(`Tenant is not ready (status: ${status})`, 409, 'tenant_not_ready', details);
  }
}

/**
 * A plan's cap on some countable resource has been reached.
 *
 * 403 rather than 402: the caller is authenticated and is a member, they simply may not
 * have more of this. It carries its own `code` rather than reusing `forbidden` because
 * "you are not allowed to do this" and "you are not allowed *any more of these*" want
 * different things from a UI — the second one has an upgrade button. The error handler
 * needs no change either way; it reads `statusCode` and `code` off any `AppError`.
 *
 * The numbers travel in `details` because a message saying "upgrade" is useless without
 * them.
 */
export class PlanLimitExceededError extends AppError {
  constructor(resource: string, limit: number, current: number, planKey: string) {
    super(
      `Your ${planKey} plan allows ${String(limit)} ${resource}. Upgrade to add more.`,
      403,
      'plan_limit_exceeded',
      { resource, limit, current, planKey },
    );
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = 'Service unavailable', details?: unknown) {
    super(message, 503, 'service_unavailable', details);
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
