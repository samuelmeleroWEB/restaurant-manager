import { createHash } from 'node:crypto';
import Order, { MAX_CANCELLATION_REASON_LENGTH, MAX_ORDER_NOTES_LENGTH, PAYMENT_METHODS } from '../models/order.js';
import Product from '../models/product.js';
import Table from '../models/table.js';
import TableOpening from '../models/tableOpening.js';
import { ORDER_CURRENCY, SUPPORTED_CURRENCIES, toMinorUnits } from '../utils/money.js';
import { DEFAULT_TIME_ZONE, localDate, localDateFilter } from '../utils/restaurantTime.js';
import { readRestaurantSettings } from './restaurantSettings.service.js';
import { isObjectIdOrHexString, Types } from 'mongoose';
import { attachOrderToOpening, releaseOrderOpening } from './table.service.js';
import { ACTIVE_ORDER_STATUSES, CANCELLED_ORDER_STATUS, CLOSED_ORDER_STATUS, LINE_PREPARATION_TRANSITIONS, ORDER_STATUS } from '../constants/orderStatus.js';

export class OrderInputError extends Error {}

export class OrderEditError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

export class ProductUnavailableError extends Error {
    constructor() {
        super('El plato seleccionado no está disponible');
    }
}

const pendingStatus = { $or: [{ status: 'pendiente' }, { status: { $exists: false } }] };
export const activeOrderFilter = { status: { $nin: ['servido', CANCELLED_ORDER_STATUS, CLOSED_ORDER_STATUS] } };
export const kitchenOrderFilter = {
    $and: [
        { $or: [...pendingStatus.$or, { status: 'cocinando' }] },
        { items: { $elemMatch: { requiresKitchen: { $ne: false } } } }
    ]
};

export const getReadyOrders = async () => (await Order.find({
    $or: [
        { status: 'listo' },
        { status: { $in: ['pendiente', 'cocinando'] }, items: {
            $elemMatch: { requiresKitchen: false, preparationStatus: 'listo', servedAt: null }
        } }
    ]
}).select('table status createdAt items._id items.quantity items.requiresKitchen items.preparationStatus items.servedAt')
    .sort({ createdAt: 1, _id: 1 }).populate('table', 'number').lean()).map(({ items = [], ...order }) => ({
    ...order,
    items: items.map(({ quantity }) => ({ quantity })),
    ...(order.status !== 'listo' && {
        readyLineIds: items.filter(item => item.requiresKitchen === false &&
            item.preparationStatus === 'listo' && !item.servedAt).map(item => item._id)
    })
}));

function calculateAccount(order) {
    if (order.status === CANCELLED_ORDER_STATUS) {
        return { currency: order.currency ?? ORDER_CURRENCY, lines: [], totalMinor: 0 };
    }

    const unavailable = () => new OrderEditError(409, 'ORDER_ACCOUNT_UNAVAILABLE',
        'El pedido no tiene un desglose histórico completo para generar la cuenta.');
    if (!SUPPORTED_CURRENCIES.includes(order.currency) || !order.items?.length) throw unavailable();

    let totalMinor = 0;
    const lines = order.items.map((item) => {
        const { productName, quantity, unitPriceMinor, lineTotalMinor } = item ?? {};
        if (typeof productName !== 'string' || !productName.trim() ||
            !Number.isSafeInteger(quantity) || quantity < 1 ||
            !Number.isSafeInteger(unitPriceMinor) || unitPriceMinor < 0 ||
            !Number.isSafeInteger(lineTotalMinor) || lineTotalMinor !== quantity * unitPriceMinor) {
            throw unavailable();
        }
        totalMinor += lineTotalMinor;
        if (!Number.isSafeInteger(totalMinor)) throw unavailable();
        return { productName, quantity, unitPriceMinor, lineTotalMinor };
    });
    return { currency: order.currency, lines, totalMinor };
}

