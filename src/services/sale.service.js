import Order, { PAYMENT_METHODS } from '../models/order.js';
import { DEFAULT_TIME_ZONE, localDateFilter } from '../utils/restaurantTime.js';

export const salesTimeZone = DEFAULT_TIME_ZONE;
const pageSize = 10;

export class SaleQueryError extends Error {}

export function parseSaleQuery(query, paginated) {
    const { from, to, method, page = '1' } = query;
    const allowed = paginated ? ['from', 'to', 'method', 'page'] : ['from', 'to', 'method'];
    if (Object.keys(query).some(key => !allowed.includes(key)) ||
        typeof page !== 'string' || !/^[1-9]\d{0,8}$/.test(page) ||
        (method !== undefined && !PAYMENT_METHODS.includes(method))) {
        throw new SaleQueryError('Los filtros de ventas no son válidos');
    }
    const filter = { 'sale.at': { $type: 'date' } };
    if (from !== undefined || to !== undefined) {
        Object.assign(filter, localDateFilter(from, to, 'sale.localDate', 'sale.at', SaleQueryError));
    }
    if (method) filter['payment.method'] = method;
    return { filter, page: Number(page) };
}

function salesQuery(filter) {
    return Order.aggregate([
        { $match: filter },
        { $sort: { 'sale.at': -1, _id: -1 } },
        {
            $project: {
                _id: '$sale._id',
                order: '$_id',
                payment: '$sale.payment',
                table: '$sale.table',
                actor: '$sale.actor',
                at: '$sale.at',
                method: '$payment.method',
                amountMinor: '$sale.amountMinor',
                currency: '$sale.currency',
                timeZone: '$sale.timeZone',
                localDate: '$sale.localDate',
            },
        },
    ]);
}

export async function listSales({ filter, page }) {
    const sales = await salesQuery(filter).skip((page - 1) * pageSize).limit(pageSize + 1);
    const hasNext = sales.length > pageSize;
    if (hasNext) sales.pop();
    return { sales, page, pageSize, hasNext, timeZone: salesTimeZone };
}

export const salesCursor = (filter) => salesQuery(filter).cursor();
