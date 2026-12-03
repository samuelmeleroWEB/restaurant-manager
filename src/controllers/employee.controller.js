import { isObjectIdOrHexString } from 'mongoose';
import { roles } from '../constants/permissions.js';
import { isNewPassword, loginCredentials } from '../utils/auth.js';
import { createEmployee, EmployeeError, listEmployees, updateEmployee } from '../services/employee.service.js';

function employeeFailure(res, error) {
  if (error instanceof EmployeeError) {
    return res.status(error.status).json({ code: error.code, message: error.message });
  }
  if (error.code === 11000) {
    return res.status(409).json({ code: 'EMPLOYEE_EMAIL_EXISTS', message: 'Ya existe una cuenta con ese correo' });
  }
  return res.status(500).json({ code: 'EMPLOYEES_UNAVAILABLE', message: 'No se pudo completar la operación de empleados' });
}

export const list = async (_req, res) => {
  try {
    return res.json({ employees: await listEmployees() });
  } catch (error) {
    return employeeFailure(res, error);
  }
};

export const create = async (req, res) => {
  const credentials = loginCredentials(req.body);
  const { role } = req.body ?? {};
  if (!credentials || !isNewPassword(credentials.password) || !roles.includes(role) ||
      Object.keys(req.body).some(key => !['email', 'password', 'role'].includes(key))) {
    return res.status(400).json({
      code: 'INVALID_EMPLOYEE',
      message: 'Indica un correo válido, un rol y una contraseña de al menos 12 caracteres y hasta 72 bytes',
    });
  }

  try {
    const employee = await createEmployee(req.session, { ...credentials, role });
    return res.status(201).json({ employee });
  } catch (error) {
    return employeeFailure(res, error);
  }
};

export const update = async (req, res) => {
  const changes = req.body;
  const keys = Object.keys(changes ?? {});
  if (!isObjectIdOrHexString(req.params.id) || !keys.length ||
      keys.some(key => !['role', 'isActive'].includes(key)) ||
      (keys.includes('role') && !roles.includes(changes.role)) ||
      (keys.includes('isActive') && typeof changes.isActive !== 'boolean')) {
    return res.status(400).json({ code: 'INVALID_EMPLOYEE_UPDATE', message: 'Empleado, rol o estado no válido' });
  }

  try {
    const employee = await updateEmployee(req.session, req.params.id, changes);
    return res.json({ employee });
  } catch (error) {
    return employeeFailure(res, error);
  }
};
