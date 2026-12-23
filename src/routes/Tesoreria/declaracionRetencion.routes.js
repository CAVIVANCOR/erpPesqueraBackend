import express from 'express';
import * as retencionBloqueController from '../../controllers/Tesoreria/declaracionRetencion.controller.js';
import { autenticarJWT } from '../../middlewares/authMiddleware.js';
import { checkPermission } from '../../middlewares/checkPermission.js';

const router = express.Router();

/**
 * Retenciones del IGV: comprobante por proveedor y pago a SUNAT en bloque (PDT 626). Submódulo de permisos: 'retencion' (Comprobantes de Retención).
 * Consultas: ver. Asignar comprobante, copiar su PDF y generar el pago en bloque: crear. Quitar comprobante y anular el pago en bloque: eliminar.
 */
router.get('/comprobantes-pendientes', autenticarJWT, checkPermission('retencion', 'ver'), retencionBloqueController.comprobantesPendientes);
router.get('/', autenticarJWT, checkPermission('retencion', 'ver'), retencionBloqueController.listar);
router.post('/asignar-comprobante', autenticarJWT, checkPermission('retencion', 'crear'), retencionBloqueController.asignarComprobante);
router.post('/quitar-comprobante', autenticarJWT, checkPermission('retencion', 'eliminar'), retencionBloqueController.quitarComprobante);
router.put('/sincronizar-pdf/:retencionId', autenticarJWT, checkPermission('retencion', 'crear'), retencionBloqueController.sincronizarPdfComprobante);
router.post('/', autenticarJWT, checkPermission('retencion', 'crear'), retencionBloqueController.generarPagoEnBloque);
router.post('/:id/anular', autenticarJWT, checkPermission('retencion', 'eliminar'), retencionBloqueController.anular);

export default router;
