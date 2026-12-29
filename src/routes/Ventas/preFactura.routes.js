import { Router } from 'express';
import * as preFacturaController from '../../controllers/Ventas/preFactura.controller.js';
import * as boleteoAutomaticoController from '../../controllers/Ventas/boleteoAutomatico.controller.js';
import { autenticarJWT } from '../../middlewares/authMiddleware.js';
import { checkPermission } from '../../middlewares/checkPermission.js';

const router = Router();

/**
 * Rutas para PreFactura
 * Ruta del submódulo: 'preFactura'
 * 
 * REGLA DE PERMISOS:
 * - Operaciones PROPIAS del modelo: permisos específicos (crear, editar, eliminar, ver)
 * - Operaciones que GENERAN recursos derivados (kardex, asientos, CxP): solo requieren 'ver'
 */

// Rutas específicas (DEBEN IR ANTES de las rutas con parámetros)
router.get(
  '/series-doc',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.obtenerSeriesDoc
);

router.get(
  '/exportar-registro-ventas-sunat',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.exportarRegistroVentasSUNAT
);

router.post(
  '/detalle-exportacion',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.listarDetalleExportacion
);

router.get(
  '/por-cliente',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.obtenerPreFacturasPorCliente
);

// Boleteo automático: crea PreFactura + detalle desde boletas ya emitidas (lotes)
router.post(
  '/boleteo-automatico',
  autenticarJWT,
  checkPermission('preFactura', 'crear'),
  boleteoAutomaticoController.importarBoletas
);

// ========================================
// RUTAS DE GENERACIÓN DE COMPROBANTES
// (Operaciones propias de PreFactura)
// ========================================
router.put(
  '/:id/partir',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.partirPreFactura
);

router.post(
  '/:id/facturar-negra',
  autenticarJWT,
  checkPermission('preFactura', 'crear'),
  preFacturaController.facturarPreFacturaNegra
);

router.post(
  '/:id/facturar-blanca',
  autenticarJWT,
  checkPermission('preFactura', 'crear'),
  preFacturaController.facturarPreFacturaBlanca
);

// ANTICIPOS DE CLIENTES: disponibles / aplicar / revertir
router.get('/:id/anticipos-disponibles', autenticarJWT, checkPermission('preFactura', 'ver'), preFacturaController.listarAnticiposDisponibles);
router.post('/:id/aplicar-anticipos', autenticarJWT, checkPermission('preFactura', 'editar'), preFacturaController.aplicarAnticipos);
router.post('/:id/revertir-anticipos', autenticarJWT, checkPermission('preFactura', 'editar'), preFacturaController.revertirAnticipos);

router.post(
  '/:id/aplicar-nota-credito',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.aplicarNotaCredito
);

router.post(
  '/:id/revertir-nota-credito',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.revertirNotaCredito
);

// NOTAS DE CRÉDITO: efecto en el ALMACÉN (ingreso de la mercadería devuelta al costo con que salió), independiente de la aplicación a la cuenta por cobrar
router.get(
  '/:id/almacen-nota-credito',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.analizarAlmacenNotaCredito
);

router.post(
  '/:id/almacen-nota-credito',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.generarAlmacenNotaCredito
);

router.post(
  '/:id/revertir-almacen-nota-credito',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.revertirAlmacenNotaCredito
);

router.get(
  '/:id/estado-nota-credito',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.obtenerEstadoNotaCredito
);

router.get(
  '/comprobante-archivo/:id/:tipo',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.descargarArchivoComprobante
);

router.put(
  '/:id/generar-comprobante',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.generarComprobanteElectronico
);

router.put(
  '/:id/aprobar',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.aprobar
);

// ========================================
// RUTAS DE KARDEX
// (Generan recursos derivados - solo requieren 'ver')
// ========================================
router.post(
  '/:id/generar-movimiento',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.generarMovimiento
);

router.post(
  '/:id/regenerar-kardex',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.regenerarKardex
);

// Despacho de stock: un movimiento de salida por almacén elegido, con kardex y saldos
router.post(
  '/:id/despachar-stock',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.despacharStock
);

// Eliminar el kardex de la venta: borra todos los movimientos de salida generados
router.delete(
  '/:id/despachar-stock',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.eliminarKardexVenta
);

// ========================================
// RUTAS DE ASIENTOS CONTABLES
// (Generan recursos derivados - solo requieren 'ver')
// ========================================
router.get(
  '/:id/borrador-asiento',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.generarBorradorAsiento
);

router.post(
  '/:id/guardar-asiento',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.guardarAsientoContable
);

router.put(
  '/:id/guardar-asiento',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.guardarAsientoContable
);

router.delete(
  '/:id/asiento/:asientoId',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.eliminarAsientoContable
);

// ========================================
// RUTAS CRUD PARA PREFACTURA
// (Operaciones propias del modelo)
// ========================================
router.get(
  '/',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.listar
);

router.get(
  '/:id',
  autenticarJWT,
  checkPermission('preFactura', 'ver'),
  preFacturaController.obtenerPorId
);

router.post(
  '/',
  autenticarJWT,
  checkPermission('preFactura', 'crear'),
  preFacturaController.crear
);

router.put("/actualizar-tipo-operacion-sunat-masivo", preFacturaController.actualizarTipoOperacionSunatMasivo);
router.put("/actualizar-tipo-afectacion-igv-masivo", preFacturaController.actualizarTipoAfectacionIGVMasivo);
router.put("/actualizar-unidad-negocio-masivo", preFacturaController.actualizarUnidadNegocioMasivo);

router.put(
  '/:id',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.actualizar
);

router.delete(
  '/:id',
  autenticarJWT,
  checkPermission('preFactura', 'eliminar'),
  preFacturaController.eliminar
);

router.put(
  '/:id/anular',
  autenticarJWT,
  checkPermission('preFactura', 'eliminar'),
  preFacturaController.anular
);

router.put(
  '/:id/reactivar',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.reactivarDocumento
);

// Actualizar SOLO tipo de cambio (Regeneración Masiva Ventas - FASE 0)
router.put(
  '/:id/tipo-cambio',
  autenticarJWT,
  checkPermission('preFactura', 'editar'),
  preFacturaController.actualizarTipoCambio
);


export default router;