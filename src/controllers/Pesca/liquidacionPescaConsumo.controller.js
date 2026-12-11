import liquidacionPescaConsumoService from '../../services/Pesca/liquidacionPescaConsumo.service.js';
import toJSONBigInt from '../../utils/toJSONBigInt.js';

/**
 * Controlador de la liquidación de pesca consumo por embarcación.
 * @route /api/pesca/liquidaciones-pesca-consumo
 */
const responder = (accion, estado = 200) => async (req, res, next) => {
  try {
    res.status(estado).json(toJSONBigInt(await accion(req)));
  } catch (err) {
    next(err);
  }
};

const usuarioDe = (req) => (req.user?.personalId ? BigInt(req.user.personalId) : null);

export const listarPorNovedad = responder((req) => liquidacionPescaConsumoService.listarPorNovedad(Number(req.params.novedadId)));
export const resumenNovedad = responder((req) => liquidacionPescaConsumoService.resumenNovedad(Number(req.params.novedadId)));
export const datosReportes = responder((req) => liquidacionPescaConsumoService.datosReportes(Number(req.params.novedadId)));
export const obtener = responder((req) => liquidacionPescaConsumoService.calcular(Number(req.params.novedadId), Number(req.params.embarcacionId)));
// Recalcula con los valores que se están editando, sin guardar (la pantalla muestra el resultado en vivo)
export const calcular = responder((req) => liquidacionPescaConsumoService.calcular(Number(req.params.novedadId), Number(req.params.embarcacionId), req.body));
export const guardar = responder((req) => liquidacionPescaConsumoService.guardar(Number(req.params.novedadId), Number(req.params.embarcacionId), req.body, usuarioDe(req)));
export const eliminar = responder((req) => liquidacionPescaConsumoService.eliminar(Number(req.params.novedadId), Number(req.params.embarcacionId)));
