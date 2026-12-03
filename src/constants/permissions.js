export const PERMISSION = Object.freeze({
  ADMINISTER: 'administration:write',
  READ_CATALOG: 'catalog:read',
  READ_TABLES: 'tables:read',
  OPERATE_TABLES: 'tables:operate',
  READ_ORDERS: 'orders:read',
  READ_ORDER_AMOUNTS: 'orders:amounts',
  REGISTER_PAYMENT: 'orders:payment',
  READ_SALES: 'sales:read',
  CREATE_ORDER: 'orders:create',
  EDIT_ORDER: 'orders:edit',
  CANCEL_ORDER: 'orders:cancel',
  PREPARE_ORDER: 'orders:prepare',
  SERVE_ORDER: 'orders:serve',
});

const {
  ADMINISTER, READ_CATALOG, READ_TABLES, OPERATE_TABLES, READ_ORDERS,
  READ_ORDER_AMOUNTS, REGISTER_PAYMENT, READ_SALES, CREATE_ORDER, EDIT_ORDER, CANCEL_ORDER, PREPARE_ORDER, SERVE_ORDER,
} = PERMISSION;

const service = [READ_CATALOG, READ_TABLES, OPERATE_TABLES, READ_ORDERS, READ_ORDER_AMOUNTS, REGISTER_PAYMENT, CREATE_ORDER, EDIT_ORDER, CANCEL_ORDER, SERVE_ORDER];
const permissionsByRole = new Map([
  ['admin', [...service, ADMINISTER, PREPARE_ORDER, READ_SALES]],
  ['camarero', service],
  ['cocina', [READ_ORDERS, PREPARE_ORDER]],
]);

export const roles = [...permissionsByRole.keys()];
export const permissionsFor = (role) => permissionsByRole.get(role) ?? [];
export const can = (user, permission) => user?.permissions?.includes(permission) ?? false;
