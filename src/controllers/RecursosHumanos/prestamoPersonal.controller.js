import prestamoPersonalService from '../../services/RecursosHumanos/prestamoPersonal.service.js';
import prestamoPersonalTesoreriaService from '../../services/Tesoreria/prestamoPersonalTesoreria.service.js';
import toJSONBigInt from '../../utils/toJSONBigInt.js';

// El personal que ejecuta la acción sale del usuario autenticado (token); solo si no lo trae se acepta el usuarioId del cuerpo (Personal.id)
const usuarioDe = (req) => (req.user?.personalId ? Number(req.user.personalId) : req.body?.usuarioId ? Number(req.body.usuarioId) : null);
// Los movimientos de caja guardan el id del usuario de acceso (no el del personal)
const usuarioAccesoDe = (req) => (req.user?.id ? Number(req.user.id) : req.body?.usuarioId ? Number(req.body.usuarioId) : null);

const responder = (funcion, estado = 200) => async (req, res, next) => {
  try {
    res.status(estado).json(toJSONBigInt(await funcion(req)));
  } catch (err) {
    next(err);
  }
};

export const listar = responder((req) => prestamoPersonalService.listar(req.query));
export const obtenerPorId = responder((req) => prestamoPersonalService.obtenerPorId(Number(req.params.id)));
export const simular = responder((req) => prestamoPersonalService.simularCronograma(req.body));
export const crear = responder((req) => prestamoPersonalService.crear(req.body, usuarioDe(req)), 201);
export const actualizar = responder((req) => prestamoPersonalService.actualizar(Number(req.params.id), req.body, usuarioDe(req)));
export const aprobar = responder((req) => prestamoPersonalService.aprobar(Number(req.params.id), req.body?.claveGerente));
export const eliminar = responder((req) => prestamoPersonalService.eliminar(Number(req.params.id)));
export const anular = responder((req) => prestamoPersonalService.anular(Number(req.params.id), usuarioDe(req)));

export const pendientesTesoreria = responder((req) => prestamoPersonalTesoreriaService.pendientesDeTesoreria({ empresaId: req.query.empresaId }));
export const deudasParaCruce = responder((req) => prestamoPersonalTesoreriaService.deudasParaCruce(req.query));
export const honorariosParaCruce = responder((req) => prestamoPersonalTesoreriaService.honorariosParaCruce(req.query));
export const desembolsar = responder((req) => prestamoPersonalTesoreriaService.procesarDesembolso({ ...req.body, usuarioId: usuarioAccesoDe(req) }), 201);
export const cobrar = responder((req) => prestamoPersonalTesoreriaService.procesarCobro({ ...req.body, usuarioId: usuarioAccesoDe(req) }), 201);
export const planReversionCobroCruce = responder((req) => prestamoPersonalTesoreriaService.planReversionCobroCruce(Number(req.params.cobroId)));
export const revertirCobroCruce = responder((req) => prestamoPersonalTesoreriaService.revertirCobroCruce(Number(req.params.cobroId), usuarioAccesoDe(req)));
