import { Router } from 'express';
import * as categoryController from '../controllers/category.controller.js';
import { authRequired, requirePermission } from '../middlewares/auth.middleware.js';
import { PERMISSION } from '../constants/permissions.js';

const router = Router();
const administer = requirePermission(PERMISSION.ADMINISTER);

router.use(authRequired);
router.get('/', requirePermission(PERMISSION.READ_CATALOG), categoryController.getAll);
router.post('/', administer, categoryController.create);
router.put('/:id', administer, categoryController.update);
router.delete('/:id', administer, categoryController.remove);

export default router;
