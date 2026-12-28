import { Router } from 'express';
import * as libroCajaBancosController from '../../controllers/Contabilidad/libroCajaBancos.controller.js';
import { autenticarJWT } from '../../middlewares/authMiddleware.js';
import { checkPermission } from '../../middlewares/checkPermission.js';

const router = Router();

/**
 * Libro de Caja y Bancos OFICIAL (desde asientos): Formato 1.1 (efectivo) y 1.2 (cuenta corriente), según ?formato=.
 * Se emite desde Movimientos de Caja: submódulo de permisos 'movimientoCaja', acción 'ver'.
 */
router.get('/', autenticarJWT, checkPermission('movimientoCaja', 'ver'), libroCajaBancosController.generar);
// Mismo formato armado desde Tesorería (para cruzar con el libro oficial) y la conciliación entre ambos
router.get('/control-tesoreria', autenticarJWT, checkPermission('movimientoCaja', 'ver'), libroCajaBancosController.controlTesoreria);
router.get('/conciliacion', autenticarJWT, checkPermission('movimientoCaja', 'ver'), libroCajaBancosController.conciliacion);

export default router;
