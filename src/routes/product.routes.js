import { Router, json } from 'express';
import { create, getAll, getImage, update, remove } from '../controllers/product.controller.js';
import { authRequired, requirePermission } from '../middlewares/auth.middleware.js';
import { PERMISSION } from '../constants/permissions.js';
import { jsonBodyError } from '../middlewares/jsonBodyError.js';
import { productImageBodyLimit } from '../utils/productImage.js';

const router = Router();
const administer = requirePermission(PERMISSION.ADMINISTER);
const readCatalog = requirePermission(PERMISSION.READ_CATALOG);
const parseProduct = json({ limit: productImageBodyLimit });

router.use(authRequired);
router.get('/', readCatalog, getAll);
router.get('/:id/image', readCatalog, getImage);
router.post('/', administer, parseProduct, create);
router.put('/:id', administer, parseProduct, update);
router.delete('/:id', administer, remove);
router.use(jsonBodyError);

export default router;
