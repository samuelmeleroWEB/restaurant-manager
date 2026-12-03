import * as orderService from '../services/order.service.js';
import Order from '../models/order.js';
import { TableOccupiedError, TableOperationError } from '../services/table.service.js';
import { tableOccupiedResponse } from './table.controller.js';
import { isObjectIdOrHexString } from 'mongoose';
import { ACTIVE_ORDER_STATUSES, CANCELLED_ORDER_STATUS, CLOSED_ORDER_STATUS, LINE_PREPARATION_TRANSITIONS, ORDER_STATUS, ORDER_TRANSITIONS } from '../constants/orderStatus.js';
import { can, PERMISSION } from '../constants/permissions.js';
import { forbidden } from '../middlewares/auth.middleware.js';

const orderScope = (user) => can(user, PERMISSION.READ_ORDER_AMOUNTS)
    ? {}
    : { ...orderService.activeOrderFilter, items: { $elemMatch: { requiresKitchen: { $ne: false } } } };

const populateOrder = (query, user, detail = false, showAmounts = can(user, PERMISSION.READ_ORDER_AMOUNTS)) => {
    if (!showAmounts) {
        query.select('table notes status createdAt items._id items.product items.productName items.quantity ' +
            'items.notes items.requiresKitchen items.preparationStatus');
        if (detail) query.select('statusHistory.from statusHistory.to statusHistory.at');
    }
    if (showAmounts) query.select('+payment');
    if (detail && showAmounts) query.select('+editHistory');
    return query
        .populate('table', showAmounts ? undefined : 'number')
        .populate('items.product', 'name');
};

const serializeOrder = (order, user) => {
    const result = order.toJSON();
    const paid = Boolean(result.payment);
    delete result.payment;
    if (can(user, PERMISSION.READ_ORDER_AMOUNTS)) {
        if (paid) result.paymentRegistered = true;
        result.pricingSource = result.currency && Number.isSafeInteger(result.totalMinor)
            ? 'snapshot'
            : 'legacy_unknown';
        result.items = result.items?.map((item, index) => ({
            ...item,
            _id: orderService.preparationLineId(result._id, item, index),
            preparationStatus: orderService.getPreparationStatus(item, result.status)
        }));
    } else {
        return serializeKitchenOrder(result);
    }
    if (can(user, PERMISSION.EDIT_ORDER) && !paid && orderService.isEditableOrder(result)) {
        result.canEdit = true;
        result.canEditItems = orderService.hasEditableOrderItems(order.toJSON());
    }
    if (!paid && can(user, PERMISSION.CANCEL_ORDER) && ACTIVE_ORDER_STATUSES.includes(result.status)) {
        result.canCancel = true;
    }
    return result;
};

export const edit = async (req, res) => {
    try {
        if (!isObjectIdOrHexString(req.params.id)) {
            return res.status(400).json({ message: 'El identificador del pedido no es válido' });
        }
        const input = orderService.validateOrderEdit(req.body);
        const order = await orderService.editOrder(req.params.id, req.user.id, input);
        await order.populate([{ path: 'table' }, { path: 'items.product', select: 'name' }]);
        res.json(serializeOrder(order, req.user));
    } catch (error) {
        if (error instanceof orderService.OrderEditError) {
            return res.status(error.status).json({ code: error.code, message: error.message });
        }
        if (error instanceof orderService.ProductUnavailableError) {
            return res.status(409).json({ code: 'PRODUCT_UNAVAILABLE', message: error.message });
        }
        if (error instanceof orderService.OrderInputError) return res.status(400).json({ message: error.message });
        res.status(500).json({ message: 'No se pudo editar el pedido' });
    }
};

