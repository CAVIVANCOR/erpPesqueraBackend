import cesionService, { operacionDeAceptacion } from "../../services/Tesoreria/cesionFactoringRelacionada.service.js";
import { revertirOperacion } from "../../services/Tesoreria/reversionOperacionCaja.service.js";
import toJSONBigInt from "../../utils/toJSONBigInt.js";

/**
 * Cesión de factoring entre empresas relacionadas. Las reglas viven en el servicio; el usuario sale del token.
 */

const responder = (res, data, status = 200) => res.status(status).json({ success: true, data: toJSONBigInt(data) });

/** Cesiones pendientes de aceptar de una empresa deudora. Query: empresaId */
export async function porAceptar(req, res, next) {
  try {
    responder(res, await cesionService.listarPorAceptar({ empresaId: req.query.empresaId }));
  } catch (err) {
    next(err);
  }
}

export async function aceptar(req, res, next) {
  try {
    responder(res, await cesionService.aceptarCesion({ ...req.body, cesionId: req.params.id, usuarioId: req.user?.id || null }), 201);
  } catch (err) {
    next(err);
  }
}

export async function rechazar(req, res, next) {
  try {
    responder(res, await cesionService.rechazarCesion({ cesionId: req.params.id, motivo: req.body?.motivo, usuarioId: req.user?.id || null }));
  } catch (err) {
    next(err);
  }
}

/** Facturas que la deudora ya pagó al banco y la cedente aún no cerró. Query: empresaId */
export async function cierresPorAplicar(req, res, next) {
  try {
    responder(res, await cesionService.listarCierresPorAplicar({ empresaId: req.query.empresaId }));
  } catch (err) {
    next(err);
  }
}

export async function aplicarCierres(req, res, next) {
  try {
    responder(res, await cesionService.aplicarCierres({ ...req.body, usuarioId: req.user?.id || null }), 201);
  } catch (err) {
    next(err);
  }
}

/** Revierte la aceptación con el motor de reversiones: la cesión vuelve a PENDIENTE y se elimina el préstamo que creó. */
export async function revertirAceptacion(req, res, next) {
  try {
    const operacion = await operacionDeAceptacion(req.params.id);
    const resultado = await revertirOperacion({ ...operacion, motivo: req.body?.motivo || "Reversión de la aceptación de la cesión de factoring", usuarioId: req.user?.id || null });
    responder(res, resultado);
  } catch (err) {
    next(err);
  }
}

/** Reporte de conciliación. Query: empresaId, estado, desde, hasta */
export async function conciliacion(req, res, next) {
  try {
    responder(res, await cesionService.conciliacion(req.query));
  } catch (err) {
    next(err);
  }
}
