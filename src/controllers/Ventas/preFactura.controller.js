import preFacturaService from '../../services/Ventas/preFactura.service.js';
import * as notaCreditoAlmacenVentaService from "../../services/Ventas/notaCreditoAlmacenVenta.service.js";
import toJSONBigInt from '../../utils/toJSONBigInt.js';
import prisma from '../../config/prismaClient.js';
import { ValidationError } from '../../utils/errors.js';

/**
 * Controlador para PreFactura
 * Documentado en español.
 */
export async function listar(req, res, next) {
  try {
    const { empresaId, desde, hasta, tipoLibro } = req.query;
    const pfs = await preFacturaService.listar({ empresaId, desde, hasta, tipoLibro });
    res.json(toJSONBigInt(pfs));
  } catch (err) {
    next(err);
  }
}

/**
 * Detalle completo de las ventas indicadas, para exportar a Excel/PDF.
 * POST /api/pre-facturas/detalle-exportacion  { ids: [...] }
 */
export async function listarDetalleExportacion(req, res, next) {
  try {
    const pfs = await preFacturaService.listarDetalleExportacion(req.body?.ids);
    res.json(toJSONBigInt(pfs));
  } catch (err) {
    next(err);
  }
}

export async function obtenerPorId(req, res, next) {
  try {
    const id = Number(req.params.id);
    const pf = await preFacturaService.obtenerPorId(id);
    res.json(toJSONBigInt(pf));
  } catch (err) {
    next(err);
  }
}

export async function crear(req, res, next) {
  try {
    const nuevo = await preFacturaService.crear(req.body);
    res.status(201).json(toJSONBigInt(nuevo));
  } catch (err) {
    next(err);
  }
}

export async function actualizar(req, res, next) {
  try {
    const id = Number(req.params.id);
    const actualizado = await preFacturaService.actualizar(id, req.body);
    res.json(toJSONBigInt(actualizado));
  } catch (err) {
    next(err);
  }
}

export async function eliminar(req, res, next) {

  try {
    const id = Number(req.params.id);
    const usuarioId = req.user?.id ? Number(req.user.id) : null;

    if (!usuarioId) {
      return res.status(401).json({
        error: "Usuario no autenticado"
      });
    }

    const resultado = await preFacturaService.eliminar(id, usuarioId);

    const response = toJSONBigInt({
      success: resultado.success,
      mensaje: resultado.mensaje,
      resultados: resultado.resultados
    });

    res.status(200).json(response);
  } catch (err) {
    next(err);
  }
}

export async function aprobar(req, res, next) {
  try {
    const id = Number(req.params.id);
    const aprobada = await preFacturaService.aprobar(id);
    res.json(toJSONBigInt(aprobada));
  } catch (err) {
    next(err);
  }
}

export async function anular(req, res, next) {
  try {
    const id = Number(req.params.id);
    const anulada = await preFacturaService.anular(id);
    res.json(toJSONBigInt(anulada));
  } catch (err) {
    next(err);
  }
}

/**
 * Reactiva un documento de PreFactura
 */
