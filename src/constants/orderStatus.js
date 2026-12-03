import { PERMISSION } from './permissions.js';

export const ACTIVE_ORDER_STATUSES = ['pendiente', 'cocinando', 'listo'];
export const CANCELLED_ORDER_STATUS = 'cancelado';
export const CLOSED_ORDER_STATUS = 'cerrado';
export const ORDER_STATUS = [...ACTIVE_ORDER_STATUSES, 'servido', CANCELLED_ORDER_STATUS, CLOSED_ORDER_STATUS];

export const LINE_PREPARATION_STATUSES = [...ACTIVE_ORDER_STATUSES];
export const LINE_PREPARATION_TRANSITIONS = [
    { from: 'pendiente', to: 'cocinando', permission: PERMISSION.PREPARE_ORDER },
    { from: 'cocinando', to: 'listo', permission: PERMISSION.PREPARE_ORDER },
];

export const ORDER_TRANSITIONS = [
    ...LINE_PREPARATION_TRANSITIONS,
    { from: 'listo', to: 'servido', permission: PERMISSION.SERVE_ORDER }
];
