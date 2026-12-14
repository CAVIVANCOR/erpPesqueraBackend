import express from 'express';
import * as cesionController from '../../controllers/Tesoreria/cesionFactoring.controller.js';
import { autenticarJWT } from '../../middlewares/authMiddleware.js';
import { checkPermission } from '../../middlewares/checkPermission.js';

const router = express.Router();

/**
 * Cesión de factoring entre empresas relacionadas del mismo ERP: la cedente hace factoring con facturas emitidas a otra empresa del grupo,
 * la deudora acepta (su deuda pasa de la cedente al banco) y, cuando paga al banco, la cedente cierra su factura.
 * Aceptar, rechazar y cerrar son operaciones de Tesorería (como el resto de Tesorería Pendientes: solo autenticación); el reporte
 * de conciliación tiene su propio submódulo de permisos: 'conciliacion-relacionadas'.
 */

// Rutas fijas ANTES de /:id
router.get('/por-aceptar', autenticarJWT, cesionController.porAceptar);
router.get('/cierres-por-aplicar', autenticarJWT, cesionController.cierresPorAplicar);
router.post('/aplicar-cierres', autenticarJWT, cesionController.aplicarCierres);
router.get('/conciliacion', autenticarJWT, checkPermission('conciliacion-relacionadas', 'ver'), cesionController.conciliacion);

router.post('/:id/aceptar', autenticarJWT, cesionController.aceptar);
router.post('/:id/rechazar', autenticarJWT, cesionController.rechazar);
router.post('/:id/revertir-aceptacion', autenticarJWT, checkPermission('conciliacion-relacionadas', 'eliminar'), cesionController.revertirAceptacion);

export default router;
