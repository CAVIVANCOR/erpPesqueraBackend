import cierreEjercicioService from "../../services/Contabilidad/cierreEjercicio.service.js";
import toJSONBigInt from "../../utils/toJSONBigInt.js";

/** Cierre del ejercicio: vista previa, generación (cierre + apertura) y reversión. Las reglas viven en el servicio; el usuario sale del token. */
const responder = (res, data, status = 200) => res.status(status).json(toJSONBigInt(data));

export async function vistaPrevia(req, res, next) {
  try {
    responder(res, await cierreEjercicioService.vistaPrevia({ empresaId: req.query.empresaId, anio: req.query.anio }));
  } catch (err) {
    next(err);
  }
}

export async function generar(req, res, next) {
  try {
    const resultado = await cierreEjercicioService.generar(req.body || {}, req.user?.id || null);
    responder(res, { success: true, mensaje: "Cierre del ejercicio generado: los asientos quedaron PENDIENTES de aprobación.", data: resultado }, 201);
  } catch (err) {
    next(err);
  }
}

export async function revertir(req, res, next) {
  try {
    // La anulación de un asiento aprobado guarda al Personal que la hizo (FK a Personal), no al usuario de acceso
    const resultado = await cierreEjercicioService.revertir(req.body || {}, req.user?.personalId || null);
    responder(res, { success: true, mensaje: "Cierre del ejercicio revertido.", data: resultado });
  } catch (err) {
    next(err);
  }
}
