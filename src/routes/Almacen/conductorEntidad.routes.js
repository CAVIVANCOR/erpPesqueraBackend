import { Router } from 'express';
import * as controller from '../../controllers/Almacen/conductorEntidad.controller.js';

const router = Router();

router.get('/', controller.listar);
router.post('/', controller.crear);
router.put('/:id', controller.actualizar);

export default router;
