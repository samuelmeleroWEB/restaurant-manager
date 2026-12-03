import { loginUser, replacePassword, revokeSession, savePreferences } from '../services/auth.service.js';
import { clearSessionCookie, writeSessionCookie } from '../utils/sessionCookie.js';
import { loginCredentials, passwordChange } from '../utils/auth.js';

export const login = async (req, res) => {
  const credentials = loginCredentials(req.body);
  if (!credentials) {
    return res.status(400).json({ message: 'Correo o contraseña no válidos' });
  }

  try {
    const session = await loginUser(credentials.email, credentials.password);
    if (!session) return res.status(401).json({ message: 'Credenciales inválidas' });

    const { token, user, csrfToken, expiresAt } = session;
    writeSessionCookie(res, token, expiresAt);
    return res.json({ message: 'Login exitoso', user, csrfToken, expiresAt });
  } catch {
    return res.status(500).json({ message: 'Error al iniciar sesión' });
  }
};

export const profile = (req, res) => {
  const { user, csrfToken, expiresAt } = req.session;
  return res.json({ user, csrfToken, expiresAt });
};

const invalidSession = (res) => res.status(401).json({
  code: 'SESSION_INVALID', message: 'Sesión inválida o caducada'
});

export const updatePreferences = async (req, res) => {
  const changes = req.body;
  const keys = Object.keys(changes ?? {});
  if (!keys.length || keys.some((key) => !['displayName', 'showEmail'].includes(key)) ||
      (keys.includes('displayName') && (typeof changes.displayName !== 'string' ||
        changes.displayName.trim().length > 60 || /[\u0000-\u001f\u007f]/.test(changes.displayName))) ||
      (keys.includes('showEmail') && typeof changes.showEmail !== 'boolean')) {
    return res.status(400).json({ code: 'INVALID_PREFERENCES', message: 'Las preferencias no son válidas' });
  }

  try {
    const preferences = await savePreferences(req.session, changes);
    if (!preferences) return invalidSession(res);
    return res.json({ preferences });
  } catch {
    return res.status(500).json({ message: 'No se pudieron guardar las preferencias' });
  }
};

export const changePassword = async (req, res) => {
  const credentials = passwordChange(req.body);
  if (!credentials) {
    return res.status(400).json({
      code: 'INVALID_PASSWORD_CHANGE',
      message: 'Indica la contraseña actual y una nueva de al menos 12 caracteres y hasta 72 bytes'
    });
  }

  try {
    const result = await replacePassword(req.session, credentials);
    if (result === 'SESSION_INVALID') return invalidSession(res);
    if (result === 'CURRENT_PASSWORD_INVALID') {
      return res.status(400).json({ code: result, message: 'La contraseña actual no es correcta' });
    }
    if (result === 'PASSWORD_UNCHANGED') {
      return res.status(400).json({ code: result, message: 'La contraseña nueva debe ser distinta de la actual' });
    }
    clearSessionCookie(res);
    return res.json({ message: 'Contraseña cambiada. Inicia sesión con la nueva contraseña.' });
  } catch {
    return res.status(500).json({ message: 'No se pudo cambiar la contraseña' });
  }
};

export const logout = async (req, res) => {
  try {
    await revokeSession(req.session.id);
    clearSessionCookie(res);
    return res.json({ message: 'Sesión cerrada correctamente' });
  } catch {
    return res.status(500).json({ message: 'Error al cerrar sesión' });
  }
};
