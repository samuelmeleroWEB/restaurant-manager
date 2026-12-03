import { Router } from 'express';
import { cancel, create, edit, updateStatus, updateLineStatus, serveLine, getAllOrders, getKitchenOrders, getReadyOrders, getOrder, getAccount, registerPayment } from '../controllers/order.controller.js';
import { authRequired, requirePermission } from '../middlewares/auth.middleware.js';
import { PERMISSION } from '../constants/permissions.js';

const router = Router();

router.use(authRequired);
router.get('/', requirePermission(PERMISSION.READ_ORDERS), getAllOrders);
router.get('/kitchen', requirePermission(PERMISSION.PREPARE_ORDER), getKitchenOrders);
router.get('/ready', requirePermission(PERMISSION.SERVE_ORDER), getReadyOrders);
router.get('/:id/account', requirePermission(PERMISSION.READ_ORDER_AMOUNTS), getAccount);
router.post('/:id/payment', requirePermission(PERMISSION.REGISTER_PAYMENT), registerPayment);
router.get('/:id', requirePermission(PERMISSION.READ_ORDERS), getOrder);
router.post('/', requirePermission(PERMISSION.CREATE_ORDER), create);
router.patch('/:id', requirePermission(PERMISSION.EDIT_ORDER), edit);
router.patch('/:id/status', requirePermission(PERMISSION.READ_ORDERS), updateStatus);
router.patch('/:id/items/:lineId/status', requirePermission(PERMISSION.PREPARE_ORDER), updateLineStatus);
router.patch('/:id/items/:lineId/serve', requirePermission(PERMISSION.SERVE_ORDER), serveLine);
router.patch('/:id/cancel', requirePermission(PERMISSION.CANCEL_ORDER), cancel);
export default router;
