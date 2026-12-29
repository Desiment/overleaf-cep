import OError from '@overleaf/o-error'

class GitNotLinkedError extends OError {
  constructor(projectId) {
    super('git server is not linked to project', { projectId })
  }
}

class AlreadyExistsError extends OError {}
class GitConflictError extends OError {}
class InvalidTokenError extends OError {}
class MissingTokenError extends InvalidTokenError {}
class TokenDecryptionError extends InvalidTokenError {}
class NotFoundError extends OError {}
class PermissionDeniedError extends OError {}
class RateLimitError extends OError {}
class ProviderRequestError extends OError {}

// Fixed diagnostic values only: never serialize provider errors, request headers,
// token data, or nested causes when reporting a connection/protection failure.
export function githubFailureReason(error) {
  if (error instanceof MissingTokenError) return 'token_missing'
  if (error instanceof TokenDecryptionError) return 'token_decryption_failed'
  if (error instanceof InvalidTokenError) return 'token_rejected'
  if (error instanceof RateLimitError) return 'rate_limited'
  if (error instanceof PermissionDeniedError) return 'permission_denied'
  if (error instanceof NotFoundError) return 'not_found'
  if (error instanceof ProviderRequestError) return 'provider_request_failed'
  return 'unknown'
}

export {
  AlreadyExistsError,
  GitNotLinkedError,
  GitConflictError,
  InvalidTokenError,
  MissingTokenError,
  TokenDecryptionError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ProviderRequestError,
}
