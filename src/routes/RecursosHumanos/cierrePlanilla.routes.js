import { Router } from 'express';
import * as controller from '../../controllers/RecursosHumanos/cierrePlanilla.controller.js';
import { checkPermission } from '../../middlewares/checkPermission.js';

const router = Router();

/**
 * Cierre mensual de planillas y cronograma de vencimientos (monta en /recursos-humanos/cierre-planilla).
 * Decisión del propietario: usan el MISMO permiso del módulo de Planillas, que se otorga a mano en los accesos del usuario:
 *  - ver (consultar): quien puede ver Planillas.
 *  - editar (contabilizar el mes, revertir el cierre, cargar o borrar vencimientos): quien puede editar Planillas.
 * No tienen submódulo propio: el asiento del cierre se origina en el submódulo Planillas y se reconoce por CierrePlanilla.asientoContableId.
 */
const RUTA = 'planilla';

router.get('/', checkPermission(RUTA, 'ver'), controller.listar);
router.get('/vista-previa', checkPermission(RUTA, 'ver'), controller.vistaPrevia);
router.post('/', checkPermission(RUTA, 'editar'), controller.contabilizar);
router.delete('/:id', checkPermission(RUTA, 'editar'), controller.revertir);

router.get('/cronograma', checkPermission(RUTA, 'ver'), controller.listarCronograma);
router.post('/cronograma', checkPermission(RUTA, 'editar'), controller.guardarVencimiento);
router.post('/cronograma/importar', checkPermission(RUTA, 'editar'), controller.importarCronograma);
router.delete('/cronograma/:id', checkPermission(RUTA, 'editar'), controller.eliminarVencimiento);

export default router;
