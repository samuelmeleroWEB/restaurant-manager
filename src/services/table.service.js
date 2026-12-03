import { Types } from 'mongoose';
import Table from '../models/table.js';
import Order from '../models/order.js';
import TableOpening from '../models/tableOpening.js';
import User from '../models/User.js';
import { ACTIVE_ORDER_STATUSES } from '../constants/orderStatus.js';
import { referenceId } from '../utils/referenceId.js';

const activeStatuses = [
    ...ACTIVE_ORDER_STATUSES,
    'en cocina',
    'en preparacion'
];

export class TableOccupiedError extends Error {
    constructor() {
        super('La mesa ya tiene un pedido activo');
    }
}

export class TableInUseError extends Error {
    constructor() {
        super('La mesa tiene pedidos o aperturas en el historial');
    }
}

export class TableOperationError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const activeWaiters = { role: 'camarero', isActive: { $in: [true, null] } };
const event = (action, actor, table, references) => ({ action, actor, table, ...references, at: new Date() });
const missingTable = () => new TableOperationError(404, 'TABLE_NOT_FOUND', 'Mesa no encontrada');
const openingConflict = () => new TableOperationError(
    409, 'TABLE_OPENING_CONFLICT', 'La apertura ha cambiado. Actualiza el detalle de la mesa.'
);

function findActiveOrder(tableId, session) {
    return Order.collection.findOne({
        table: referenceId(new Types.ObjectId(tableId)),
        $or: [
            { status: { $in: activeStatuses } },
            { status: { $exists: false } },
            // Antes del historial, servir liberaba la mesa.
            { status: 'servido', 'statusHistory.to': 'servido' }
        ]
    }, { session, projection: { _id: 1 } });
}

export async function claimTable(tableId, session) {
    const table = await Table.findOneAndUpdate(
        { _id: tableId, status: { $ne: 'ocupada' }, activeOpening: null },
        { status: 'ocupada' },
        { session }
    );
    if (!table) {
        if (await Table.exists({ _id: tableId }).session(session)) throw new TableOccupiedError();
        return null;
    }
    if (await findActiveOrder(table._id, session)) throw new TableOccupiedError();
    return table;
}

export async function releaseTable(tableId, session) {
    if (!tableId) return;
    const opening = await Table.exists({ _id: tableId, activeOpening: { $ne: null } }).session(session);
    const status = opening || await findActiveOrder(tableId, session) ? 'ocupada' : 'libre';
    // Fuerza una escritura incluso si hay otro pedido legado y la mesa sigue ocupada.
    await Table.updateOne({ _id: tableId }, { $set: { status }, $inc: { __v: 1 } }, { session });
}

async function startOpening(tableId, actor, session) {
    if (!(await claimTable(tableId, session))) return null;
    const opening = await new TableOpening({
        table: tableId,
        history: [event('open', actor, tableId)]
    }).save({ session });
    await Table.updateOne({ _id: tableId }, { activeOpening: opening._id }, { session });
    return opening;
}

export async function attachOrderToOpening(tableId, orderId, actor, session, expectedOpening) {
    const table = await Table.findById(tableId).select('activeOpening').session(session);
    if (expectedOpening && !table?.activeOpening?.equals(expectedOpening)) throw openingConflict();
    if (!table) return null;
    const opening = table.activeOpening
        ? await TableOpening.findOne({ _id: table.activeOpening, table: tableId, releasedAt: null }).session(session)
        : await startOpening(tableId, actor, session);
    if (!opening && expectedOpening) throw openingConflict();
    if (!opening || opening.order) throw new TableOccupiedError();
    opening.order = orderId;
    opening.history.push(event('order', actor, tableId, { order: orderId }));
    await opening.save({ session });
    return opening._id;
}

export async function openTable(id, actor) {
    return Table.db.transaction(async (session) => {
        if (!(await startOpening(id, actor, session))) throw missingTable();
        return getTable(id, session);
    });
}

export const getWaiters = () => User.find(activeWaiters).select('email').sort({ email: 1 });

async function updateOpening(id, openingId, update) {
    return Table.db.transaction(async (session) => {
        const table = await Table.findById(id).session(session);
        if (!table) throw missingTable();
        if (!table.activeOpening?.equals(openingId)) throw openingConflict();
        const opening = await TableOpening.findOne({
            _id: openingId, table: id, releasedAt: null
        }).session(session);
        if (!opening) throw openingConflict();
        const resultId = await update(opening, session);
        await opening.save({ session });
        return getTable(resultId ?? id, session);
    });
}

