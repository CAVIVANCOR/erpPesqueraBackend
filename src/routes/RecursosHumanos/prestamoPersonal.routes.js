import { Router } from 'express';
import * as controller from '../../controllers/RecursosHumanos/prestamoPersonal.controller.js';

const router = Router();

// Rutas fijas primero: "/:id" las capturaría
router.get('/pendientes-tesoreria', controller.pendientesTesoreria);
router.get('/deudas-cruce', controller.deudasParaCruce);
router.get('/honorarios-cruce', controller.honorariosParaCruce);
router.post('/simular', controller.simular);
router.post('/desembolsar', controller.desembolsar);
router.post('/cobrar', controller.cobrar);
router.get('/cobros/:cobroId/plan', controller.planReversionCobroCruce);
router.post('/cobros/:cobroId/revertir', controller.revertirCobroCruce);

router.get('/', controller.listar);
router.post('/', controller.crear);
router.get('/:id', controller.obtenerPorId);
router.put('/:id', controller.actualizar);
router.post('/:id/aprobar', controller.aprobar);
router.post('/:id/anular', controller.anular);
router.delete('/:id', controller.eliminar);

export default router;
