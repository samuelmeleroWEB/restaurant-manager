import { Router } from 'express';
import { pipeline } from 'node:stream/promises';
import { PERMISSION } from '../constants/permissions.js';
import { authRequired, requirePermission } from '../middlewares/auth.middleware.js';
import { listSales, parseSaleQuery, SaleQueryError, salesCursor } from '../services/sale.service.js';
import { csvRow } from '../utils/csv.js';

const router = Router();
router.use(authRequired, requirePermission(PERMISSION.READ_SALES));

function saleError(res, error) {
    if (res.destroyed || res.headersSent) return;
    if (error instanceof SaleQueryError) {
        return res.status(400).json({ code: 'INVALID_SALE_QUERY', message: error.message });
    }
    return res.status(500).json({ message: 'No se pudieron consultar las ventas' });
}

router.get('/', async (req, res) => {
    try {
        res.json(await listSales(parseSaleQuery(req.query, true)));
    } catch (error) {
        saleError(res, error);
    }
});

router.get('/export.csv', async (req, res) => {
    let cursor;
    try {
        const { filter } = parseSaleQuery(req.query, false);
        cursor = salesCursor(filter);
        const first = await cursor.next();

        async function* rows() {
            yield '\uFEFF' + csvRow([
                'Venta', 'Pedido', 'Cobro', 'Mesa', 'Registrada por', 'Fecha UTC', 'Método', 'Importe en céntimos', 'Moneda',
            ]);
            for (let sale = first; sale !== null; sale = await cursor.next()) {
                yield csvRow([
                    sale._id, sale.order, sale.payment, sale.table, sale.actor, sale.at.toISOString(),
                    sale.method, sale.amountMinor, sale.currency,
                ]);
            }
        }

        res.attachment('ventas.csv').type('text/csv; charset=utf-8');
        await pipeline(rows(), res);
    } catch (error) {
        saleError(res, error);
    } finally {
        await cursor?.close().catch(() => {});
    }
});

export default router;
