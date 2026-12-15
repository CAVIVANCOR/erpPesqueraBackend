import express from 'express';
import * as liquidacionController from '../../controllers/Contabilidad/liquidacionImpuesto.controller.js';
import { autenticarJWT } from '../../middlewares/authMiddleware.js';
import { checkPermission } from '../../middlewares/checkPermission.js';

const router = express.Router();

/**
 * Liquidación mensual de impuestos (IGV y Renta). Submódulo de permisos: 'liquidacion-impuestos'.
 * Ver / calcular / guardar importes / porcentaje de Renta: ver, crear, editar. Aprobar: 'aprobar'. Reabrir: 'reactivar'. Eliminar un borrador: 'eliminar'.
 */

// Rutas fijas ANTES de /:id
router.get('/porcentajes-renta', autenticarJWT, checkPermission('liquidacion-impuestos', 'ver'), liquidacionController.listarPorcentajesRenta);
router.post('/porcentajes-renta', autenticarJWT, checkPermission('liquidacion-impuestos', 'crear'), liquidacionController.crearPorcentajeRenta);
router.post('/calcular', autenticarJWT, checkPermission('liquidacion-impuestos', 'crear'), liquidacionController.calcular);

router.get('/', autenticarJWT, checkPermission('liquidacion-impuestos', 'ver'), liquidacionController.listar);
router.get('/:id', autenticarJWT, checkPermission('liquidacion-impuestos', 'ver'), liquidacionController.obtener);
router.get('/:id/documentos', autenticarJWT, checkPermission('liquidacion-impuestos', 'ver'), liquidacionController.documentos);
router.put('/:id', autenticarJWT, checkPermission('liquidacion-impuestos', 'editar'), liquidacionController.actualizar);
router.post('/:id/aprobar', autenticarJWT, checkPermission('liquidacion-impuestos', 'aprobar'), liquidacionController.aprobar);
router.post('/:id/reabrir', autenticarJWT, checkPermission('liquidacion-impuestos', 'reactivar'), liquidacionController.reabrir);
router.delete('/:id', autenticarJWT, checkPermission('liquidacion-impuestos', 'eliminar'), liquidacionController.eliminar);

export default router;
