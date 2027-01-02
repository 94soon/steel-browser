export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    /** For the log only. */
    readonly reason?: string,
  ) {
    super(message);
  }
}

export const notFound = () => new ApiError(404, "session_not_found", "Session not found.");

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
