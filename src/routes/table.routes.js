import { Router } from 'express';
import * as tableController from '../controllers/table.controller.js';
import { authRequired, requirePermission } from '../middlewares/auth.middleware.js';
import { PERMISSION } from '../constants/permissions.js';

const router = Router();
const administer = requirePermission(PERMISSION.ADMINISTER);
const read = requirePermission(PERMISSION.READ_TABLES);
const operate = requirePermission(PERMISSION.OPERATE_TABLES);

router.use(authRequired);
router.get('/', read, tableController.getTables);
router.get('/waiters', operate, tableController.getWaiters);
router.get('/:id', read, tableController.getTable);
router.post('/:id/opening', operate, tableController.openTable);
router.patch('/:id/opening/:openingId/assignment', operate, tableController.assignOpening);
router.post('/:id/opening/:openingId/transfer', operate, tableController.transferOpening);
router.delete('/:id/opening/:openingId', operate, tableController.releaseOpening);
router.post('/', administer, tableController.createTable);
router.put('/:id', administer, tableController.updateTable);
router.delete('/:id', administer, tableController.deleteTable);

export default router;