export const create = async (req, res) => {
    try {
        const { items, table, opening, expectedCurrency, notes } = req.body ?? {};

        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ message: "El pedido debe tener al menos un plato" });
        }

        if (!isObjectIdOrHexString(table)) {
            return res.status(400).json({ message: 'Es obligatorio asignar una mesa válida al pedido' });
        }

        if (Object.hasOwn(req.body, 'opening') && !isObjectIdOrHexString(opening)) {
            return res.status(400).json({ message: 'El identificador de la apertura no es válido' });
        }

        if ((expectedCurrency !== undefined && (typeof expectedCurrency !== 'string' || !/^[A-Z]{3}$/.test(expectedCurrency))) ||
            Object.keys(req.body).some((key) => !['items', 'table', 'opening', 'expectedCurrency', 'notes'].includes(key)) ||
            items.some((item) => item && Object.keys(item).some((key) => !['product', 'quantity', 'notes'].includes(key)))) {
            return res.status(400).json({ message: 'Revisa la mesa, la apertura, la moneda esperada y las líneas del pedido' });
        }

        const order = await orderService.createOrder(req.user.id, items, table, opening, expectedCurrency,
            orderService.normalizeOrderNotes(notes));
        
        res.status(201).json({
            message: "Pedido generado con éxito",
            order: serializeOrder(order, req.user)
        });
    } catch (error) {
        if (error instanceof TableOccupiedError) return tableOccupiedResponse(res, error);
        if (error instanceof orderService.OrderEditError) {
            return res.status(error.status).json({ code: error.code, message: error.message });
        }
        if (error instanceof TableOperationError) {
            return res.status(error.status).json({ code: error.code, message: error.message });
        }
        if (error instanceof orderService.ProductUnavailableError) {
            return res.status(409).json({ code: 'PRODUCT_UNAVAILABLE', message: error.message });
        }
        if (error instanceof orderService.OrderInputError) return res.status(400).json({ message: error.message });
        res.status(500).json({ message: 'No se pudo crear el pedido' });
    }
};

export const cancel = async (req, res) => {
    if (!isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ message: 'El identificador del pedido no es válido' });
    }
    try {
        const input = orderService.validateOrderCancellation(req.body);
        await orderService.cancelOrder(req.params.id, req.user.id, input);
        return getOrder(req, res);
    } catch (error) {
        if (error instanceof orderService.OrderEditError || error instanceof TableOperationError) {
            return res.status(error.status).json({ code: error.code, message: error.message });
        }
        if (error instanceof orderService.OrderInputError) return res.status(400).json({ message: error.message });
        res.status(500).json({ message: 'No se pudo cancelar el pedido' });
    }
};

export const updateStatus = async (req, res) => {
    try {
        const { status } = req.body ?? {};

        if ([CANCELLED_ORDER_STATUS, CLOSED_ORDER_STATUS].includes(status) || !ORDER_STATUS.includes(status) || Object.keys(req.body).length !== 1) {
            return res.status(400).json({ message: "Estado no válido" });
        }

        const transition = ORDER_TRANSITIONS.find(({ to }) => to === status);
        if (!transition || !can(req.user, transition.permission)) return forbidden(res);
        if (!isObjectIdOrHexString(req.params.id)) {
            return res.status(400).json({ message: 'El identificador del pedido no es válido' });
        }

        const updated = await orderService.transitionOrder(req.params.id, transition, req.user.id);

        if (!updated) {
            if (!(await Order.exists({ _id: req.params.id, ...orderScope(req.user) }))) {
                return res.status(404).json({ message: "Pedido no encontrado" });
            }
            return res.status(409).json({
                code: 'ORDER_STATUS_CONFLICT',
                message: 'El estado del pedido ha cambiado. Actualiza la lista e inténtalo de nuevo.',
            });
        }

        const order = await populateOrder(Order.findById(updated._id), req.user);
        res.json(serializeOrder(order, req.user));
    } catch {
        res.status(500).json({ message: 'No se pudo actualizar el pedido' });
    }
};

const populateKitchenOrder = (query, user) => populateOrder(query, user, false, false)
    .select('items._id items.preparationStatus').lean();

function serializeKitchenOrder(order) {
    const status = order.status ?? 'pendiente';
    return {
        ...order,
        status,
        items: (order.items ?? []).flatMap(({ requiresKitchen, ...item }, index) => requiresKitchen === false ? [] : [{
            ...item,
            _id: orderService.preparationLineId(order._id, item, index),
            preparationStatus: orderService.getPreparationStatus(item, status)
        }])
    };
}

async function updateLine(req, res, transition, serving = false) {
    const { id, lineId } = req.params;
    if (!isObjectIdOrHexString(id) || !isObjectIdOrHexString(lineId)) {
        return res.status(400).json({ message: 'El identificador del pedido o de la línea no es válido' });
    }
    if (!transition || Array.isArray(req.body) || Object.keys(req.body ?? {}).length !== (serving ? 0 : 1)) {
        return res.status(400).json({ message: 'Estado de preparación no válido' });
    }
    try {
        await orderService.prepareOrder(id, transition, req.user.id, lineId);
        if (serving) {
            const order = await populateOrder(Order.findById(id), req.user);
            return res.json(serializeOrder(order, req.user));
        }
        const order = await populateKitchenOrder(Order.findById(id), req.user);
        return res.json(serializeKitchenOrder(order));
    } catch (error) {
        if (error instanceof orderService.OrderEditError) {
            return res.status(error.status).json({ code: error.code, message: error.message });
        }
        return res.status(500).json({ message: serving ? 'No se pudo confirmar el servicio' : 'No se pudo actualizar la preparación' });
    }
}

