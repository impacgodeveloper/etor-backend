// Export errors. `message` is ALWAYS safe to show to the user and to store in export_jobs.error_message
// (no SQL, no paths, no connection details). The raw cause is only logged on the server.
export class ExportError extends Error {
  constructor(code, message, { retryable = false, status = 500, cause } = {}) {
    super(message);
    this.name = "ExportError";
    this.code = code;
    this.retryable = retryable;
    this.status = status;
    this.cause = cause;
  }
}

export const GENERIC_FAILURE = "The export could not be completed. Please try again.";

// Turn any thrown value into a safe { code, message, retryable }.
export const toSafeError = (err) => {
  if (err instanceof ExportError) return { code: err.code, message: err.message, retryable: err.retryable };
  // pg connection-level problems are worth retrying; everything else unexpected is retried once by BullMQ too
  const code = err?.code;
  if (typeof code === "string" && /^(08|53|57P0)/.test(code)) {
    return { code: "DATABASE_UNAVAILABLE", message: "The database was temporarily unavailable.", retryable: true };
  }
  if (code === "57014") return { code: "QUERY_TIMEOUT", message: "The export query took too long.", retryable: true };
  if (code === "ENOSPC") return { code: "INSUFFICIENT_STORAGE", message: "Not enough storage space to create the file.", retryable: false };
  return { code: "EXPORT_FAILED", message: GENERIC_FAILURE, retryable: true };
};
