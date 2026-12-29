import ordenCompraService from '../../services/Compras/ordenCompra.service.js';
import * as notaCreditoAlmacenCompraService from "../../services/Compras/notaCreditoAlmacenCompra.service.js";
import toJSONBigInt from '../../utils/toJSONBigInt.js';

/**
 * Controlador para OrdenCompra
 * Documentado en español.
 */

// Sin parámetros devuelve la lista histórica completa; con empresaId, desde, hasta y/o tipoLibro filtra en el servidor
export async function listar(req, res, next) {
  try {
    const { empresaId, desde, hasta, tipoLibro } = req.query;
    const ordenes = await ordenCompraService.listar({ empresaId, desde, hasta, tipoLibro });
    res.json(toJSONBigInt(ordenes));
  } catch (err) {
    next(err);
  }
}

// Detalle completo de las órdenes indicadas (ids) para Excel/PDF: la lista de la pantalla es liviana
export async function listarDetalleExportacion(req, res, next) {
  try {
    const ordenes = await ordenCompraService.listarDetalleExportacion(req.body?.ids);
    res.json(toJSONBigInt(ordenes));
  } catch (err) {
    next(err);
  }
}

export async function obtenerPorId(req, res, next) {
  try {
    const id = Number(req.params.id);
    const orden = await ordenCompraService.obtenerPorId(id);
    res.json(toJSONBigInt(orden));
  } catch (err) {
    next(err);
  }
}

export async function crear(req, res, next) {
  try {
    const nuevo = await ordenCompraService.crear(req.body);
    res.status(201).json(toJSONBigInt(nuevo));
  } catch (err) {
    next(err);
  }
}

export async function actualizar(req, res, next) {
  try {
    const id = Number(req.params.id);
    const actualizado = await ordenCompraService.actualizar(id, req.body);
    res.json(toJSONBigInt(actualizado));
  } catch (err) {
    next(err);
  }
}

