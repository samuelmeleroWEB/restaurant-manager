import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { CLOSED_ORDER_STATUS } from '../constants/orderStatus.js';
import { roles } from '../constants/permissions.js';
import User from '../models/User.js';
import Category from '../models/category.js';
import Order from '../models/order.js';
import Product from '../models/product.js';
import Table from '../models/table.js';
import TableOpening from '../models/tableOpening.js';
import { readRestaurantSettings } from '../services/restaurantSettings.service.js';
import { toMinorUnits } from '../utils/money.js';
import { localDate } from '../utils/restaurantTime.js';

const fixtureId = 'synthetic-restaurant-v1';

async function createOrders(session, { camarero, cocina }, products) {
    const { settings: { currency, timeZone } } = await readRestaurantSettings(session);
    const now = Date.now();
    const scenarios = ['pendiente', 'cocinando', 'listo', CLOSED_ORDER_STATUS];
    for (const [index, status] of scenarios.entries()) {
        const closed = status === CLOSED_ORDER_STATUS;
        const tableId = new Types.ObjectId();
        const orderId = new Types.ObjectId();
        const openingId = new Types.ObjectId();
        const minutesAgo = minutes => new Date(now - minutes * 60_000);
        const openedAt = minutesAgo(25);
        const createdAt = minutesAgo(24);
        const cookingAt = minutesAgo(20);
        const readyAt = minutesAgo(15);
        const servedAt = minutesAgo(10);
        const paidAt = minutesAgo(0);
        const preparationHistory = [];
        if (index >= 1) preparationHistory.push({ from: 'pendiente', to: 'cocinando', actor: cocina, at: cookingAt });
        if (index >= 2) preparationHistory.push({ from: 'cocinando', to: 'listo', actor: cocina, at: readyAt });
        const statusHistory = [...preparationHistory];
        if (closed) statusHistory.push(
            { from: 'listo', to: 'servido', actor: camarero, at: servedAt },
            { from: 'servido', to: CLOSED_ORDER_STATUS, actor: camarero, at: paidAt },
        );

        const items = products.map(({ _id, name, price }, itemIndex) => {
            const quantity = itemIndex + 1;
            const unitPriceMinor = toMinorUnits(price);
            return {
                product: _id, productName: name, quantity, unitPriceMinor,
                lineTotalMinor: quantity * unitPriceMinor,
                preparationStatus: closed ? 'listo' : status, preparationHistory,
            };
        });
        const totalMinor = items.reduce((total, item) => total + item.lineTotalMinor, 0);
        if (!Number.isSafeInteger(totalMinor) || totalMinor <= 0) throw new Error();
        const order = new Order({
            _id: orderId, opening: openingId, table: tableId, user: camarero, items, status,
            statusHistory, currency, timeZone, totalMinor, total: totalMinor / 100, createdAt,
            createdLocalDate: localDate(createdAt, timeZone),
        });

        const openingEvent = (action, at, refs = {}) => ({ action, at, actor: camarero, table: tableId, ...refs });
        const history = [
            openingEvent('open', openedAt),
            openingEvent('assign', openedAt, { waiter: camarero }),
            openingEvent('order', createdAt, { order: orderId }),
        ];
        if (closed) {
            const record = { at: paidAt, actor: camarero, amountMinor: totalMinor, currency };
            order.payment = { ...record, method: 'cash', idempotencyKey: randomUUID(), accountRevision: 0 };
            order.sale = { ...record, payment: order.payment._id, table: tableId, timeZone, localDate: localDate(paidAt, timeZone) };
            history.push(openingEvent('release', paidAt, { order: orderId }));
        }

        await new Table({
            _id: tableId, number: 901 + index, capacity: 4, zone: 'Zona sintética',
            status: closed ? 'libre' : 'ocupada', activeOpening: closed ? undefined : openingId,
        }).save({ session });
        await new TableOpening({
            _id: openingId, table: tableId, waiter: camarero, order: orderId,
            createdAt: openedAt, history, releasedAt: closed ? paidAt : undefined,
        }).save({ session });
        await order.save({ session });
    }
}

export async function seedFixtures(connection, passwords) {
    const seeds = connection.db.collection('fixtureSeeds');
    const identity = { _id: fixtureId };
    try {
        return await connection.transaction(async session => {
            if (await seeds.findOne(identity, { session })) return false;
            await seeds.insertOne({ ...identity, appliedAt: new Date() }, { session });

            const users = {};
            for (const role of roles) {
                const user = await new User({
                    email: `fixture-${role}@example.test`, role, password: passwords[role],
                    preferences: { displayName: `Demo ${role}` },
                }).save({ session });
                users[role] = user._id;
            }
            const starters = await new Category({ name: 'entrantes de demostración' }).save({ session });
            const mains = await new Category({ name: 'principales de demostración' }).save({ session });
            const soup = await new Product({
                name: 'Crema de calabaza (demo)', price: 5.5, category: starters._id,
                description: 'Crema de calabaza asada', allergens: ['leche'],
            }).save({ session });
            const rice = await new Product({
                name: 'Arroz de verduras (demo)', price: 12.75, category: mains._id,
                description: 'Arroz con verduras de temporada',
            }).save({ session });
            await createOrders(session, users, [soup, rice]);
            return true;
        });
    } catch (error) {
        if (error.code === 11000 && await seeds.findOne(identity)) return false;
        throw error;
    }
}