export const assignOpening = (id, openingId, waiterId, actor) => updateOpening(id, openingId, async (opening, session) => {
    // Serializa la asignación frente a cambios de rol o desactivación.
    const waiter = await User.findOneAndUpdate(
        { ...activeWaiters, _id: waiterId }, { $inc: { __v: 1 } }, { session, timestamps: false }
    );
    if (!waiter) {
        throw new TableOperationError(400, 'INVALID_WAITER', 'Selecciona un camarero activo');
    }
    opening.waiter = waiter._id;
    opening.history.push(event('assign', actor, id, { waiter: waiter._id }));
});

export const transferOpening = (id, openingId, destination, actor) => updateOpening(id, openingId, async (opening, session) => {
    if (!(await claimTable(destination, session))) throw missingTable();
    if (opening.order) {
        const { matchedCount } = await Order.updateOne(
            { _id: opening.order, opening: openingId, table: id }, { table: destination }, { session }
        );
        if (!matchedCount) throw openingConflict();
    }
    await Table.updateOne({ _id: destination }, { activeOpening: opening._id }, { session });
    await clearOpening(id, session);
    opening.table = destination;
    opening.history.push(event('transfer', actor, destination));
    return destination;
});

async function clearOpening(id, session) {
    await Table.updateOne({ _id: id }, { $unset: { activeOpening: 1 } }, { session });
    await releaseTable(id, session);
}

export async function releaseOrderOpening(order, actor, session, at, cancelled = false) {
    const tableId = order.table;
    if (!order.opening) {
        await releaseTable(tableId, session);
        return;
    }

    const opening = await TableOpening.findOne({
        _id: order.opening, table: tableId, order: order._id, releasedAt: null
    }).session(session);
    if (!opening || !await Table.exists({ _id: tableId, activeOpening: opening._id }).session(session)) {
        throw openingConflict();
    }

    if (cancelled) {
        opening.order = undefined;
        opening.history.push(event('cancel', actor, tableId, { order: order._id, at }));
    }
    opening.releasedAt = at;
    opening.history.push({ ...event('release', actor, tableId, cancelled ? {} : { order: order._id }), at });
    await opening.save({ session });
    await clearOpening(tableId, session);
}

export const releaseOpening = (id, openingId, actor) => updateOpening(id, openingId, async (opening, session) => {
    if (opening.order || await findActiveOrder(opening.table, session)) {
        throw new TableOperationError(409, 'TABLE_NOT_EMPTY', 'Solo se puede liberar una apertura sin pedido');
    }
    opening.releasedAt = new Date();
    opening.history.push(event('release', actor, id));
    await clearOpening(id, session);
});

export const createTable = ({ number, capacity, zone }) => {
    return Table.create({ number, capacity, zone });
};

export const getTables = async () => {
    return await Table.find().select('-activeOpening').sort({ number: 1 });
};
export const getTable = async (id, session) => {
    const table = await Table.findById(id).session(session ?? null).populate({
        path: 'activeOpening',
        select: 'order waiter',
        populate: { path: 'waiter', select: 'email' }
    });
    if (!table) return null;
    const { activeOpening, ...details } = table.toJSON();
    return activeOpening ? { ...details, opening: activeOpening } : details;
};

export const updateTable = (id, { number, capacity, zone }) => {
    return Table.findByIdAndUpdate(id, { $set: { number, capacity, zone } }, {
        new: true,
        runValidators: true
    }).select('-activeOpening');
};

export const deleteTable = async (id) => {
    return Table.db.transaction(async (session) => {
        const table = await Table.findOneAndDelete(
            { _id: id, status: { $ne: 'ocupada' }, activeOpening: null }, { session }
        );
        if (table) {
            if (await findActiveOrder(table._id, session)) throw new TableOccupiedError();
            if (await Order.collection.findOne(
                { table: referenceId(table._id) }, { session, projection: { _id: 1 } }
            ) || await TableOpening.exists({ 'history.table': table._id }).session(session)) {
                throw new TableInUseError();
            }
        } else if (await Table.exists({ _id: id }).session(session)) {
            throw new TableOccupiedError();
        }
        return table;
    });
};
