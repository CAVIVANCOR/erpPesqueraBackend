import calendarioLaboralService from '../../services/RecursosHumanos/calendarioLaboral.service.js';
import horarioTrabajoService from '../../services/RecursosHumanos/horarioTrabajo.service.js';
import asistenciaResolucionService from '../../services/RecursosHumanos/asistenciaResolucion.service.js';
import toJSONBigInt from '../../utils/toJSONBigInt.js';
import { ValidationError } from '../../utils/errors.js';

/**
 * Controlador del control de asistencia de RRHH: calendario laboral, horarios de trabajo, resolución de faltas y compensación de horas.
 *
 * QUIÉN realiza la acción (auditoría) sale SIEMPRE del usuario autenticado (token), nunca del cuerpo de la petición.
 * Si el usuario no está asociado a un personal no se hace nada, para no dejar registros sin autor.
 */
const personalDelUsuario = (req) => {
  const personalId = req.user?.personalId ? Number(req.user.personalId) : null;
  if (!personalId) {
    throw new ValidationError('Su usuario no está asociado a un personal: no se puede registrar quién realiza el cambio. Asocie su usuario a un personal antes de continuar.');
  }
  return personalId;
};

const responder = (accion, estado = 200) => async (req, res, next) => {
  try {
    res.status(estado).json(toJSONBigInt(await accion(req)));
  } catch (err) {
    next(err);
  }
};

// ---- Calendario laboral ----
export const obtenerCalendario = responder((req) =>
  calendarioLaboralService.obtenerMes({ empresaId: Number(req.query.empresaId), anio: Number(req.query.anio), mes: Number(req.query.mes) }));
export const guardarCalendario = responder((req) =>
  calendarioLaboralService.guardarMes({ empresaId: Number(req.body.empresaId), anio: Number(req.body.anio), mes: Number(req.body.mes), dias: req.body.dias }, personalDelUsuario(req)));

// ---- Horarios de trabajo ----
export const listarHorarios = responder((req) => horarioTrabajoService.listar({ empresaId: Number(req.query.empresaId) }));
export const guardarHorario = responder((req) => horarioTrabajoService.guardar(req.body, personalDelUsuario(req)));
export const eliminarHorario = responder((req) => horarioTrabajoService.eliminar(Number(req.params.id)));
export const listarAsignaciones = responder((req) => horarioTrabajoService.listarAsignaciones({ empresaId: Number(req.query.empresaId) }));
export const asignarHorario = responder((req) => horarioTrabajoService.asignar(req.body, personalDelUsuario(req)));

// ---- Resolución de la asistencia ----
export const faltasPorResolver = responder((req) => asistenciaResolucionService.faltasPorResolver(req.query));
export const resolverAsistencia = responder((req) => asistenciaResolucionService.resolver(req.body, personalDelUsuario(req)));
export const quitarResolucion = responder((req) => asistenciaResolucionService.quitar({ personalId: Number(req.query.personalId), fecha: req.query.fecha }));

// ---- Compensación de horas ----
export const compensacionesPendientes = responder((req) =>
  asistenciaResolucionService.compensacionesPendientes({ empresaId: Number(req.query.empresaId), hasta: req.query.hasta }));
export const decidirCompensacion = responder((req) => asistenciaResolucionService.decidirCompensacion(req.body, personalDelUsuario(req)));