export const updateLineStatus = (req, res) => updateLine(req, res,
    LINE_PREPARATION_TRANSITIONS.find(({ to }) => to === req.body?.status));
export const serveLine = (req, res) => updateLine(req, res, { from: 'listo', to: 'servido' }, true);

export const getAllOrders = async (req, res) => {
  try {
    const scope = orderScope(req.user);
    const sort = { createdAt: -1, _id: -1 };
    if (!Object.keys(req.query).length) {
        const orders = await populateOrder(Order.find(scope).sort(sort), req.user);
        return res.json(orders.map((order) => serializeOrder(order, req.user)));
    }

    const { filter, limit } = orderService.buildOrderPage(req.query, scope);
    const query = Order.find(filter).sort(sort).limit(limit + 1);
    if (can(req.user, PERMISSION.READ_ORDER_AMOUNTS)) query.select('-statusHistory -items.preparationHistory');
    const orders = await populateOrder(query, req.user);
    const page = orders.slice(0, limit);
    const last = page.at(-1);
    res.json({
        orders: page.map((order) => serializeOrder(order, req.user)),
        nextCursor: orders.length > limit ? `${last.createdAt.toISOString()}_${last.id}` : null,
    });
  } catch (error) {
    if (error instanceof orderService.OrderInputError) return res.status(400).json({ message: error.message });
    res.status(500).json({ message: "Error al obtener los pedidos" });
  }
};

export const getKitchenOrders = async (req, res) => {
    try {
        const query = Order.find(orderService.kitchenOrderFilter).sort({ createdAt: 1, _id: 1 });
        const orders = await populateKitchenOrder(query, req.user);
        res.json({ orders: orders.map(serializeKitchenOrder) });
    } catch {
        res.status(500).json({ message: 'No se pudo cargar la cola de cocina' });
    }
};

export const getReadyOrders = async (_req, res) => {
    try {
        res.json({ orders: await orderService.getReadyOrders() });
    } catch {
        res.status(500).json({ message: 'No se pudieron cargar los pedidos listos' });
    }
};

export const getAccount = async (req, res) => {
    if (!isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ message: 'El identificador del pedido no es válido' });
    }
    try {
        const account = await orderService.getOrderAccount(req.params.id);
        if (!account) return res.status(404).json({ message: 'Pedido no encontrado' });
        const mayPay = can(req.user, PERMISSION.REGISTER_PAYMENT);
        return res.json({
            ...account,
            canRegisterPayment: account.canRegisterPayment && mayPay,
            canFinalizePayment: account.canFinalizePayment && mayPay
        });
    } catch (error) {
        if (error instanceof orderService.OrderEditError) {
            return res.status(error.status).json({ code: error.code, message: error.message });
        }
        return res.status(500).json({ message: 'No se pudo cargar la cuenta interna' });
    }
};

export const registerPayment = async (req, res) => {
    if (!isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ message: 'El identificador del pedido no es válido' });
    }
    try {
        const input = orderService.validatePayment(req.body);
        const { payment, sale, created } = await orderService.registerPayment(req.params.id, req.user.id, input);
        return res.status(created ? 201 : 200).json({ payment, sale });
    } catch (error) {
        if (error instanceof orderService.OrderInputError) return res.status(400).json({ message: error.message });
        if (error instanceof orderService.OrderEditError || error instanceof TableOperationError) {
            return res.status(error.status).json({ code: error.code, message: error.message });
        }
        return res.status(500).json({ message: 'No se pudo confirmar el cierre de la venta' });
    }
};

export const getOrder = async (req, res) => {
    if (!isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ message: 'El identificador del pedido no es válido' });
    }
    try {
        const order = await populateOrder(Order.findOne({ _id: req.params.id, ...orderScope(req.user) }), req.user, true);
        if (!order) return res.status(404).json({ message: 'Pedido no encontrado' });
        res.json(serializeOrder(order, req.user));
    } catch {
        res.status(500).json({ message: 'No se pudo cargar el detalle del pedido' });
    }
};