function paymentDetails(order) {
    if (!order.payment) return null;
    const { _id, method, amountMinor, currency, actor, at } = order.payment;
    return { _id, order: order._id, method, amountMinor, currency, actor, at };
}

function saleDetails(order) {
    if (!order.sale) return null;
    const { _id, payment, table, amountMinor, currency, actor, at, timeZone, localDate } = order.sale;
    return { _id, order: order._id, payment, table, amountMinor, currency, actor, at, timeZone, localDate };
}

async function hasOccupiedTable(order, session) {
    if (!order.table || ![...ACTIVE_ORDER_STATUSES, 'servido'].includes(order.status ?? 'pendiente')) return false;
    if (!order.opening && order.status === 'servido' &&
        !order.statusHistory?.some(event => event.to === 'servido')) return false;
    const table = await Table.exists({
        _id: order.table, status: 'ocupada', activeOpening: order.opening ?? null
    }).session(session);
    return Boolean(table && (!order.opening || await TableOpening.exists({
        _id: order.opening, table: order.table, order: order._id, releasedAt: null
    }).session(session)));
}

const awaitsDirectService = order => ACTIVE_ORDER_STATUSES.includes(order.status) &&
    order.items.some(item => item.requiresKitchen === false && !item.servedAt);

export async function getOrderAccount(orderId) {
    const order = await Order.findById(orderId).select('+payment +sale -editHistory').lean();
    if (!order) return null;
    const account = calculateAccount(order);
    const awaitingDirectService = !order.payment && awaitsDirectService(order);
    return {
        ...account,
        revision: order.editRevision ?? 0,
        canRegisterPayment: !order.payment && !awaitingDirectService && account.totalMinor > 0 &&
            await hasOccupiedTable(order, null),
        ...(awaitingDirectService && { awaitingDirectService }),
        canFinalizePayment: Boolean(order.payment && !order.sale && await hasOccupiedTable(order, null)),
        payment: paymentDetails(order),
        sale: saleDetails(order)
    };
}

export function validatePayment(body) {
    if (body && Object.keys(body).length === 1 && isObjectIdOrHexString(body.paymentId)) {
        return { paymentId: body.paymentId };
    }
    const { method, idempotencyKey, accountRevision } = body ?? {};
    if (!body || Object.keys(body).some(key => !['method', 'idempotencyKey', 'accountRevision'].includes(key)) ||
        !PAYMENT_METHODS.includes(method) || typeof idempotencyKey !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey) ||
        !Number.isSafeInteger(accountRevision) || accountRevision < 0) {
        throw new OrderInputError('Envía únicamente el medio de cobro, la clave de idempotencia y la revisión de la cuenta.');
    }
    return { method, idempotencyKey: idempotencyKey.toLowerCase(), accountRevision };
}

const alreadyPaid = () => new OrderEditError(409, 'ORDER_ALREADY_PAID', 'El pedido ya tiene un cobro registrado.');
const notPayable = () => new OrderEditError(409, 'ORDER_NOT_PAYABLE',
    'El pedido no tiene un importe cobrable en una mesa ocupada.');

