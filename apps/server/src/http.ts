import type { ZodType, ZodTypeDef } from 'zod';

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new HttpError(400, 'bad_request', message, details);
export const unauthorized = (message = '请先登录') => new HttpError(401, 'unauthorized', message);
export const forbidden = (message = '没有权限') => new HttpError(403, 'forbidden', message);
export const notFound = (message = '没有找到') => new HttpError(404, 'not_found', message);
export const conflict = (message: string) => new HttpError(409, 'conflict', message);
export const gone = (message: string, code = 'session_closed') => new HttpError(410, code, message);
export const tooManyRequests = (message: string, details?: unknown) => new HttpError(429, 'too_many_requests', message, details);
export const badGateway = (message: string, code = 'navigation_failed') => new HttpError(502, code, message);

export function parse<T>(schema: ZodType<T, ZodTypeDef, unknown>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    throw badRequest(issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; '), issues);
  }
  return result.data;
}
