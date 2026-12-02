import { Router } from 'express';
import * as controller from '../../controllers/RecursosHumanos/asistencia.controller.js';
import { checkPermission } from '../../middlewares/checkPermission.js';

const router = Router();

/**
 * Control de asistencia de RRHH (monta en /recursos-humanos/asistencia). Usa el permiso del módulo de Planillas:
 * ver = consultar; editar = configurar el calendario y los horarios, resolver faltas y decidir compensaciones.
 */
const RUTA = 'planilla';
const ver = checkPermission(RUTA, 'ver');
const editar = checkPermission(RUTA, 'editar');

router.get('/calendario', ver, controller.obtenerCalendario);
router.put('/calendario', editar, controller.guardarCalendario);

router.get('/horarios', ver, controller.listarHorarios);
router.post('/horarios', editar, controller.guardarHorario);
router.get('/horarios/asignaciones', ver, controller.listarAsignaciones);
router.post('/horarios/asignar', editar, controller.asignarHorario);
router.delete('/horarios/:id', editar, controller.eliminarHorario);

router.get('/faltas', ver, controller.faltasPorResolver);
router.post('/resoluciones', editar, controller.resolverAsistencia);
router.delete('/resoluciones', editar, controller.quitarResolucion);

router.get('/compensaciones', ver, controller.compensacionesPendientes);
router.post('/compensaciones/decidir', editar, controller.decidirCompensacion);

export default router;
