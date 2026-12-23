import declaracionRetencionService from "../../services/Tesoreria/declaracionRetencion.service.js";
import retencionSaldoInicialService from "../../services/Tesoreria/retencionSaldoInicial.service.js";
import toJSONBigInt from "../../utils/toJSONBigInt.js";

/**
 * Retenciones del IGV: comprobante por proveedor (asignar / quitar / copiar PDF) y pago a SUNAT en bloque (PDT 626).
 * Las reglas viven en el servicio; el usuario sale del token.
 */
const responder = (res, data, status = 200) => res.status(status).json(toJSONBigInt(data));
const usuarioDe = (req) => req.user?.id || null;

const manejar = (accion) => async (req, res, next) => {
  try {
    const { resultado, status } = await accion(req);
    responder(res, resultado, status);
  } catch (err) {
    next(err);
  }
};

export const comprobantesPendientes = manejar(async (req) => ({ resultado: await declaracionRetencionService.comprobantesPendientes(req.query) }));
export const listar = manejar(async (req) => ({ resultado: await declaracionRetencionService.listar(req.query) }));
export const generarPagoEnBloque = manejar(async (req) => ({ resultado: await declaracionRetencionService.generarPagoEnBloque({ ...req.body, usuarioId: usuarioDe(req) }), status: 201 }));
export const anular = manejar(async (req) => ({ resultado: await declaracionRetencionService.anular({ deudaId: req.params.id, motivo: req.body?.motivo, usuarioId: usuarioDe(req) }) }));
export const asignarComprobante = manejar(async (req) => ({ resultado: await declaracionRetencionService.asignarComprobante({ ...req.body, usuarioId: usuarioDe(req) }) }));
export const quitarComprobante = manejar(async (req) => ({ resultado: await declaracionRetencionService.quitarComprobante({ ...req.body, usuarioId: usuarioDe(req) }) }));
export const sincronizarPdfComprobante = manejar(async (req) => ({ resultado: await declaracionRetencionService.sincronizarPdfComprobante(req.params.retencionId) }));

// Saldos iniciales de retención (facturas anteriores al sistema ya pagadas al proveedor por el neto): registro con su asiento 591101 / 401141
export const crearSaldosIniciales = manejar(async (req) => ({ resultado: await retencionSaldoInicialService.crearSaldosIniciales({ ...req.body, usuarioId: usuarioDe(req) }), status: 201 }));
export const listarAsientos = manejar(async (req) => ({ resultado: await retencionSaldoInicialService.listarAsientos(req.params.retencionId) }));
export const regenerarAsientoSaldoInicial = manejar(async (req) => ({ resultado: await retencionSaldoInicialService.regenerarAsiento({ retencionId: req.params.retencionId, usuarioId: usuarioDe(req) }) }));
