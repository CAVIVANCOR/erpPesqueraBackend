import declaracionRetencionService from "../../services/Tesoreria/declaracionRetencion.service.js";
import toJSONBigInt from "../../utils/toJSONBigInt.js";

/** Declaración mensual de retenciones del IGV (PDT 626). Las reglas viven en el servicio; el usuario sale del token. */
const responder = (res, data, status = 200) => res.status(status).json(toJSONBigInt(data));
const usuarioDe = (req) => req.user?.id || null;

export async function previsualizar(req, res, next) {
  try {
    responder(res, await declaracionRetencionService.previsualizar(req.query));
  } catch (err) {
    next(err);
  }
}

export async function listar(req, res, next) {
  try {
    responder(res, await declaracionRetencionService.listar(req.query));
  } catch (err) {
    next(err);
  }
}

export async function declarar(req, res, next) {
  try {
    responder(res, await declaracionRetencionService.declarar({ ...req.body, usuarioId: usuarioDe(req) }), 201);
  } catch (err) {
    next(err);
  }
}

export async function anular(req, res, next) {
  try {
    responder(res, await declaracionRetencionService.anular({ deudaId: req.params.id, motivo: req.body?.motivo, usuarioId: usuarioDe(req) }));
  } catch (err) {
    next(err);
  }
}
