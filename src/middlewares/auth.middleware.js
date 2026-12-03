import { timingSafeEqual } from 'node:crypto';
import { verifySession } from '../services/auth.service.js';
import { readSessionCookie } from '../utils/sessionCookie.js';
import { can } from '../constants/permissions.js';

export const authRequired = async (req, res, next) => {
  res.set('Cache-Control', 'no-store');

  try {
    const session = await verifySession(readSessionCookie(req));
    if (!session) {
      return res.status(401).json({ code: 'SESSION_INVALID', message: 'Sesión inválida o caducada' });
    }

    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const supplied = Buffer.from(req.get('X-CSRF-Token') ?? '');
      const expected = Buffer.from(session.csrfToken);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return res.status(403).json({ code: 'CSRF_INVALID', message: 'Protección CSRF inválida' });
      }
    }

    req.session = session;
    req.user = session.user;
    return next();
  } catch {
    return res.status(500).json({ message: 'No se pudo verificar la sesión' });
  }
};

export const forbidden = (res) => res.status(403).json({
  code: 'FORBIDDEN',
  message: 'No tienes permiso para realizar esta operación',
});

export const requirePermission = (permission) => (req, res, next) => {
  if (can(req.user, permission)) return next();
  return forbidden(res);
};
