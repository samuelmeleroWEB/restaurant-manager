import { Router } from 'express';
import { PERMISSION } from '../constants/permissions.js';
import { authRequired, requirePermission } from '../middlewares/auth.middleware.js';
import { readIndicators } from '../services/indicator.service.js';

const router = Router();

router.get('/', authRequired, requirePermission(PERMISSION.READ_SALES), async (_req, res) => {
    try {
        res.json(await readIndicators());
    } catch {
        res.status(500).json({
            code: 'INDICATORS_UNAVAILABLE',
            message: 'No se pudieron cargar los indicadores',
        });
    }
});

export default router;
