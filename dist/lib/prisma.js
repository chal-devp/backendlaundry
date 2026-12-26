import { PrismaClient, Prisma } from '@prisma/client';
const globalStore = globalThis;
const store = (globalStore.__laundrygoPrisma ||= {});
// Reuse one pool per Node process (including tsx watch reloads in development).
export const prisma = store.client ?? (store.client = new PrismaClient({ log: [] }));
function normalize(value) {
    if (value === null || value === undefined)
        return value;
    if (Array.isArray(value))
        return value.map(normalize);
    if (Prisma.Decimal.isDecimal(value))
        return value.toNumber();
    if (typeof value === 'bigint')
        return value.toString();
    if (value instanceof Date)
        return value;
    if (typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value))
            out[k] = normalize(v);
        return out;
    }
    return value;
}
if (!store.decimalMiddlewareAttached) {
    store.decimalMiddlewareAttached = true;
    prisma.$use(async (params, next) => normalize(await next(params)));
}
