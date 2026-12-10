import { Router } from 'express';
import * as descargaFaenaPescaController from '../../controllers/Pesca/descargaFaenaPesca.controller.js';

const router = Router();

// Rutas CRUD para DescargaFaenaPesca
router.get('/', descargaFaenaPescaController.listar);
router.get('/faena/:faenaPescaId', descargaFaenaPescaController.obtenerPorFaena);
router.get('/temporada/:temporadaId', descargaFaenaPescaController.obtenerPorTemporada);
router.get('/pendientes-facturar', descargaFaenaPescaController.listarPendientesFacturar);
router.get('/reporte-facturacion/temporada/:temporadaId', descargaFaenaPescaController.reporteFacturacionDescargas);
router.get('/:id', descargaFaenaPescaController.obtenerPorId);
router.post('/', descargaFaenaPescaController.crear);
router.put('/:id', descargaFaenaPescaController.actualizar);
router.delete('/:id', descargaFaenaPescaController.eliminar);

// Ruta para finalizar descarga con movimientos de almacén
router.post('/:id/finalizar-con-movimientos', descargaFaenaPescaController.finalizarDescargaConMovimientos);

// Las descargas que liquida una prefactura de orden de servicio se ligan a la venta
router.post('/ligar-prefactura', descargaFaenaPescaController.ligarDescargasPreFactura);

// Rutas para gestión de movimientos de almacén
router.delete('/:id/movimientos', descargaFaenaPescaController.eliminarMovimientosDescarga);
router.post('/:id/regenerar-movimientos', descargaFaenaPescaController.regenerarMovimientosDescarga);

export default router;