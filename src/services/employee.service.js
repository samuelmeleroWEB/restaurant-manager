import { randomUUID } from 'node:crypto';
import { PERMISSION, permissionsFor } from '../constants/permissions.js';
import Session from '../models/Session.js';
import User from '../models/User.js';

const activeAdmin = { role: /^admin$/i, isActive: { $ne: false } };
const normalizedRole = (role) => typeof role === 'string' ? role.toLowerCase() : null;

export class EmployeeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const employeeView = (user) => ({
  id: user._id,
  email: user.email,
  role: normalizedRole(user.role),
  isActive: user.isActive !== false,
});

export async function listEmployees() {
  const users = await User.find().select('email role isActive').sort({ email: 1, _id: 1 }).lean();
  return users.map(employeeView);
}

function manageEmployees(actor, change) {
  return User.db.transaction(async (session) => {
    // Every employee write touches the same first active administrator.
    // Concurrent transactions retry before evaluating the active-admin count.
    await User.findOneAndUpdate(activeAdmin, { $inc: { employeeLockVersion: 1 } }, {
      sort: { _id: 1 }, session, timestamps: false, projection: { _id: 1 },
    });

    const login = await Session.findOne({
      _id: actor.id, expiresAt: { $gt: new Date() },
    }).select('userId authVersion').session(session).lean();
    const user = login && await User.findById(login.userId)
      .select('role isActive +authVersion').session(session).lean();
    if (!user || user.isActive === false || user.authVersion !== login.authVersion) {
      throw new EmployeeError(401, 'SESSION_INVALID', 'Sesión inválida o caducada');
    }
    if (!permissionsFor(normalizedRole(user.role)).includes(PERMISSION.ADMINISTER)) {
      throw new EmployeeError(403, 'FORBIDDEN', 'No tienes permiso para realizar esta operación');
    }
    return change(session);
  });
}

export function createEmployee(actor, credentials) {
  return manageEmployees(actor, async (session) => {
    const user = new User(credentials);
    await user.save({ session });
    return employeeView(user);
  });
}

export function updateEmployee(actor, id, updates) {
  return manageEmployees(actor, async (session) => {
    const user = await User.findById(id).select('email role isActive').session(session);
    if (!user) throw new EmployeeError(404, 'EMPLOYEE_NOT_FOUND', 'No se encontró el empleado');

    const current = employeeView(user);
    const role = updates.role ?? current.role;
    const isActive = updates.isActive ?? current.isActive;
    if (role === current.role && isActive === current.isActive) return current;

    if (current.role === 'admin' && current.isActive && (role !== 'admin' || !isActive) &&
        !(await User.exists({ ...activeAdmin, _id: { $ne: user._id } }).session(session))) {
      throw new EmployeeError(409, 'LAST_ACTIVE_ADMIN', 'Debe quedar al menos un administrador activo');
    }

    const saved = await User.findByIdAndUpdate(id, {
      $set: { ...updates, authVersion: randomUUID() },
    }, { session, returnDocument: 'after', runValidators: true }).select('email role isActive');
    await Session.deleteMany({ userId: user._id }).session(session);
    return employeeView(saved);
  });
}
