import libroCajaBancosService from "../../services/Contabilidad/libroCajaBancos.service.js";
import controlTesoreriaService from "../../services/Contabilidad/controlTesoreriaCajaBancos.service.js";
import conciliacionService from "../../services/Contabilidad/conciliacionCajaBancos.service.js";
import toJSONBigInt from "../../utils/toJSONBigInt.js";

/** Libro de Caja y Bancos (oficial, desde asientos), control de Tesorería y conciliación entre ambos. Las reglas viven en los servicios. */
const manejar = (accion) => async (req, res, next) => {
  try {
    res.json(toJSONBigInt(await accion(req.query)));
  } catch (err) {
    next(err);
  }
};
const parametrosLibro = (q) => ({ empresaId: q.empresaId, fechaDesde: q.fechaDesde, fechaHasta: q.fechaHasta, esGerencial: q.esGerencial === "true", formato: q.formato || "1.1" });

export const generar = manejar((q) => libroCajaBancosService.generar({ ...parametrosLibro(q), incluirPendientes: q.incluirPendientes === "true" }));
export const controlTesoreria = manejar((q) => controlTesoreriaService.generarControlTesoreria(parametrosLibro(q)));
export const conciliacion = manejar((q) => conciliacionService.conciliar({ empresaId: q.empresaId, fechaHasta: q.fechaHasta, incluirPendientes: q.incluirPendientes !== "false" }));
