import liquidacionService from "../../services/Contabilidad/liquidacionImpuesto.service.js";
import toJSONBigInt from "../../utils/toJSONBigInt.js";

/** Liquidación mensual de impuestos (IGV y Renta). Las reglas viven en el servicio; el usuario sale del token. */
const responder = (res, data, status = 200) => res.status(status).json(toJSONBigInt(data));
const usuarioDe = (req) => req.user?.id || null;

export async function listar(req, res, next) {
  try {
    responder(res, await liquidacionService.listar(req.query));
  } catch (err) {
    next(err);
  }
}

export async function obtener(req, res, next) {
  try {
    responder(res, await liquidacionService.obtener(req.params.id));
  } catch (err) {
    next(err);
  }
}

export async function calcular(req, res, next) {
  try {
    responder(res, await liquidacionService.calcular({ ...req.body, usuarioId: usuarioDe(req) }), 201);
  } catch (err) {
    next(err);
  }
}

export async function actualizar(req, res, next) {
  try {
    responder(res, await liquidacionService.actualizarManuales(req.params.id, req.body, usuarioDe(req)));
  } catch (err) {
    next(err);
  }
}

export async function documentos(req, res, next) {
  try {
    responder(res, await liquidacionService.documentos(req.params.id, req.query.concepto));
  } catch (err) {
    next(err);
  }
}

export async function aprobar(req, res, next) {
  try {
    responder(res, await liquidacionService.aprobar(req.params.id, usuarioDe(req)));
  } catch (err) {
    next(err);
  }
}

export async function reabrir(req, res, next) {
  try {
    responder(res, await liquidacionService.reabrir(req.params.id, req.body?.motivo, usuarioDe(req)));
  } catch (err) {
    next(err);
  }
}

export async function eliminar(req, res, next) {
  try {
    responder(res, await liquidacionService.eliminar(req.params.id));
  } catch (err) {
    next(err);
  }
}

export async function listarPorcentajesRenta(req, res, next) {
  try {
    responder(res, await liquidacionService.listarPorcentajesRenta(req.query.empresaId));
  } catch (err) {
    next(err);
  }
}

export async function crearPorcentajeRenta(req, res, next) {
  try {
    responder(res, await liquidacionService.crearPorcentajeRenta({ ...req.body, usuarioId: usuarioDe(req) }), 201);
  } catch (err) {
    next(err);
  }
}