export async function registerPayment(id, actor, input) {
    return Order.db.transaction(async (session) => {
        const order = await Order.findById(id).select('+payment +sale').session(session);
        if (!order) throw new OrderEditError(404, 'ORDER_NOT_FOUND', 'Pedido no encontrado');
        if (order.status === CANCELLED_ORDER_STATUS) throw notPayable();
        if (input.paymentId) {
            if (!order.payment?._id.equals(input.paymentId)) {
                throw new OrderEditError(409, 'PAYMENT_NOT_FOUND', 'El cobro indicado no corresponde a este pedido.');
            }
        } else if (order.payment) {
            if (order.payment.idempotencyKey !== input.idempotencyKey) throw alreadyPaid();
            if (!order.payment.actor.equals(actor) || order.payment.method !== input.method ||
                order.payment.accountRevision !== input.accountRevision) {
                throw new OrderEditError(409, 'PAYMENT_KEY_CONFLICT', 'La clave ya corresponde a otra solicitud de cobro.');
            }
        }
        if (order.sale) return { created: false, payment: paymentDetails(order), sale: saleDetails(order) };
        if (!order.payment && awaitsDirectService(order)) {
            throw new OrderEditError(409, 'ORDER_DIRECT_SERVICE_PENDING',
                'Confirma el servicio de los productos de sala antes de cobrar.');
        }

        const created = !order.payment;
        if ((order.editRevision ?? 0) !== (order.payment?.accountRevision ?? input.accountRevision)) {
            throw new OrderEditError(409, 'ORDER_ACCOUNT_CHANGED', 'La cuenta ha cambiado. Revisa el total actualizado.');
        }
        const { totalMinor, currency } = calculateAccount(order);
        if (totalMinor <= 0 || !await hasOccupiedTable(order, session)) throw notPayable();
        if (order.payment && (order.payment.amountMinor !== totalMinor || order.payment.currency !== currency)) {
            throw new OrderEditError(409, 'ORDER_ACCOUNT_CHANGED', 'El cobro registrado no coincide con la cuenta.');
        }
        const at = new Date();
        if (created) order.payment = { ...input, amountMinor: totalMinor, currency, actor, at };
        const timeZone = order.timeZone ?? DEFAULT_TIME_ZONE;
        order.sale = { payment: order.payment._id, table: order.table, amountMinor: totalMinor, currency, actor, at,
            timeZone, localDate: localDate(at, timeZone) };
        // El pedido contiene una sola venta y su escritura serializa cobros, ediciones, cancelaciones y traslados.
        await Order.updateOne({ _id: id }, {
            $set: { ...(created ? { payment: order.payment } : {}), sale: order.sale, status: CLOSED_ORDER_STATUS },
            $push: { statusHistory: { from: order.status ?? 'pendiente', to: CLOSED_ORDER_STATUS, actor, at } }
        }, { session, runValidators: true });
        await releaseOrderOpening(order, actor, session, at);
        return { created, payment: paymentDetails(order), sale: saleDetails(order) };
    });
}

function parseIsoDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
        throw new OrderInputError('La fecha del pedido no es válida');
    }
    const date = new Date(value);
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
        throw new OrderInputError('La fecha del pedido no es válida');
    }
    return date;
}

export function buildOrderPage(query, scope) {
    const { status, from, until, fromDay, throughDay, cursor, limit = '12' } = query;
    if (Object.keys(query).some(key => !['status', 'from', 'until', 'fromDay', 'throughDay', 'cursor', 'limit'].includes(key)) ||
        typeof limit !== 'string' || !/^([1-9]|[1-4][0-9]|50)$/.test(limit) ||
        (status !== undefined && status !== 'active' && !ORDER_STATUS.includes(status))) {
        throw new OrderInputError('Los filtros de pedidos no son válidos');
    }

    const filters = [scope];
    if (status === 'pendiente') filters.push(pendingStatus);
    else if (status === 'active') filters.push(activeOrderFilter);
    else if (status) filters.push({ status });

    const start = from === undefined ? null : parseIsoDate(from);
    const end = until === undefined ? null : parseIsoDate(until);
    if (start && end && start >= end) throw new OrderInputError('El intervalo de fechas no es válido');
    if (start) filters.push({ createdAt: { $gte: start } });
    if (end) filters.push({ createdAt: { $lt: end } });
    if (fromDay !== undefined || throughDay !== undefined) {
        filters.push(localDateFilter(fromDay, throughDay, 'createdLocalDate', 'createdAt', OrderInputError));
    }

    if (cursor !== undefined) {
        if (typeof cursor !== 'string' || !/^.{24}_[a-f0-9]{24}$/.test(cursor)) {
            throw new OrderInputError('El cursor de pedidos no es válido');
        }
        const [timestamp, id] = cursor.split('_');
        const createdAt = parseIsoDate(timestamp);
        filters.push({ $or: [{ createdAt: { $lt: createdAt } }, { createdAt, _id: { $lt: id } }] });
    }
    return { filter: { $and: filters }, limit: Number(limit) };
}

