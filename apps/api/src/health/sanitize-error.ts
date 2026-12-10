const MAX_LENGTH = 200;

/** Coarse failure reasons published by the unauthenticated status endpoint. */
export type FailureReason =
  | 'timeout'
  | 'connection refused'
  | 'host not found'
  | 'authentication failed'
  | 'not connected'
  | 'unavailable'
  | 'unknown error';

function rawMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (!(error instanceof Error)) return '';
  let message = error.message;
  // Node's AggregateError (e.g. ECONNREFUSED on both ::1 and 127.0.0.1) has an empty message.
  if (!message && error instanceof AggregateError) {
    message = rawMessage(error.errors[0]);
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') message = `${code} ${message}`;
  return message || error.name;
}

/**
 * Maps a failure to a coarse reason. The public body must not reveal internal hosts, IPs,
 * user names or stack traces; the detail goes to the server log through {@link describeError}.
 */
export function sanitizeError(error: unknown): FailureReason {
  const message = rawMessage(error);
  if (!message) return 'unknown error';
  if (/timed? ?out|ETIMEDOUT/i.test(message)) return 'timeout';
  if (/ECONNREFUSED|refused/i.test(message)) return 'connection refused';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) return 'host not found';
  if (/auth|password|NOAUTH|WRONGPASS|not authori[sz]ed/i.test(message)) {
    return 'authentication failed';
  }
  if (/not connected|closed|ECONNRESET|EPIPE/i.test(message)) return 'not connected';
  return 'unavailable';
}

/** Single-line, credential-free detail of a failure, for server-side logs only. */
export function describeError(error: unknown): string {
  const cleaned = (rawMessage(error) || 'unknown error')
    // strip credentials embedded in URLs: scheme://user:pass@host
    .replace(/\/\/[^/\s@]*@/g, '//***@')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > MAX_LENGTH ? `${cleaned.slice(0, MAX_LENGTH - 3)}...` : cleaned;
}
