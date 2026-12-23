import express from 'express';
import * as declaracionController from '../../controllers/Tesoreria/declaracionRetencion.controller.js';
import { autenticarJWT } from '../../middlewares/authMiddleware.js';
import { checkPermission } from '../../middlewares/checkPermission.js';

const router = express.Router();

/**
 * Declaración mensual de retenciones del IGV (PDT 626). Submódulo de permisos: 'retencion' (Comprobantes de Retención).
 * Ver y previsualizar: ver. Declarar: crear. Anular: eliminar.
 */
router.get('/previsualizar', autenticarJWT, checkPermission('retencion', 'ver'), declaracionController.previsualizar);
router.get('/', autenticarJWT, checkPermission('retencion', 'ver'), declaracionController.listar);
router.post('/', autenticarJWT, checkPermission('retencion', 'crear'), declaracionController.declarar);
router.post('/:id/anular', autenticarJWT, checkPermission('retencion', 'eliminar'), declaracionController.anular);

export default router;
