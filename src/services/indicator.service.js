import { CANCELLED_ORDER_STATUS, CLOSED_ORDER_STATUS } from '../constants/orderStatus.js';
import Order from '../models/order.js';
import Table from '../models/table.js';
import { SUPPORTED_CURRENCIES } from '../utils/money.js';
import { localDate, localDateFilter } from '../utils/restaurantTime.js';
import { parseSaleQuery, SaleQueryError, salesTimeZone } from './sale.service.js';
import { readRestaurantSettings } from './restaurantSettings.service.js';

const seriesDays = 7;
const rankingLimit = 5;
const minorAmountSum = { $sum: { $toDecimal: { $toLong: '$sale.amountMinor' } } };

function recentDates(date) {
    const day = new Date(date + 'T00:00:00Z');
    day.setUTCDate(day.getUTCDate() - seriesDays + 1);
    return Array.from({ length: seriesDays }, () => {
        const label = day.toISOString().slice(0, 10);
        day.setUTCDate(day.getUTCDate() + 1);
        return label;
    });
}

function readRecentSales(filter) {
    return Order.aggregate([
        { $match: { ...filter, status: CLOSED_ORDER_STATUS, 'sale.currency': { $in: SUPPORTED_CURRENCIES } } },
        { $project: { sale: 1, 'items.product': 1,
            'items.productName': 1, 'items.quantity': 1 } },
        { $facet: {
            daily: [
                { $group: {
                    _id: {
                        date: { $ifNull: ['$sale.localDate', {
                            $dateToString: { date: '$sale.at', format: '%Y-%m-%d', timezone: salesTimeZone },
                        }] },
                        currency: '$sale.currency',
                    },
                    count: { $sum: 1 },
                    amountMinor: minorAmountSum,
                } },
            ],
            ranking: [
                { $unwind: { path: '$items', includeArrayIndex: 'line' } },
                { $match: {
                    'items.product': { $type: 'objectId' },
                    'items.productName': { $type: 'string', $regex: /\S/ },
                    'items.quantity': { $type: 'number', $gte: 1, $lte: Number.MAX_SAFE_INTEGER },
                } },
                { $match: { $expr: { $eq: ['$items.quantity', { $trunc: '$items.quantity' }] } } },
                { $group: {
                    _id: '$items.product',
                    quantity: { $sum: { $toDecimal: { $toLong: '$items.quantity' } } },
                    snapshot: { $top: {
                        sortBy: { 'sale.at': -1, _id: -1, line: 1 },
                        output: '$items.productName',
                    } },
                } },
                { $sort: { quantity: -1, _id: 1 } },
                { $limit: rankingLimit },
            ],
        } },
    ]);
}

export async function readIndicators(now = new Date()) {
    const { settings } = await readRestaurantSettings();
    const date = localDate(now, settings.timeZone);
    const dates = recentDates(date);
    const { filter: period } = parseSaleQuery({ from: dates[0], to: date });
    const todayOrders = localDateFilter(date, date, 'createdLocalDate', 'createdAt', SaleQueryError);
    const [[recent], [orders], [tables]] = await Promise.all([
        readRecentSales(period),
        Order.aggregate([
            { $match: todayOrders },
            { $group: {
                _id: null,
                total: { $sum: 1 },
                cancelled: { $sum: { $cond: [{ $eq: ['$status', CANCELLED_ORDER_STATUS] }, 1, 0] } },
            } },
        ]),
        Table.aggregate([
            { $group: {
                _id: null,
                total: { $sum: 1 },
                occupied: { $sum: { $cond: [{ $eq: ['$status', 'ocupada'] }, 1, 0] } },
            } },
        ]),
    ]);

    const currencies = [...new Set(recent.daily.map(row => row._id.currency))].sort();
    const currency = currencies.length <= 1 ? currencies[0] ?? settings.currency : null;
    const daily = new Map();
    for (const row of recent.daily) {
        const { date, currency } = row._id;
        const totals = daily.get(date) ?? new Map();
        totals.set(currency, { currency, count: row.count, amountMinor: row.amountMinor.toString() });
        daily.set(date, totals);
    }
    const series = dates.map(date => {
        const totals = daily.get(date);
        if (currency) {
            const row = totals?.get(currency);
            return { date, count: row?.count ?? 0, amountMinor: row?.amountMinor ?? '0' };
        }
        const amounts = currencies.map(code => totals?.get(code)).filter(Boolean);
        return { date, count: amounts.reduce((sum, row) => sum + row.count, 0), totals: amounts };
    });
    const { count, amountMinor, totals } = series.at(-1);
    const cancelled = orders?.cancelled ?? 0;
    return {
        date,
        timeZone: settings.timeZone,
        sales: {
            count,
            ...(currency ? { currency, amountMinor } : { totals }),
            series,
            topProducts: recent.ranking.map(row => ({
                productId: row._id.toString(),
                name: row.snapshot,
                quantity: row.quantity.toString(),
            })),
        },
        orders: { count: (orders?.total ?? 0) - cancelled, cancelled },
        occupancy: { occupied: tables?.occupied ?? 0, total: tables?.total ?? 0 },
    };
}