export const transitionOrder = (orderId, transition, actor) =>
    prepareOrder(orderId, transition, actor);

export function preparationLineId(orderId, item, index) {
    // Los pedidos antiguos pueden tener líneas sin identificador persistido.
    return item._id ?? new Types.ObjectId(createHash('sha256')
        .update(`${orderId}:${index}`).digest('hex').slice(0, 24));
}

export function getPreparationStatus(item, orderStatus = 'pendiente') {
    if (item.preparationStatus) return item.preparationStatus;
    if (item.requiresKitchen === false) return 'listo';
    if (orderStatus === 'servido') return 'listo';
    return ACTIVE_ORDER_STATUSES.includes(orderStatus) ? orderStatus : 'pendiente';
}

function operationalStatus(items) {
    if (items.every(item => item.servedAt)) return 'servido';
    const kitchen = items.filter(item => item.requiresKitchen !== false);
    if (kitchen.every(item => item.preparationStatus === 'listo')) return 'listo';
    return kitchen.some(item => item.preparationStatus !== 'pendiente') ? 'cocinando' : 'pendiente';
}

function advancePreparation(item, to, actor, at) {
    while (item.preparationStatus !== to) {
        const transition = LINE_PREPARATION_TRANSITIONS.find(({ from }) => from === item.preparationStatus);
        const history = item.preparationHistory ??= [];
        history.push({ from: transition.from, to: transition.to, actor, at });
        item.preparationStatus = transition.to;
    }
}

const preparationConflict = () => new OrderEditError(409, 'ORDER_LINE_STATUS_CONFLICT',
    'La preparación de esta línea ha cambiado. Revisa la cola de cocina.');

export async function prepareOrder(orderId, { from, to }, actor, lineId) {
    const serving = to === 'servido';
    // La revisión y el estado protegen la misma escritura frente a preparación, edición y cancelación.
    for (let attempt = 0; attempt < 10; attempt += 1) {
        const order = await Order.findById(orderId).select('status items editRevision +preparationRevision +payment').lean();
        if (!order) {
            if (!lineId) return null;
            throw new OrderEditError(404, 'ORDER_NOT_FOUND', 'Pedido no encontrado');
        }
        const status = order.status ?? 'pendiente';
        if (!lineId && status !== from) return null;
        if (order.payment) {
            if (lineId) throw alreadyPaid();
            return null;
        }
        if (lineId && !ACTIVE_ORDER_STATUSES.includes(status) && !(serving && status === 'servido')) {
            throw preparationConflict();
        }

        const items = (order.items ?? []).map((item, index) => ({
            ...item,
            _id: preparationLineId(order._id, item, index),
            preparationStatus: getPreparationStatus(item, status)
        }));
        const line = lineId && items.find(item => item._id.equals(lineId));
        if (lineId && !line) throw new OrderEditError(404, 'ORDER_LINE_NOT_FOUND', 'Línea no encontrada');
        if (line && !serving && line.requiresKitchen === false) throw preparationConflict();
        if (line && (serving ? line.servedAt : line.preparationStatus === to)) return order;
        if (line && (status === 'servido' || line.preparationStatus !== from)) throw preparationConflict();

        const at = new Date();
        if (serving) {
            const targets = line ? [line] : items;
            if (targets.some(item => item.preparationStatus !== 'listo')) return null;
            for (const item of targets) item.servedAt ??= at;
        } else if (line) {
            advancePreparation(line, to, actor, at);
        } else {
            for (const item of items) {
                if (item.requiresKitchen !== false && (item.preparationStatus === 'pendiente' ||
                    (item.preparationStatus === 'cocinando' && to === 'listo'))) {
                    advancePreparation(item, to, actor, at);
                }
            }
        }

        const nextStatus = items.length === 0 ? to : operationalStatus(items);
        const changes = {
            $set: { items, status: nextStatus },
            $inc: { preparationRevision: 1 }
        };
        if (status !== nextStatus) changes.$push = { statusHistory: { from: status, to: nextStatus, actor, at } };
        const result = await Order.updateOne({
            _id: orderId,
            payment: null,
            status: order.status ?? { $exists: false },
            editRevision: order.editRevision ?? { $exists: false },
            preparationRevision: order.preparationRevision ?? { $exists: false }
        }, changes, { runValidators: true });
        if (result.matchedCount) return order;
    }
    if (lineId) throw preparationConflict();
    return null;
}