export async function reactivarDocumento(req, res, next) {
  try {
    const { id } = req.params;
    const usuarioId = req.user?.id;

    if (!usuarioId) {
      return res.status(401).json({ error: 'Usuario no autenticado' });
    }

    const resultado = await preFacturaService.reactivarDocumentoPreFactura(
      Number(id),
      Number(usuarioId)
    );

    res.status(200).json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Descarga el XML firmado o el CDR guardados del comprobante electrónico de la venta
 */
export async function descargarArchivoComprobante(req, res, next) {
  try {
    const { ruta, nombre } = await preFacturaService.obtenerArchivoComprobante(Number(req.params.id), req.params.tipo);
    res.download(ruta, nombre);
  } catch (err) {
    next(err);
  }
}
/**
 * Generar Comprobante Electrónico desde PreFactura EMITIDA
 */
export async function generarComprobanteElectronico(req, res, next) {
  try {
    const { id } = req.params;
    const comprobanteElectronico = await preFacturaService.generarComprobanteElectronico(Number(id));

    res.status(200).json(toJSONBigInt({
      message: 'Comprobante Electrónico generado exitosamente',
      data: comprobanteElectronico,
    }));
  } catch (err) {
    next(err);
  }
}

/**
 * Obtiene series de documentos filtradas
 * Query params: empresaId, tipoDocumentoId
 */
export async function obtenerSeriesDoc(req, res, next) {
  try {
    const { empresaId, tipoDocumentoId } = req.query;

    if (!empresaId || !tipoDocumentoId) {
      return res.status(400).json({
        error: 'Parámetros faltantes',
        mensaje: 'Se requieren empresaId y tipoDocumentoId'
      });
    }

    const series = await prisma.serieDoc.findMany({
      where: {
        empresaId: Number(empresaId),
        tipoDocumentoId: Number(tipoDocumentoId),
        activo: true
      },
      orderBy: { serie: 'asc' }
    });

    res.json(toJSONBigInt(series));
  } catch (err) {
    next(err);
  }
}

/**
 * Particionar PreFactura: Clona en DOS copias idénticas con estado PENDIENTE
 * PUT /api/pre-facturas/:id/partir
 */
export async function partirPreFactura(req, res, next) {
  try {
    const id = Number(req.params.id);
    const resultado = await preFacturaService.partirPreFactura(id);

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
 * Facturar PreFactura Negra (Gerencial)
 * POST /api/prefactura/:id/facturar-negra
 */
export async function facturarPreFacturaNegra(req, res, next) {
  try {
    const id = Number(req.params.id);
    const resultado = await preFacturaService.facturarPreFacturaNegra(id);

    res.status(200).json(toJSONBigInt({
      success: true,
      mensaje: "CxC Negra (Gerencial) generada exitosamente",
      data: resultado
    }));
  } catch (err) {
    next(err);
  }
}

/**
 * Facturar PreFactura Blanca (SUNAT)
 * POST /api/prefactura/:id/facturar-blanca
 */
export async function facturarPreFacturaBlanca(req, res, next) {
  try {
    const id = Number(req.params.id);
    const userId = req.user?.id; // Usuario que está generando la CxC
    const resultado = await preFacturaService.facturarPreFacturaBlanca(id, userId);

    res.status(200).json(toJSONBigInt({
      success: true,
      mensaje: "CxC Blanca y Comprobante Electrónico generados exitosamente",
      data: resultado
    }));
  } catch (err) {
    next(err);
  }
}

/**
 * Aplica una Nota de Crédito a su documento afecto (canje por NC)
 * POST /api/pre-facturas/:id/aplicar-nota-credito
 */
export async function listarAnticiposDisponibles(req, res, next) {
  try {
    res.status(200).json(toJSONBigInt(await preFacturaService.listarAnticiposDisponibles(Number(req.params.id))));
  } catch (err) {
    next(err);
  }
}

export async function aplicarAnticipos(req, res, next) {
  try {
    const resultado = await preFacturaService.aplicarAnticipos(Number(req.params.id), req.body?.anticipoIds);
    res.status(200).json(toJSONBigInt({ success: true, mensaje: "Anticipos aplicados a la venta", data: resultado }));
  } catch (err) {
    next(err);
  }
}

export async function revertirAnticipos(req, res, next) {
  try {
    const resultado = await preFacturaService.revertirAnticipos(Number(req.params.id));
    res.status(200).json(toJSONBigInt({ success: true, mensaje: "Anticipos revertidos", data: resultado }));
  } catch (err) {
    next(err);
  }
}

export async function aplicarNotaCredito(req, res, next) {
  try {
    const id = Number(req.params.id);
    const resultado = await preFacturaService.aplicarNotaCredito(id, req.user?.id);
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
 * Revierte la aplicación de una Nota de Crédito
 * POST /api/pre-facturas/:id/revertir-nota-credito
 */
export async function revertirNotaCredito(req, res, next) {
  try {
    const id = Number(req.params.id);
    const resultado = await preFacturaService.revertirNotaCredito(id, req.user?.id);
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
 * Estado de aplicación de una Nota de Crédito
 * GET /api/pre-facturas/:id/estado-nota-credito
 */
export async function obtenerEstadoNotaCredito(req, res, next) {
  try {
    const id = Number(req.params.id);
    const resultado = await preFacturaService.obtenerEstadoAplicacionNotaCredito(id);
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Qué debe hacerse en el almacén con una nota de crédito de venta (según su motivo): ingreso al costo con que salió, o nada
 * GET /api/pre-facturas/:id/almacen-nota-credito
 */
export async function analizarAlmacenNotaCredito(req, res, next) {
  try {
    const resultado = await notaCreditoAlmacenVentaService.analizarNotaCreditoAlmacenVenta(Number(req.params.id));
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Genera el ingreso de almacén de la nota de crédito (la mercadería devuelta por el cliente)
 * POST /api/pre-facturas/:id/almacen-nota-credito   body: { lineas: [{ detalleIngresoId, cantidad }], fecha, observaciones }
 */
export async function generarAlmacenNotaCredito(req, res, next) {
  try {
    const resultado = await notaCreditoAlmacenVentaService.generarIngresoAlmacenNC(Number(req.params.id), req.body || {}, req.user?.id);
    res.status(200).json(toJSONBigInt({ success: true, mensaje: resultado.mensaje, data: resultado }));
  } catch (err) {
    next(err);
  }
}

/**
 * Revierte el ingreso de almacén de la nota de crédito
 * POST /api/pre-facturas/:id/revertir-almacen-nota-credito
 */
export async function revertirAlmacenNotaCredito(req, res, next) {
  try {
    const resultado = await notaCreditoAlmacenVentaService.revertirIngresoAlmacenNC(Number(req.params.id));
    res.status(200).json(toJSONBigInt({ success: true, mensaje: resultado.mensaje, data: resultado }));
  } catch (err) {
    next(err);
  }
}

/**
 * Genera un borrador de asiento contable para una PreFactura
 * GET /api/pre-facturas/:id/borrador-asiento
 */
export async function generarBorradorAsiento(req, res, next) {
  try {
    const preFacturaId = Number(req.params.id);
    const borrador = await preFacturaService.generarBorradorAsiento(preFacturaId);
    res.json(toJSONBigInt(borrador));
  } catch (err) {
    // console.error("🔴 [CONTROLLER] generarBorradorAsiento - ERROR:", err);
    next(err);
  }
}

/**
 * Guarda el asiento contable editado por el usuario
 * POST /api/pre-facturas/:id/guardar-asiento
 */
export async function guardarAsientoContable(req, res, next) {
  try {
    const preFacturaId = Number(req.params.id);
    const { asientoData } = req.body;
    const creadoPor = req.user?.id || null;

    const asiento = await preFacturaService.guardarAsientoContable(
      preFacturaId,
      asientoData,
      creadoPor,
    );

    res.status(201).json(toJSONBigInt(asiento));
  } catch (err) {
    next(err);
  }
}

/**
 * Elimina un asiento contable específico
 * DELETE /api/pre-facturas/:id/asiento/:asientoId
 */
export async function eliminarAsientoContable(req, res, next) {
  try {
    const asientoId = Number(req.params.asientoId);
    await preFacturaService.eliminarAsientoContable(asientoId);
    res.status(200).json({
      success: true,
      message: "Asiento contable eliminado correctamente",
    });
  } catch (err) {
    next(err);
  }
}



const MENSAJE_FLUJO_KARDEX_REEMPLAZADO =
  'Este flujo fue reemplazado: el stock se asigna por línea en el detalle de la pre-factura (botón Asignar Stock) y luego se usa Generar Kardex.';

/**
 * Flujo anterior (un solo almacén y un solo lote para todas las líneas): reemplazado por despacharStock.
 */
export async function generarMovimiento(req, res, next) {
  next(new ValidationError(MENSAJE_FLUJO_KARDEX_REEMPLAZADO));
}

/**
 * Flujo anterior de regeneración: reemplazado. Para volver a asignar el stock se reactiva el documento,
 * lo que elimina sus movimientos de salida y devuelve el stock.
 */
export const regenerarKardex = async (req, res, next) => {
  next(new ValidationError(MENSAJE_FLUJO_KARDEX_REEMPLAZADO));
};

/**
 * Despacha el stock elegido por el usuario: un movimiento de salida por almacén, con su kardex y saldos
 */
export async function despacharStock(req, res, next) {
  try {
    const id = Number(req.params.id);
    const usuarioId = req.user?.id;

    if (!usuarioId) {
      return res.status(401).json({ error: 'Usuario no autenticado' });
    }

    const resultado = await preFacturaService.despacharStock(id, req.body, Number(usuarioId));
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

/**
 * Elimina el kardex de la venta: todos los movimientos de salida generados, con saldos y costos recalculados
 */
export async function eliminarKardexVenta(req, res, next) {
  try {
    const resultado = await preFacturaService.eliminarKardexVenta(Number(req.params.id));
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

// Obtener PreFacturas por empresa, cliente y fecha límite
export const obtenerPreFacturasPorCliente = async (req, res, next) => {
  try {
    const { empresaId, clienteId, fechaLimite } = req.query;

    const where = {
      tipoDocumentoId: {
        notIn: [8, 9]
      }
    };

    if (empresaId) {
      where.empresaId = Number(empresaId);
    }

    if (clienteId) {
      where.clienteId = Number(clienteId);
    }

    if (fechaLimite) {
      where.fechaDocumento = {
        lte: new Date(fechaLimite),
      };
    }

    const preFacturas = await preFacturaService.obtenerTodos(where);
    res.json(toJSONBigInt(preFacturas));
  } catch (err) {
    next(err);
  }
};

export async function actualizarTipoOperacionSunatMasivo(req, res, next) {
  try {
    const { ids, tipoOperacionSunatId } = req.body;
    const usuarioId = req.usuario?.id;

    const resultado = await preFacturaService.actualizarTipoOperacionSunatMasivo(
      ids,
      tipoOperacionSunatId,
      usuarioId
    );

    res.json(resultado);
  } catch (error) {
    next(error);
  }
}

export async function actualizarTipoAfectacionIGVMasivo(req, res, next) {
  try {
    const { ids, tipoAfectacionIGVId } = req.body;
    const usuarioId = req.usuario?.id;

    const resultado = await preFacturaService.actualizarTipoAfectacionIGVMasivo(
      ids,
      tipoAfectacionIGVId,
      usuarioId
    );

    res.json(resultado);
  } catch (error) {
    next(error);
  }
}

export async function actualizarUnidadNegocioMasivo(req, res, next) {
  try {
    const { ids, unidadNegocioId } = req.body;
    const usuarioId = req.usuario?.id;

    const resultado = await preFacturaService.actualizarUnidadNegocioMasivo(
      ids,
      unidadNegocioId,
      usuarioId
    );

    res.json(resultado);
  } catch (error) {
    next(error);
  }
}


/**
 * Actualizar SOLO el tipo de cambio de una PreFactura
 * PUT /api/pre-facturas/:id/tipo-cambio
 * Body: { tipoCambio: number }
 * Usado por la Regeneración Masiva de Ventas (FASE 0) para corregir el TC histórico.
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

    const resultado = await preFacturaService.actualizarTipoCambio(
      id,
      tipoCambio,
      usuarioId ? Number(usuarioId) : null
    );
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}

export async function exportarRegistroVentasSUNAT(req, res, next) {
  try {
    const { empresaId, periodoContableId, incluirSaldosIniciales } = req.query;
    
    if (!empresaId || !periodoContableId) {
      return res.status(400).json({ message: 'empresaId y periodoContableId son requeridos' });
    }

    const txtContent = await preFacturaService.exportarRegistroVentasSUNAT(
      Number(empresaId),
      Number(periodoContableId),
      incluirSaldosIniciales === 'true'
    );

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="registro_ventas.txt"');
    res.send(txtContent);
  } catch (err) {
    // console.error('❌ ERROR EN CONTROLADOR EXPORTAR TXT:', err);
    next(err);
  }
}