export async function eliminar(req, res, next) {
  try {
    const id = Number(req.params.id);
    const usuarioId = req.user?.id ? BigInt(req.user.id) : null;
    const resultado = await ordenCompraService.eliminar(id, usuarioId, null, { confirmarEliminarMovimientos: ["1", "true"].includes(String(req.query.confirmarMovimientos)) });
    res.status(200).json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Aprueba una orden de compra
 */
export async function aprobar(req, res, next) {
  try {
    const id = Number(req.params.id);
    const aprobado = await ordenCompraService.aprobar(id);
    res.json(toJSONBigInt(aprobado));
  } catch (err) {
    next(err);
  }
}

/**
 * Anula una orden de compra
 */
export async function anular(req, res, next) {
  try {
    const id = Number(req.params.id);
    const anulado = await ordenCompraService.anular(id);
    res.json(toJSONBigInt(anulado));
  } catch (err) {
    next(err);
  }
}


/**
 * Reactivar Orden de Compra
 * PUT /api/ordenes-compra/:id/reactivar
 */
export async function reactivarDocumentoOrdenCompra(req, res, next) {
  try {
    const id = Number(req.params.id);
    const usuarioId = req.user?.id;

    const resultado = await ordenCompraService.reactivarDocumentoOrdenCompra(
      id,
      usuarioId ? Number(usuarioId) : null
    );

    res.status(200).json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}


/**
 * Genera un MovimientoAlmacen desde una Orden de Compra aprobada
 */
export async function generarMovimiento(req, res, next) {
  try {
    const id = Number(req.params.id);
    const usuarioId = req.user?.id;
    const datosKardex = req.body;

    if (!usuarioId) {
      return res.status(401).json({ error: 'Usuario no autenticado' });
    }

    const resultado = await ordenCompraService.generarKardex(
      id,
      datosKardex,
      Number(usuarioId)
    );
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Genera el kardex (movimiento de almacén) desde una Orden de Compra aprobada
 */
export async function generarKardex(req, res, next) {
  try {
    const id = Number(req.params.id);
    const usuarioId = req.user?.id;

    if (!usuarioId) {
      return res.status(401).json({ error: 'Usuario no autenticado' });
    }

    const resultado = await ordenCompraService.generarKardex(id, Number(usuarioId));
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Genera una Orden de Compra desde un Requerimiento aprobado
 */
export async function generarDesdeRequerimiento(req, res, next) {
  try {
    const { requerimientoCompraId } = req.body;
    const orden = await ordenCompraService.generarDesdeRequerimiento(requerimientoCompraId);
    res.status(201).json(toJSONBigInt(orden));
  } catch (err) {
    next(err);
  }
}

export const obtenerRecepciones = async (req, res, next) => {
  try {
    const resultado = await ordenCompraService.obtenerRecepciones(Number(req.params.id), {
      excluirMovimientoId: req.query.excluirMovimientoId || null,
    });
    res.json(toJSONBigInt(resultado));
  } catch (error) {
    next(error);
  }
};

export const eliminarIngreso = async (req, res, next) => {
  try {
    const resultado = await ordenCompraService.eliminarIngresoOrdenCompra(Number(req.params.id), req.params.movimientoId);
    res.json(toJSONBigInt(resultado));
  } catch (error) {
    next(error);
  }
};

export const regenerarKardex = async (req, res, next) => {
  try {
    const { id } = req.params;
    const usuarioId = req.user?.id;

    if (!usuarioId) {
      return res.status(401).json({ error: 'Usuario no autenticado' });
    }

    // Con el diálogo (almacén, direcciones, concepto...): se elimina el movimiento actual y se crea el nuevo con lo elegido.
    // Sin datos (regeneración masiva): se rehace con los datos del movimiento actual y de la orden.
    const resultado = req.body?.almacenId
      ? await ordenCompraService.regenerarKardexConDatos(Number(id), req.body, Number(usuarioId))
      : await ordenCompraService.regenerarKardex(Number(id), Number(usuarioId));

    res.json(toJSONBigInt(resultado));
  } catch (error) {
    next(error);
  }
};

/**
 * Particionar OrdenCompra: Clona en DOS copias idénticas con estado PENDIENTE
 * PUT /api/ordenes-compra/:id/partir
 */
export async function partirOrdenCompra(req, res, next) {
  try {
    const id = Number(req.params.id);
    const resultado = await ordenCompraService.partirOrdenCompra(id);

    res.status(200).json(toJSONBigInt({
      success: true,
      mensaje: resultado.mensaje,
      data: resultado
    }));
  } catch (err) {
    next(err);
  }
}

/**
 * Aplica una Nota de Crédito de compra a su documento afecto (canje por NC)
 * POST /api/ordenes-compra/:id/aplicar-nota-credito
 */
export async function aplicarNotaCredito(req, res, next) {
  try {
    const id = Number(req.params.id);
    const resultado = await ordenCompraService.aplicarNotaCredito(id, req.user?.id);
    res.status(200).json(toJSONBigInt({
      success: true,
      mensaje: "Nota de crédito aplicada al documento afecto",
      data: resultado
    }));
  } catch (err) {
    next(err);
  }
}

/**
 * Anticipos pagados y sin aplicar que se pueden descontar en esta factura final
 * GET /api/ordenes-compra/:id/anticipos-disponibles
 */
export async function listarAnticiposDisponibles(req, res, next) {
  try {
    const resultado = await ordenCompraService.listarAnticiposDisponibles(Number(req.params.id));
    res.status(200).json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Descuenta anticipos en una factura final (línea negativa por anticipo)
 * POST /api/ordenes-compra/:id/aplicar-anticipos   body: { anticipoIds: [] }
 */
export async function aplicarAnticipos(req, res, next) {
  try {
    const resultado = await ordenCompraService.aplicarAnticipos(Number(req.params.id), req.body?.anticipoIds);
    res.status(200).json(toJSONBigInt({ success: true, mensaje: "Anticipos aplicados a la factura", data: resultado }));
  } catch (err) {
    next(err);
  }
}

/**
 * Revierte los anticipos descontados en una factura final
 * POST /api/ordenes-compra/:id/revertir-anticipos
 */
export async function revertirAnticipos(req, res, next) {
  try {
    const resultado = await ordenCompraService.revertirAnticipos(Number(req.params.id));
    res.status(200).json(toJSONBigInt({ success: true, mensaje: "Anticipos revertidos", data: resultado }));
  } catch (err) {
    next(err);
  }
}

/**
 * Revierte la aplicación de una Nota de Crédito de compra
 * POST /api/ordenes-compra/:id/revertir-nota-credito
 */
export async function revertirNotaCredito(req, res, next) {
  try {
    const id = Number(req.params.id);
    const resultado = await ordenCompraService.revertirNotaCredito(id, req.user?.id);
    res.status(200).json(toJSONBigInt({
      success: true,
      mensaje: "Aplicación de la nota de crédito revertida",
      data: resultado
    }));
  } catch (err) {
    next(err);
  }
}

/**
 * Estado de aplicación de una Nota de Crédito de compra
 * GET /api/ordenes-compra/:id/estado-nota-credito
 */
export async function obtenerEstadoNotaCredito(req, res, next) {
  try {
    const id = Number(req.params.id);
    const resultado = await ordenCompraService.obtenerEstadoAplicacionNotaCredito(id);
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Qué debe hacerse en el almacén con una nota de crédito de compra (según su motivo): salida al costo de la factura, ajuste de costo o nada
 * GET /api/ordenes-compra/:id/almacen-nota-credito
 */
export async function analizarAlmacenNotaCredito(req, res, next) {
  try {
    const resultado = await notaCreditoAlmacenCompraService.analizarNotaCreditoAlmacen(Number(req.params.id));
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Genera el movimiento de almacén de la nota de crédito
 * POST /api/ordenes-compra/:id/almacen-nota-credito   body: { lineas: [{ detalleIngresoId, cantidad }], fecha, observaciones }
 */
export async function generarAlmacenNotaCredito(req, res, next) {
  try {
    const resultado = await notaCreditoAlmacenCompraService.generarMovimientoAlmacenNC(Number(req.params.id), req.body || {}, req.user?.id);
    res.status(200).json(toJSONBigInt({ success: true, mensaje: resultado.mensaje, data: resultado }));
  } catch (err) {
    next(err);
  }
}

/**
 * Revierte el movimiento de almacén de la nota de crédito
 * POST /api/ordenes-compra/:id/revertir-almacen-nota-credito
 */
export async function revertirAlmacenNotaCredito(req, res, next) {
  try {
    const resultado = await notaCreditoAlmacenCompraService.revertirMovimientoAlmacenNC(Number(req.params.id));
    res.status(200).json(toJSONBigInt({ success: true, mensaje: resultado.mensaje, data: resultado }));
  } catch (err) {
    next(err);
  }
}

/**
 * Generar CuentaPorPagar desde OrdenCompra
 * POST /api/ordenes-compra/:id/generar-cxp
 */
export async function generarCuentaPorPagar(req, res, next) {
  try {
    const id = Number(req.params.id);
    const resultado = await ordenCompraService.generarCuentaPorPagar(id);

    res.status(200).json(toJSONBigInt({
      success: true,
      mensaje: resultado.mensaje,
      data: resultado
    }));
  } catch (err) {
    next(err);
  }
}

/**
 * Generar borrador de asiento contable para OrdenCompra
 * GET /api/ordenes-compra/:id/borrador-asiento
 */
export async function generarBorradorAsiento(req, res, next) {
  try {
    const id = Number(req.params.id);
    const borrador = await ordenCompraService.generarBorradorAsiento(id);

    res.status(200).json(toJSONBigInt({
      success: true,
      data: borrador
    }));
  } catch (err) {
    next(err);
  }
}

/**
 * Generar asiento de destino centro de costo para OrdenCompra
 * GET /api/ordenes-compra/:id/asiento-destino-centro-costo
 */
export async function generarAsientoDestinoCentroCosto(req, res, next) {
  try {
    const id = Number(req.params.id);
    const borrador = await ordenCompraService.generarAsientoDestinoCentroCosto(id);

    if (!borrador) {
      return res.status(200).json(toJSONBigInt({
        success: false,
        message: "No se generó asiento de destino (NC, SI o sin centro de costo)"
      }));
    }

    res.status(200).json(toJSONBigInt({
      success: true,
      data: borrador
    }));
  } catch (err) {
    next(err);
  }
}

/**
 * Guardar asiento contable editado para OrdenCompra
 * POST /api/ordenes-compra/:id/guardar-asiento
 */
export async function guardarAsientoContable(req, res, next) {
  try {
    const id = Number(req.params.id);
    // Extraer asientoData correctamente
    let asientoData = req.body.asientoData || req.body;

    // Si viene envuelto en { success: true, data: {...} }, extraer data
    if (asientoData.success && asientoData.data) {
      asientoData = asientoData.data;
    }
    const creadoPor = req.usuario?.id ? Number(req.usuario.id) : null;

    const asiento = await ordenCompraService.guardarAsientoContable(
      id,
      asientoData,
      creadoPor
    );

    res.status(200).json(toJSONBigInt({
      success: true,
      mensaje: "Asiento contable guardado exitosamente",
      data: asiento
    }));
  } catch (err) {
    next(err);
  }
}

/**
 * Eliminar asiento contable de OrdenCompra
 * DELETE /api/ordenes-compra/asiento/:asientoId
 */
export async function eliminarAsientoContable(req, res, next) {
  try {
    const asientoId = Number(req.params.asientoId);
    await ordenCompraService.eliminarAsientoContable(asientoId);

    res.status(200).json(toJSONBigInt({
      success: true,
      mensaje: "Asiento contable eliminado exitosamente"
    }));
  } catch (err) {
    next(err);
  }
}


/**
 * Asigna un centro de costo a múltiples órdenes de compra de forma masiva
 * 
 * @route POST /api/ordenes-compra/asignar-centro-costo-masivo
 * @param {Object} req.body - Datos de la asignación
 * @param {number} req.body.centroCostoId - ID del centro de costo
 * @param {Array<number>} req.body.ordenesIds - Array de IDs de órdenes de compra
 * @returns {Object} Resultado de la operación con cantidad de registros actualizados
 */
export async function asignarCentroCostoMasivo(req, res, next) {
  try {
    const { centroCostoId, ordenesIds } = req.body;

    if (!centroCostoId || !ordenesIds || !Array.isArray(ordenesIds) || ordenesIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "centroCostoId y ordenesIds son requeridos"
      });
    }

    const resultado = await ordenCompraService.asignarCentroCostoMasivo(centroCostoId, ordenesIds);
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Asigna un activo a múltiples órdenes de compra de forma masiva
 * Actualiza el campo activoAfectoId en todas las órdenes seleccionadas
 * 
 * PROPÓSITO: Permite identificar a qué activo pertenece el gasto de cada orden de compra,
 * facilitando la trazabilidad de gastos que afectan activos específicos de la empresa.
 * 
 * @route POST /api/ordenes-compra/asignar-activo-masivo
 * @param {Object} req.body - Datos de la asignación
 * @param {number} req.body.activoId - ID del activo a asignar
 * @param {Array<number>} req.body.ordenesIds - Array de IDs de órdenes de compra a actualizar
 * @returns {Object} Resultado de la operación con success, count y message
 * 
 * @example
 * POST /api/ordenes-compra/asignar-activo-masivo
 * Body: { activoId: 5, ordenesIds: [1, 2, 3] }
 * Response: { success: true, count: 3, message: "3 orden(es) de compra actualizada(s) con activo correctamente" }
 */
export async function asignarActivoMasivo(req, res, next) {
  try {
    const { activoId, ordenesIds } = req.body;

    // Validación de parámetros requeridos
    if (!activoId || !ordenesIds || !Array.isArray(ordenesIds) || ordenesIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "activoId y ordenesIds (array no vacío) son requeridos"
      });
    }

    // Ejecutar asignación masiva
    const resultado = await ordenCompraService.asignarActivoMasivo(activoId, ordenesIds);
    
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Actualizar SOLO el tipo de cambio de una Orden de Compra
 * PUT /api/ordenes-compra/:id/tipo-cambio
 * Body: { tipoCambio: number }
 * Usado por la Regeneración Masiva (FASE 0) para corregir el TC histórico.
 */
export async function actualizarTipoCambio(req, res, next) {
  try {
    const id = Number(req.params.id);
    const { tipoCambio } = req.body;
    const usuarioId = req.user?.id;

    if (tipoCambio === undefined || tipoCambio === null) {
      return res.status(400).json({
        success: false,
        message: "tipoCambio es requerido"
      });
    }

    const resultado = await ordenCompraService.actualizarTipoCambio(
      id,
      tipoCambio,
      usuarioId ? Number(usuarioId) : null
    );
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}


/**
 * Obtener Órdenes de Compra por empresa, proveedor y fecha límite
 * GET /api/ordenes-compra/por-proveedor
 * Para selector de documento afectado en NC/ND
 */
export async function obtenerOrdenesCompraPorProveedor(req, res, next) {
  try {
    const { empresaId, proveedorId, fechaLimite } = req.query;

    const where = {
      tipoDocumentoId: {
        notIn: [8, 9] // Excluir NC y ND
      }
    };

    if (empresaId) {
      where.empresaId = BigInt(empresaId);
    }

    if (proveedorId) {
      where.proveedorId = BigInt(proveedorId);
    }

    if (fechaLimite) {
      where.fechaDocumento = {
        lte: new Date(fechaLimite),
      };
    }

    const ordenesCompra = await ordenCompraService.obtenerTodos(where);
    res.json(toJSONBigInt(ordenesCompra));
  } catch (err) {
    next(err);
  }
}

export async function exportarRegistroComprasSUNAT(req, res, next) {
  try {
    const { empresaId, periodoContableId, incluirSaldosIniciales } = req.query;
    
    if (!empresaId || !periodoContableId) {
      return res.status(400).json({ message: 'empresaId y periodoContableId son requeridos' });
    }

    const txtContent = await ordenCompraService.exportarRegistroComprasSUNAT(
      Number(empresaId),
      Number(periodoContableId),
      incluirSaldosIniciales === 'true'
    );

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="registro_compras.txt"');
    res.send(txtContent);
  } catch (err) {
    // console.error('❌ ERROR EN CONTROLADOR EXPORTAR TXT:', err);
    next(err);
  }
}

/**
 * Compras elegibles para el Registro de Compras del período (detracción pagada hasta el quinto día hábil del mes
 * siguiente) y las que quedan fuera con su motivo. Query: empresaId, periodoContableId
 */
export async function obtenerElegiblesRegistroCompras(req, res, next) {
  try {
    const { empresaId, periodoContableId } = req.query;
    if (!empresaId || !periodoContableId) {
      return res.status(400).json({ message: 'empresaId y periodoContableId son requeridos' });
    }
    const data = await ordenCompraService.obtenerElegiblesRegistroCompras(Number(empresaId), Number(periodoContableId));
    res.json(toJSONBigInt(data));
  } catch (err) {
    next(err);
  }
}

/** "Declarar periodo": marca como usado el IGV de las compras del Registro de Compras. Body: empresaId, periodoContableId */
export async function declararPeriodoRegistroCompras(req, res, next) {
  try {
    const { empresaId, periodoContableId } = req.body;
    if (!empresaId || !periodoContableId) {
      return res.status(400).json({ message: 'empresaId y periodoContableId son requeridos' });
    }
    res.json(toJSONBigInt(await ordenCompraService.declararPeriodoRegistroCompras(Number(empresaId), Number(periodoContableId))));
  } catch (err) {
    next(err);
  }
}

/** Deshace "Declarar periodo". Body: empresaId, periodoContableId */
export async function reabrirPeriodoRegistroCompras(req, res, next) {
  try {
    const { empresaId, periodoContableId } = req.body;
    if (!empresaId || !periodoContableId) {
      return res.status(400).json({ message: 'empresaId y periodoContableId son requeridos' });
    }
    res.json(toJSONBigInt(await ordenCompraService.reabrirPeriodoRegistroCompras(Number(empresaId), Number(periodoContableId))));
  } catch (err) {
    next(err);
  }
}

/** Marca o desmarca el IGV usado de compras puntuales. Body: empresaId, ordenesIds, periodoContableId?, usarPeriodoPropio?, desmarcar? */
export async function establecerCreditoFiscalCompras(req, res, next) {
  try {
    const { empresaId, ordenesIds, periodoContableId, usarPeriodoPropio, desmarcar } = req.body;
    if (!empresaId) return res.status(400).json({ message: 'empresaId es requerido' });
    const data = await ordenCompraService.establecerCreditoFiscalCompras(Number(empresaId), ordenesIds, {
      periodoContableId: periodoContableId ? Number(periodoContableId) : null,
      usarPeriodoPropio: Boolean(usarPeriodoPropio),
      desmarcar: Boolean(desmarcar),
    });
    res.json(toJSONBigInt(data));
  } catch (err) {
    next(err);
  }
}

/** Marca en bloque el IGV como usado hasta un periodo, salvo las excluidas. Body: empresaId, hastaPeriodoContableId, excluirIds, simular */
export async function marcarIgvUsadoHastaPeriodo(req, res, next) {
  try {
    const { empresaId, hastaPeriodoContableId, excluirIds, simular } = req.body;
    if (!empresaId || !hastaPeriodoContableId) {
      return res.status(400).json({ message: 'empresaId y hastaPeriodoContableId son requeridos' });
    }
    const data = await ordenCompraService.marcarIgvUsadoHastaPeriodo(Number(empresaId), Number(hastaPeriodoContableId), {
      excluirIds,
      simular: Boolean(simular),
    });
    res.json(toJSONBigInt(data));
  } catch (err) {
    next(err);
  }
}

/** Compras con detracción cuyo IGV aún no se usó, con su fecha límite. Query: empresaId, incluirVencidas, diasAviso */
export async function obtenerIgvPorVencer(req, res, next) {
  try {
    const { empresaId, incluirVencidas, diasAviso } = req.query;
    if (!empresaId) {
      return res.status(400).json({ message: 'empresaId es requerido' });
    }
    const data = await ordenCompraService.obtenerIgvPorVencer(Number(empresaId), {
      incluirVencidas: incluirVencidas === 'true',
      ...(diasAviso ? { diasAviso: Number(diasAviso) } : {}),
    });
    res.json(toJSONBigInt(data));
  } catch (err) {
    next(err);
  }
}