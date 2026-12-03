import { Router } from 'express';
import * as controller from '../../controllers/RecursosHumanos/cierrePlanilla.controller.js';
import { checkPermission } from '../../middlewares/checkPermission.js';

const router = Router();

/**
 * Cierre mensual de planillas y vencimientos tributarios de la empresa (monta en /recursos-humanos/cierre-planilla).
 * Decisión del propietario: usan el MISMO permiso del módulo de Planillas, que se otorga a mano en los accesos del usuario:
 *  - ver (consultar): quien puede ver Planillas.
 *  - editar (contabilizar el mes, revertir el cierre): quien puede editar Planillas.
 * No tienen submódulo propio: el asiento del cierre se origina en el submódulo Planillas y se reconoce por CierrePlanilla.asientoContableId.
 */
const RUTA = 'planilla';

router.get('/', checkPermission(RUTA, 'ver'), controller.listar);
router.get('/vista-previa', checkPermission(RUTA, 'ver'), controller.vistaPrevia);
router.post('/', checkPermission(RUTA, 'editar'), controller.contabilizar);
router.delete('/:id', checkPermission(RUTA, 'editar'), controller.revertir);

// Provisiones de beneficios por trabajador y sus saldos iniciales (provisión acumulada de años anteriores)
router.get('/provisiones', checkPermission(RUTA, 'ver'), controller.listarProvisiones);
router.post('/provisiones/saldos-iniciales/desde-deudas', checkPermission(RUTA, 'editar'), controller.cargarSaldosInicialesDesdeDeudas);
router.post('/provisiones/saldos-iniciales', checkPermission(RUTA, 'editar'), controller.cargarSaldosIniciales);

// Los vencimientos tributarios son datos de la empresa y se cargan en su ficha: usan el permiso del módulo Empresas
const RUTA_EMPRESA = 'empresas';
router.get('/vencimientos', checkPermission(RUTA_EMPRESA, 'ver'), controller.obtenerVencimientos);
router.put('/vencimientos', checkPermission(RUTA_EMPRESA, 'editar'), controller.guardarVencimientos);
router.post('/vencimientos/copiar', checkPermission(RUTA_EMPRESA, 'editar'), controller.copiarVencimientos);

export default router;
