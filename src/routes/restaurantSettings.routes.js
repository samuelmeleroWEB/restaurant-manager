import { Router } from 'express';
import { can, PERMISSION } from '../constants/permissions.js';
import { authRequired, requirePermission } from '../middlewares/auth.middleware.js';
import { readRestaurantSettings, saveRestaurantSettings, SettingsInputError } from '../services/restaurantSettings.service.js';
import { SUPPORTED_CURRENCIES } from '../utils/money.js';
import { timeZones } from '../utils/restaurantTime.js';

const router = Router();
router.use(authRequired);

router.get('/operation', requirePermission(PERMISSION.READ_ORDERS), async (req, res) => {
    try {
        const { configured, settings } = await readRestaurantSettings();
        const { name, timeZone, hours, currency } = settings;
        res.json({ configured, name, timeZone, hours, ...(can(req.user, PERMISSION.READ_CATALOG) ? { currency } : {}) });
    } catch {
        res.status(500).json({ message: 'No se pudo consultar la configuración operativa' });
    }
});

router.use(requirePermission(PERMISSION.ADMINISTER));

router.get('/', async (_req, res) => {
    try {
        res.json({ ...await readRestaurantSettings(), options: { currencies: SUPPORTED_CURRENCIES, timeZones } });
    } catch {
        res.status(500).json({ message: 'No se pudo cargar la configuración' });
    }
});

router.put('/', async (req, res) => {
    try {
        res.json(await saveRestaurantSettings(req.body, req.user.id));
    } catch (error) {
        if (error instanceof SettingsInputError) {
            return res.status(400).json({ code: 'INVALID_RESTAURANT_SETTINGS', message: error.message });
        }
        res.status(500).json({ message: 'No se pudo guardar la configuración' });
    }
});

export default router;
