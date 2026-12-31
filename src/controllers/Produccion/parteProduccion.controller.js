import parteProduccionService from "../../services/Produccion/parteProduccion.service.js";
import { transferirStock } from "../../services/Produccion/transferenciaStock.service.js";
import toJSONBigInt from "../../utils/toJSONBigInt.js";

/** Parte de producción y transferencias de stock. Las reglas viven en los servicios; el usuario sale del token. */
const responder = (funcion, estado = 200) => async (req, res, next) => {
  try {
    res.status(estado).json(toJSONBigInt(await funcion(req)));
  } catch (err) {
    next(err);
  }
};
const usuarioDe = (req) => (req.user?.id ? Number(req.user.id) : null);

export const listar = responder((req) => parteProduccionService.listar(req.query));
export const lotesStock = responder((req) => parteProduccionService.listarLotesStock(req.query));
export const facturasCompra = responder((req) => parteProduccionService.listarFacturasCompra(req.query));
export const productoInfo = responder((req) => parteProduccionService.obtenerProductoInfo(req.params.id));
export const obtener = responder((req) => parteProduccionService.obtener(req.params.id));
export const crear = responder((req) => parteProduccionService.guardar({ ...req.body, id: null }, usuarioDe(req)), 201);
export const actualizar = responder((req) => parteProduccionService.guardar({ ...req.body, id: req.params.id }, usuarioDe(req)));
export const eliminar = responder((req) => parteProduccionService.eliminar(req.params.id));
export const vistaPreviaProceso = responder((req) => parteProduccionService.vistaPreviaProceso(req.params.id));
export const procesar = responder((req) => parteProduccionService.procesar(req.params.id, usuarioDe(req)));
export const revertir = responder((req) => parteProduccionService.revertir(req.params.id));
export const transferir = responder((req) => transferirStock(req.body || {}, usuarioDe(req)), 201);
