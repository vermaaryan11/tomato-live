/** One consistent error shape for every failure: { error: { code, message, details?, request_id } } */
export class AppError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}
export const badRequest = (code: string, msg: string, details?: unknown) => new AppError(400, code, msg, details);
export const unauthorized = (msg = 'Missing or invalid bearer token') => new AppError(401, 'UNAUTHORIZED', msg);
export const forbidden = (msg = 'You are not allowed to perform this action') => new AppError(403, 'FORBIDDEN', msg);
export const notFound = (what: string) => new AppError(404, `${what.toUpperCase().replace(/\s+/g, '_')}_NOT_FOUND`, `${what} not found`);
export const conflict = (code: string, msg: string, details?: unknown) => new AppError(409, code, msg, details);
export const unprocessable = (code: string, msg: string, details?: unknown) => new AppError(422, code, msg, details);