export function validateOrderCancellation(body) {
    const { reason, expectedStatus } = body ?? {};
    if (Object.keys(body ?? {}).some(key => !['reason', 'expectedStatus'].includes(key)) ||
        typeof reason !== 'string' || !reason.trim() || reason.trim().length > MAX_CANCELLATION_REASON_LENGTH ||
        !ORDER_STATUS.includes(expectedStatus)) {
        throw new OrderInputError('Indica el estado actual y un motivo de cancelación de hasta 500 caracteres.');
    }
    return { reason: reason.trim(), expectedStatus };
}

export async function cancelOrder(id, actor, { reason, expectedStatus }) {
    return Order.db.transaction(async (session) => {
        const at = new Date();
        const order = ACTIVE_ORDER_STATUSES.includes(expectedStatus) && await Order.findOneAndUpdate(
            { _id: id, payment: null, ...(expectedStatus === 'pendiente' ? pendingStatus : { status: expectedStatus }) },
            { $set: { status: CANCELLED_ORDER_STATUS }, $push: { statusHistory: {
                from: expectedStatus, to: CANCELLED_ORDER_STATUS, actor, at, reason
            } } },
            { new: true, runValidators: true, session }
        );
        if (!order) {
            const current = await Order.findById(id).select('_id +payment').session(session);
            if (!current) {
                throw new OrderEditError(404, 'ORDER_NOT_FOUND', 'Pedido no encontrado');
            }
            if (current.payment) throw alreadyPaid();
            throw new OrderEditError(409, 'ORDER_STATUS_CONFLICT',
                'El pedido está cerrado o su estado ha cambiado. Actualiza el detalle del pedido.');
        }
        await releaseOrderOpening(order, actor, session, at, true);
    });
}

async function priceOrderItems(items, session, fromOpening, existing = new Map()) {
    let totalMinor = 0;
    const pricedItems = [];
    const products = new Map();

    for (const item of items) {
        if (!item || !Number.isSafeInteger(item.quantity) || item.quantity < 1) {
            throw new OrderInputError('La cantidad de cada plato debe ser un entero positivo');
        }
        const previous = item.lineId ? existing.get(item.lineId.toLowerCase()) : undefined;
        if (item.lineId && !previous) throw new OrderInputError('La línea no pertenece al pedido o está repetida');
        if (previous) existing.delete(item.lineId.toLowerCase());
        const productRef = previous?.product ?? item.product;
        if (!isObjectIdOrHexString(productRef)) throw new OrderInputError('El identificador del plato no es válido');
        const productId = String(productRef).toLowerCase();
        if (!previous && !products.has(productId)) {
            // Una escritura sobre el plato serializa el pedido con cambios de precio, disponibilidad y borrados.
            const product = await Product.findOneAndUpdate(
                { _id: productId, $or: [{ isAvailable: true }, { isAvailable: { $exists: false } }] },
                { $inc: { __v: 1 } },
                { session, timestamps: false, projection: { name: 1, price: 1, requiresKitchen: 1 } }
            );
            if (!product) {
                if (fromOpening || await Product.exists({ _id: productId }).session(session)) {
                    throw new ProductUnavailableError();
                }
                throw new OrderInputError('El plato seleccionado no existe');
            }
            products.set(productId, product);
        }
        const product = products.get(productId);

        let unitPriceMinor = previous?.unitPriceMinor;
        if (!previous) {
            try {
                unitPriceMinor = toMinorUnits(product.price);
            } catch (error) {
                throw new OrderInputError(error.message);
            }
        }
        const lineTotalMinor = unitPriceMinor * item.quantity;
        if (!Number.isSafeInteger(lineTotalMinor)) throw new OrderInputError('El importe de una línea supera el límite permitido');
        totalMinor += lineTotalMinor;
        if (!Number.isSafeInteger(totalMinor)) throw new OrderInputError('El total del pedido supera el límite permitido');

        const requiresKitchen = previous ? previous.requiresKitchen !== false : product.requiresKitchen !== false;
        const notes = item.notes === undefined ? previous?.notes : normalizeOrderNotes(item.notes);
        const preparationStatus = previous ? getPreparationStatus(previous) : requiresKitchen ? 'pendiente' : 'listo';
        if (previous && !canEditOrderLine(previous) &&
            (item.quantity !== previous.quantity || (notes ?? '') !== (previous.notes ?? ''))) {
            throw protectedLineError();
        }
        pricedItems.push({
            ...previous,
            _id: previous?._id ?? new Types.ObjectId(),
            product: previous?.product ?? product._id,
            productName: previous ? previous.productName : product.name,
            quantity: item.quantity,
            unitPriceMinor,
            lineTotalMinor,
            preparationStatus,
            requiresKitchen,
            notes
        });
    }
    if ([...existing.values()].some(item => !canEditOrderLine(item))) throw protectedLineError();

    return { pricedItems, totalMinor };
}

