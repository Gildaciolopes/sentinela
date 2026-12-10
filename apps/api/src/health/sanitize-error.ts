const MAX_LENGTH = 200;

/** Short, single-line, credential-free description of a failure for the public status body. */
export function sanitizeError(error: unknown): string {
  let message = '';
  if (error instanceof Error) {
    message = error.message;
    // Node's AggregateError (e.g. ECONNREFUSED on both ::1 and 127.0.0.1) has an empty message.
    if (!message && error instanceof AggregateError) {
      const first: unknown = error.errors[0];
      if (first instanceof Error) message = first.message;
    }
    if (!message) {
      const code = (error as { code?: unknown }).code;
      message = typeof code === 'string' ? code : error.name;
    }
  } else if (typeof error === 'string') {
    message = error;
  }
  const cleaned = (message || 'unknown error')
    // strip credentials embedded in URLs: scheme://user:pass@host
    .replace(/\/\/[^/\s@]*@/g, '//***@')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > MAX_LENGTH ? `${cleaned.slice(0, MAX_LENGTH - 3)}...` : cleaned;
}
