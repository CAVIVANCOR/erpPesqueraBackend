import { Router } from 'express';
import * as planillaController from '../../controllers/RecursosHumanos/planilla.controller.js';

const router = Router();

router.get('/', planillaController.listar);
router.get('/afpnet', planillaController.obtenerDatosAfpnet);
router.get('/plame', planillaController.obtenerDatosPlame);
router.get('/boleta-mensual', planillaController.boletaMensual);
// Días laborados por trabajador al armar la planilla (DEBE IR ANTES DE /:id)
router.get('/reporte-tardanzas', planillaController.reporteTardanzas);
router.get('/dias-laborados', planillaController.diasLaborados);
router.put('/dias-laborados', planillaController.guardarDiasLaborados);
// Turnos adicionales (doble turno de vigilancia) por trabajador y día
router.put('/turnos-adicionales', planillaController.guardarTurnosAdicionales);
router.get('/:id/marcaciones', planillaController.marcaciones);
router.get('/:id', planillaController.obtenerPorId);
router.post('/', planillaController.generar);
router.post('/liquidacion', planillaController.generarLiquidacion);
router.put('/conceptos/:conceptoId', planillaController.corregirConcepto);
router.post('/:id/ajustes', planillaController.cargarAjustes);
router.post('/:id/regenerar', planillaController.regenerar);
router.post('/:id/aprobar-jefe-personal', planillaController.aprobarJefePersonal);
router.post('/:id/aprobar-gerencia', planillaController.aprobarGerencia);
router.post('/:id/reabrir', planillaController.reabrir);
router.post('/:id/revertir-aprobacion', planillaController.revertirAprobacionGerencia);
router.delete('/:id', planillaController.eliminar);

export default router;
