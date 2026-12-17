import { Router } from 'express';
import * as controller from '../../controllers/Pesca/liquidacionPescaConsumo.controller.js';

const router = Router();

// Rutas fijas primero: la liquidación se identifica por novedad + embarcación
router.get('/novedad/:novedadId', controller.listarPorNovedad);
router.get('/novedad/:novedadId/resumen', controller.resumenNovedad);
router.get('/novedad/:novedadId/datos-reportes', controller.datosReportes);
router.get('/novedad/:novedadId/embarcacion/:embarcacionId', controller.obtener);
router.post('/novedad/:novedadId/embarcacion/:embarcacionId/calcular', controller.calcular);
router.put('/novedad/:novedadId/embarcacion/:embarcacionId', controller.guardar);
router.delete('/novedad/:novedadId/embarcacion/:embarcacionId', controller.eliminar);

// Liquidaciones parciales: las faenas y gastos disponibles, el cálculo en vivo, crear, consultar, guardar y eliminar
router.get('/novedad/:novedadId/embarcacion/:embarcacionId/parciales/disponibles', controller.disponiblesParcial);
router.post('/novedad/:novedadId/embarcacion/:embarcacionId/parciales/calcular', controller.calcularParcial);
router.post('/novedad/:novedadId/embarcacion/:embarcacionId/parciales', controller.crearParcial);
router.get('/parcial/:id', controller.obtenerParcial);
router.put('/parcial/:id', controller.guardarParcial);
router.delete('/parcial/:id', controller.eliminarParcial);

export default router;
