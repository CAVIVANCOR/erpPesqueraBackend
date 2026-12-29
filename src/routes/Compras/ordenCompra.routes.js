import { Router } from 'express';
import * as ordenCompraController from '../../controllers/Compras/ordenCompra.controller.js';
import { autenticarJWT } from '../../middlewares/authMiddleware.js';
import { checkPermission } from '../../middlewares/checkPermission.js';

const router = Router();

/**
 * Rutas para OrdenCompra
 * Ruta del submódulo: 'ordenCompra'
 * 
 * REGLA DE PERMISOS:
 * - Operaciones PROPIAS del modelo: permisos específicos (crear, editar, eliminar, ver)
 * - Operaciones que GENERAN recursos derivados (kardex, asientos, CxP): solo requieren 'ver'
 */

// Rutas específicas (DEBEN IR ANTES de las rutas con parámetros)
router.post(
  '/generar-desde-requerimiento',
  autenticarJWT,
  checkPermission('ordenCompra', 'crear'),
  ordenCompraController.generarDesdeRequerimiento
);



// Ruta específica para selector de documento afectado (NC/ND)
router.get(
  '/por-proveedor',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.obtenerOrdenesCompraPorProveedor
);

// Ruta de exportación SUNAT (DEBE IR ANTES DE /:id)
router.get(
  '/exportar-registro-compras-sunat',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.exportarRegistroComprasSUNAT
);

// Detalle completo por ids para Excel/PDF de la pantalla (DEBE IR ANTES DE /:id)
router.post(
  '/detalle-exportacion',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.listarDetalleExportacion
);

// Compras elegibles para el Registro de Compras (DEBE IR ANTES DE /:id)
router.get(
  '/registro-compras/elegibles',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.obtenerElegiblesRegistroCompras
);

// Declarar / reabrir el periodo del Registro de Compras (marca el IGV usado) e IGV por vencer (ANTES DE /:id)
router.post(
  '/registro-compras/declarar',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.declararPeriodoRegistroCompras
);
router.post(
  '/registro-compras/reabrir',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.reabrirPeriodoRegistroCompras
);
router.post(
  '/igv-usado/establecer',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.establecerCreditoFiscalCompras
);
router.post(
  '/igv-usado/hasta-periodo',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.marcarIgvUsadoHastaPeriodo
);
router.get(
  '/igv-por-vencer',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.obtenerIgvPorVencer
);


// ========================================
// RUTAS CRUD PARA ORDENCOMPRA
// (Operaciones propias del modelo)
// ========================================
router.get(
  '/',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.listar
);

router.get(
  '/:id',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.obtenerPorId
);

router.post(
  '/',
  autenticarJWT,
  checkPermission('ordenCompra', 'crear'),
  ordenCompraController.crear
);

// ========================================
// RUTAS DE ASIGNACIÓN MASIVA
// (Operaciones propias del modelo)
// ========================================

/**
 * PUT /api/ordenes-compra/asignar-centro-costo-masivo
 * Asigna un centro de costo a múltiples órdenes de compra seleccionadas
 * Body: { centroCostoId: number, ordenesIds: number[] }
 */
router.put(
  '/asignar-centro-costo-masivo',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.asignarCentroCostoMasivo
);

/**
 * PUT /api/ordenes-compra/asignar-activo-masivo
 * Asigna un activo a múltiples órdenes de compra seleccionadas
 * Actualiza el campo activoAfectoId en todos los registros especificados
 * 
 * PROPÓSITO: Permite identificar a qué activo pertenece el gasto de cada orden de compra,
 * facilitando la trazabilidad de gastos que afectan activos específicos de la empresa.
 * 
 * Body: { activoId: number, ordenesIds: number[] }
 * Response: { success: boolean, count: number, message: string }
 */
router.put(
  '/asignar-activo-masivo',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.asignarActivoMasivo
);

router.put(
  '/:id',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.actualizar
);


router.delete(
  '/:id',
  autenticarJWT,
  checkPermission('ordenCompra', 'eliminar'),
  ordenCompraController.eliminar
);

