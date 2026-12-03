import * as tableService from '../services/table.service.js';
import { isObjectIdOrHexString } from 'mongoose';

function tableFieldError(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length ||
        Object.keys(body).some((key) => !['number', 'capacity', 'zone'].includes(key))) {
        return 'Envía solo el número, la capacidad y la zona de la mesa';
    }
    if (Object.hasOwn(body, 'number') && (!Number.isFinite(body.number) || body.number < 1)) {
        return 'El número de mesa debe ser mayor o igual que 1';
    }
    if (Object.hasOwn(body, 'capacity') && (!Number.isSafeInteger(body.capacity) || body.capacity < 1)) {
        return 'La capacidad debe ser un número entero mayor o igual que 1';
    }
    if (Object.hasOwn(body, 'zone') && (typeof body.zone !== 'string' || body.zone.trim().length > 80)) {
        return 'La zona debe ser un texto de hasta 80 caracteres';
    }
}

const invalidId = (res) => res.status(400).json({ message: 'El identificador de la mesa no es válido' });

function saveError(res, error) {
    if (error.code === 11000) return res.status(400).json({ message: 'Ya existe una mesa con ese número' });
    if (error.name === 'ValidationError') {
        return res.status(400).json({ message: Object.values(error.errors)[0].message });
    }
    return res.status(500).json({ message: 'No se pudo guardar la mesa' });
}

export const tableOccupiedResponse = (res, error) => res.status(409).json({
    code: 'TABLE_OCCUPIED',
    message: error.message
});

export const getWaiters = async (_req, res) => {
    try {
        res.json(await tableService.getWaiters());
    } catch {
        res.status(500).json({ message: 'No se pudieron cargar los camareros' });
    }
};

function operation(run, { field, status = 200, withOpening = true } = {}) {
    return async (req, res) => {
        const { id, openingId } = req.params;
        if (!isObjectIdOrHexString(id)) return invalidId(res);
        if (withOpening && !isObjectIdOrHexString(openingId)) {
            return res.status(400).json({ message: 'El identificador de la apertura no es válido' });
        }
        const body = req.body ?? {};
        const value = field && body[field];
        if (typeof body !== 'object' || Array.isArray(body) ||
            Object.keys(body).length !== (field ? 1 : 0) || (field && !isObjectIdOrHexString(value))) {
            return res.status(400).json({ message: 'Los datos de la operación no son válidos' });
        }
        if (field === 'destination' && value.toLowerCase() === id.toLowerCase()) {
            return res.status(400).json({ message: 'Selecciona otra mesa para el traslado' });
        }
        try {
            res.status(status).json(await run(id, openingId, req.user.id, value));
        } catch (error) {
            if (error instanceof tableService.TableOccupiedError) {
                return res.status(409).json({ code: 'TABLE_OCCUPIED', message: 'La mesa ya está ocupada' });
            }
            if (error instanceof tableService.TableOperationError) {
                return res.status(error.status).json({ code: error.code, message: error.message });
            }
            return res.status(500).json({ message: 'No se pudo completar la operación de mesa' });
        }
    };
}

export const openTable = operation(
    (id, _opening, actor) => tableService.openTable(id, actor), { status: 201, withOpening: false }
);
export const assignOpening = operation(
    (id, opening, actor, waiter) => tableService.assignOpening(id, opening, waiter, actor), { field: 'waiter' }
);
export const transferOpening = operation(
    (id, opening, actor, destination) => tableService.transferOpening(id, opening, destination, actor), { field: 'destination' }
);
export const releaseOpening = operation(tableService.releaseOpening);

export const createTable = async (req, res) => {
    try {
        const message = tableFieldError(req.body);
        if (message) return res.status(400).json({ message });
        const table = await tableService.createTable(req.body);
        res.status(201).json(table);
    } catch (error) {
        return saveError(res, error);
    }
};

export const getTables = async (req, res) => {
    try {
        const tables = await tableService.getTables();
        res.json(tables);
    } catch {
        res.status(500).json({ message: 'No se pudieron cargar las mesas' });
    }
};
export const getTable = async (req, res) => {
    try {
        if (!isObjectIdOrHexString(req.params.id)) return invalidId(res);
        const table = await tableService.getTable(req.params.id);
        if (!table) return res.status(404).json({ message: 'Mesa no encontrada' });
        res.json(table);
    } catch {
        res.status(500).json({ message: 'No se pudo cargar la mesa' });
    }
};

export const updateTable = async (req, res) => {
    try {
        if (!isObjectIdOrHexString(req.params.id)) return invalidId(res);
        const message = tableFieldError(req.body);
        if (message) return res.status(400).json({ message });
        const table = await tableService.updateTable(req.params.id, req.body);
        if (!table) return res.status(404).json({ message: "Mesa no encontrada" });
        res.json(table);
    } catch (error) {
        return saveError(res, error);
    }
};

export const deleteTable = async (req, res) => {
    try {
        if (!isObjectIdOrHexString(req.params.id)) return invalidId(res);
        const table = await tableService.deleteTable(req.params.id);
        if (!table) return res.status(404).json({ message: "Mesa no encontrada" });
        res.json({ message: "Mesa eliminada con éxito" });
    } catch (error) {
        if (error instanceof tableService.TableOccupiedError) return tableOccupiedResponse(res, error);
        if (error instanceof tableService.TableInUseError) {
            return res.status(409).json({ code: 'TABLE_IN_USE', message: error.message });
        }
        res.status(500).json({ message: 'No se pudo eliminar la mesa' });
    }
};