export const createOrder = async (userId, items, tableId, expectedOpening, expectedCurrency, notes) => {
    return Order.db.transaction(async (session) => {
        const { settings: { currency, timeZone } } = await readRestaurantSettings(session);
        if (expectedCurrency !== undefined && expectedCurrency !== currency) {
            throw new OrderEditError(409, 'ORDER_CURRENCY_CHANGED', 'La moneda ha cambiado. Revisa el importe actualizado.');
        }
        const { pricedItems, totalMinor } = await priceOrderItems(items, session, Boolean(expectedOpening));
        const createdAt = new Date();
        const order = new Order({
            user: userId,
            items: pricedItems,
            notes,
            status: operationalStatus(pricedItems),
            table: tableId,
            total: totalMinor / 100,
            totalMinor,
            currency,
            timeZone,
            createdAt,
            createdLocalDate: localDate(createdAt, timeZone),
        });
        order.opening = await attachOrderToOpening(tableId, order._id, userId, session, expectedOpening);
        if (!order.opening) throw new OrderInputError('La mesa seleccionada no existe');
        return order.save({ session });
    });
};

export const hasEditableOrderItems = (order) => SUPPORTED_CURRENCIES.includes(order.currency) &&
    Number.isSafeInteger(order.totalMinor) && Array.isArray(order.items) && order.items.every((item) =>
        isObjectIdOrHexString(item._id) && Number.isSafeInteger(item.unitPriceMinor) && item.unitPriceMinor >= 0);

export const canEditOrderLine = (item) => !item.servedAt &&
    (item.requiresKitchen === false || getPreparationStatus(item) === 'pendiente');

export const isEditableOrder = (order) => (order.status ?? 'pendiente') === 'pendiente' ||
    (order.status === 'listo' && order.items?.length > 0 &&
        order.items.every(item => item.requiresKitchen === false));

const protectedLineError = () => new OrderEditError(409, 'ORDER_LINE_LOCKED',
    'No se pueden cambiar ni retirar productos en preparación, preparados o servidos.');

export function normalizeOrderNotes(notes) {
    if (notes === undefined) return undefined;
    if (typeof notes !== 'string' || notes.length > MAX_ORDER_NOTES_LENGTH) {
        throw new OrderInputError(`Las observaciones deben tener como máximo ${MAX_ORDER_NOTES_LENGTH} caracteres`);
    }
    return notes.trim();
}

