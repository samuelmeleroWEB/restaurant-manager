import { json, Router } from 'express';
import { changePassword, login, profile, logout, updatePreferences } from '../controllers/auth.controller.js';
import { create, list, update } from '../controllers/employee.controller.js';
import { authRequired, requirePermission } from '../middlewares/auth.middleware.js';
import { limitAuthRequests } from '../middlewares/authRateLimit.js';
import { jsonBodyError } from '../middlewares/jsonBodyError.js';
import { PERMISSION } from '../constants/permissions.js';

const router = Router();

const requireJson = (req, res, next) => {
  if (!req.is('application/json')) {
    return res.status(415).json({ message: 'Se requiere application/json' });
  }
  next();
};

router.use(limitAuthRequests({ maxRequests: 120, windowMs: 60_000 }));
router.post('/login', limitAuthRequests({ maxRequests: 10, windowMs: 15 * 60_000 }), requireJson);
router.use('/employees', authRequired, requirePermission(PERMISSION.ADMINISTER));
router.post('/employees', requireJson);
router.patch('/employees/:id', requireJson);
router.patch('/profile/preferences', authRequired, requireJson);
router.post('/profile/password', authRequired, limitAuthRequests({ maxRequests: 10, windowMs: 15 * 60_000 }), requireJson);
router.use(json({ limit: '4kb', inflate: false }), jsonBodyError);
router.post('/login', login);
router.get('/verify', authRequired, profile);
router.patch('/profile/preferences', updatePreferences);
router.post('/profile/password', changePassword);
router.post('/logout', authRequired, logout);
router.get('/employees', list);
router.post('/employees', create);
router.patch('/employees/:id', update);
router.use((_req, res) => res.status(404).json({ message: 'Ruta no encontrada' }));

export default router;
