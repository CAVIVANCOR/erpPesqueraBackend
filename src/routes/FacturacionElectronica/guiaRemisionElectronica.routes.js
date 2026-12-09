import { Router } from 'express';
import * as controller from '../../controllers/FacturacionElectronica/guiaRemisionElectronica.controller.js';

const router = Router();

router.post('/:movimientoId/generar', controller.generar);
router.post('/:movimientoId/consultar', controller.consultar);
router.get('/:movimientoId/datos-pdf', controller.datosPdf);
router.get('/:movimientoId/archivo/:tipo', controller.descargar);

export default router;