export const editOrder = async (id, actor, { revision, items, notes }) => {
    return Order.db.transaction(async (session) => {
        const order = await Order.findById(id).select('+payment').session(session).lean();
        if (!order) throw new OrderEditError(404, 'ORDER_NOT_FOUND', 'Pedido no encontrado');
        if (order.payment) throw alreadyPaid();
        if (!isEditableOrder(order)) {
            throw new OrderEditError(409, 'ORDER_STATUS_CONFLICT', 'La comanda ya no admite cambios. Actualiza los pedidos.');
        }
        const conflict = () => new OrderEditError(409, 'ORDER_EDIT_CONFLICT', 'La comanda ha cambiado. Actualiza los pedidos.');
        if ((order.editRevision ?? 0) !== revision) throw conflict();

        const changes = {};
        const event = { actor, at: new Date() };
        if (items) {
            if (!hasEditableOrderItems(order)) {
                throw new OrderEditError(409, 'ORDER_SNAPSHOT_UNAVAILABLE', 'No se pueden editar líneas sin precios guardados.');
            }
            const existing = new Map(order.items.map((item) => [String(item._id), item]));
            const { pricedItems, totalMinor } = await priceOrderItems(items, session, true, existing);
            if (pricedItems.length !== order.items.length || pricedItems.some((item, index) =>
                String(item._id) !== String(order.items[index]._id) || item.quantity !== order.items[index].quantity ||
                (item.notes ?? '') !== (order.items[index].notes ?? ''))) {
                Object.assign(changes, { items: pricedItems, totalMinor, total: totalMinor / 100,
                    status: operationalStatus(pricedItems) });
                event.itemsBefore = order.items;
                event.itemsAfter = pricedItems;
            }
        }
        if (notes !== undefined && notes !== (order.notes ?? '')) {
            changes.notes = notes;
            event.notesBefore = order.notes ?? '';
            event.notesAfter = notes;
        }

        if (Object.keys(changes).length === 0) return Order.hydrate(order);
        const revisionFilter = revision === 0
            ? { $or: [{ editRevision: 0 }, { editRevision: { $exists: false } }] }
            : { editRevision: revision };
        const updated = await Order.findOneAndUpdate(
            { _id: id, status: order.status ?? { $exists: false }, payment: null, ...revisionFilter },
            { $set: { ...changes, editRevision: revision + 1 }, $push: {
                editHistory: event,
                ...(changes.status && changes.status !== order.status && {
                    statusHistory: { from: order.status ?? 'pendiente', to: changes.status, actor, at: event.at }
                })
            } },
            { session, new: true, runValidators: true }
        );
        if (!updated) throw conflict();
        return updated;
    });
};

export const validateOrderEdit = (body) => {
    if (!body || Object.keys(body).some((key) => !['revision', 'items', 'notes'].includes(key)) ||
        !Number.isSafeInteger(body.revision) || body.revision < 0 || body.revision >= Number.MAX_SAFE_INTEGER ||
        (!Object.hasOwn(body, 'items') && !Object.hasOwn(body, 'notes'))) {
        throw new OrderInputError('Envía la revisión y las líneas o las observaciones que quieres guardar');
    }
    if (Object.hasOwn(body, 'items') && (!Array.isArray(body.items) || !body.items.length ||
        body.items.some((item) => !item || Object.keys(item).some(key => !['product', 'lineId', 'quantity', 'notes'].includes(key)) ||
            Object.hasOwn(item, 'product') === Object.hasOwn(item, 'lineId') ||
            !Object.hasOwn(item, 'quantity') ||
            !isObjectIdOrHexString(item.lineId ?? item.product)))) {
        throw new OrderInputError('Envía al menos una línea con su identificador o producto y cantidad');
    }
    return { revision: body.revision, items: body.items, notes: normalizeOrderNotes(body.notes) };
};

export const getOrders = async (query = {}) => {
    return await Order.find(query)
        .populate('user', 'email')
        .populate('table', 'number') // Añadimos populate para ver el número de mesa
        .populate('items.product', 'name');
};
