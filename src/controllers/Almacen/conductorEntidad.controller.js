import conductorEntidadService from '../../services/Almacen/conductorEntidad.service.js';
import toJSONBigInt from '../../utils/toJSONBigInt.js';

const usuarioDe = (req) => (req.user?.personalId ? Number(req.user.personalId) : null);

const responder = (funcion, estado = 200) => async (req, res, next) => {
  try {
    res.status(estado).json(toJSONBigInt(await funcion(req)));
  } catch (err) {
    next(err);
  }
};

export const listar = responder((req) => conductorEntidadService.listar(req.query));
export const crear = responder((req) => conductorEntidadService.crear(req.body, usuarioDe(req)), 201);
export const actualizar = responder((req) => conductorEntidadService.actualizar(Number(req.params.id), req.body, usuarioDe(req)));