// ========================================
// RUTAS PARA OPERACIONES ESPECIALES
// (Operaciones propias del modelo)
// ========================================
router.post(
  '/:id/aprobar',
  autenticarJWT,
  checkPermission('ordenCompra', 'aprobar'),
  ordenCompraController.aprobar
);

router.post(
  '/:id/anular',
  autenticarJWT,
  checkPermission('ordenCompra', 'eliminar'),
  ordenCompraController.anular
);

// Reactivar Orden de Compra
router.put(
  '/:id/reactivar',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.reactivarDocumentoOrdenCompra
);

// Actualizar SOLO tipo de cambio (Regeneración Masiva - FASE 0)
router.put(
  '/:id/tipo-cambio',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.actualizarTipoCambio
);

// ========================================
// RUTAS DE KARDEX
// (Generan recursos derivados - solo requieren 'ver')
// ========================================
router.post(
  '/:id/generar-movimiento',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.generarMovimiento
);

router.post(
  '/:id/generar-kardex',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.generarKardex
);

router.get(
  '/:id/recepciones',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.obtenerRecepciones
);

// Eliminar un ingreso de almacén de la orden: exige el permiso de eliminar movimientos de almacén
router.delete(
  '/:id/ingresos/:movimientoId',
  autenticarJWT,
  checkPermission('movimientoAlmacen', 'eliminar'),
  ordenCompraController.eliminarIngreso
);

router.post(
  '/:id/regenerar-kardex',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.regenerarKardex
);

// ========================================
// RUTA DE PARTICIÓN
// (Operación propia del modelo)
// ========================================
router.put(
  '/:id/partir',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.partirOrdenCompra
);

// ========================================
// NOTAS DE CRÉDITO: APLICAR / REVERTIR (CANJE) Y ESTADO
// ========================================
router.post(
  '/:id/aplicar-nota-credito',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.aplicarNotaCredito
);

// ANTICIPOS A PROVEEDORES: disponibles / aplicar / revertir
router.get(
  '/:id/anticipos-disponibles',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.listarAnticiposDisponibles
);

router.post(
  '/:id/aplicar-anticipos',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.aplicarAnticipos
);

router.post(
  '/:id/revertir-anticipos',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.revertirAnticipos
);

router.post(
  '/:id/revertir-nota-credito',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.revertirNotaCredito
);

// NOTAS DE CRÉDITO: efecto en el ALMACÉN (salida al costo de la factura o ajuste de costo), independiente de la aplicación a la cuenta por pagar
router.get(
  '/:id/almacen-nota-credito',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.analizarAlmacenNotaCredito
);

router.post(
  '/:id/almacen-nota-credito',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.generarAlmacenNotaCredito
);

router.post(
  '/:id/revertir-almacen-nota-credito',
  autenticarJWT,
  checkPermission('ordenCompra', 'editar'),
  ordenCompraController.revertirAlmacenNotaCredito
);

router.get(
  '/:id/estado-nota-credito',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.obtenerEstadoNotaCredito
);

// ========================================
// RUTA DE GENERACIÓN DE CXP
// (Genera recurso derivado - solo requiere 'ver')
// ========================================
router.post(
  '/:id/generar-cxp',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.generarCuentaPorPagar
);

// ========================================
// RUTAS DE ASIENTOS CONTABLES
// (Generan recursos derivados - solo requieren 'ver')
// ========================================
router.get(
  '/:id/borrador-asiento',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.generarBorradorAsiento
);

router.get(
  '/:id/asiento-destino-centro-costo',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.generarAsientoDestinoCentroCosto
);

router.post(
  '/:id/guardar-asiento',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.guardarAsientoContable
);

// ⭐ NUEVO: Ruta PUT para actualizar asiento existente
router.put(
  '/:id/guardar-asiento',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.guardarAsientoContable
);


// ========================================
// RUTA DE ELIMINAR ASIENTO
// (Elimina recurso derivado - solo requiere 'ver')
// ========================================
router.delete(
  '/:id/asiento/:asientoId',
  autenticarJWT,
  checkPermission('ordenCompra', 'ver'),
  ordenCompraController.eliminarAsientoContable
);

export default router;