import { AppError } from '../lib/errors.js';
export const validateBody = (schema) => (req, _res, next) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success)
        return next(parsed.error);
    req.body = parsed.data;
    next();
};
export function pageParams(query) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    return { page, limit, skip: (page - 1) * limit };
}
export function paramString(value) {
    if (typeof value !== 'string' || !value)
        throw new AppError(400, 'INVALID_PARAMETER', 'Missing route parameter');
    return value;
}
