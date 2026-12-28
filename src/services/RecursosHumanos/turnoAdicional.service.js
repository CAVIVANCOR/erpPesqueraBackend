import prisma from '../../config/prismaClient.js';
import { NotFoundError, ValidationError, DatabaseError } from '../../utils/errors.js';
import { ESTADO_PLANILLA } from '../../utils/planilla.constants.js';
import { periodoDe, diaPeru, ventana, formatoDia } from './diasLaborados.service.js';

/**
 * TURNOS ADICIONALES (doble turno de vigilancia).
 *
 * La jefa de personal registra, por trabajador y día, el turno extra que cubrió. El día sigue contando UNA sola vez como laborado (asistencia, PLAME,
 * vacaciones); el turno adicional se paga aparte con los conceptos TURNO_ADICIONAL / TURNO_ADICIONAL_FERIADO (+ su movilidad) y NO es remuneración
 * computable (criterio de la contadora). El pago lo calcula la planilla al generarse (planillaTurnosAdicionales.js), por eso aquí solo se registran los días.
 *
 * Reglas de seguridad:
 *  - Solo se registra un turno adicional en un día que el trabajador asistió (jornada del reloj o manual): sin asistencia no hay doble turno.
 *  - Nunca en el futuro, ni fuera del periodo, ni para un locador de servicios (no tiene planilla).
 *  - Un día que ya cerró una planilla APROBADA no se toca: primero se reabre o se revierte esa planilla.
 *  - Si el día cae en una planilla PENDIENTE ya generada, se avisa que debe regenerarse para que el turno entre en la boleta.
 */

const ESTADOS_APROBADOS = [ESTADO_PLANILLA.APROBADO_JEFE_PERSONAL, ESTADO_PLANILLA.APROBADO_GERENCIA];

/** Fechas (ISO de medianoche local) -> días yyyy-MM-dd únicos, validando que caigan dentro del periodo. */
const aDias = (lista, desde, hasta, etiqueta) => {
  const dias = [...new Set((Array.isArray(lista) ? lista : []).map((f) => {
    const fecha = new Date(f);
    if (Number.isNaN(fecha.getTime())) throw new ValidationError(`Una de las fechas a ${etiqueta} no es válida.`);
    return diaPeru(fecha);
  }))];
  const fuera = dias.filter((d) => d < desde || d > hasta);
  if (fuera.length > 0) {
    throw new ValidationError(`Los días ${fuera.map(formatoDia).join(', ')} están fuera del periodo (${formatoDia(desde)} al ${formatoDia(hasta)}): solo se pueden ${etiqueta} días del periodo de la planilla.`);
  }
  return dias;
};

/** Planillas del trabajador que cubren los días indicados, separadas en aprobadas (bloquean) y pendientes (hay que regenerarlas). */
const planillasQueCubren = async (db, personalId, empresaId, dias) => {
  const boletas = await db.planillaTrabajador.findMany({
    where: {
      personalId,
      planilla: {
        empresaId,
        tipoPlanilla: { not: 'LIQUIDACION' },
        fechaInicio: { lte: new Date(`${dias[dias.length - 1]}T00:00:00Z`) },
        fechaFin: { gte: new Date(`${dias[0]}T00:00:00Z`) },
      },
    },
    select: { planilla: { select: { id: true, descripcion: true, estadoId: true, fechaInicio: true, fechaFin: true } } },
  });
  return boletas.map((b) => ({
    id: b.planilla.id,
    descripcion: b.planilla.descripcion,
    aprobada: ESTADOS_APROBADOS.includes(Number(b.planilla.estadoId)),
    desde: b.planilla.fechaInicio.toISOString().slice(0, 10),
    hasta: b.planilla.fechaFin.toISOString().slice(0, 10),
  }));
};

/**
 * Agrega y/o quita turnos adicionales de un trabajador dentro del periodo. Todo o nada.
 * @param {{personalId, fechaInicio, fechaFin, agregar: string[], quitar: string[], observaciones?: string, usuarioId?: number}} params
 * `agregar` y `quitar` son fechas (ISO de medianoche local) de los días.
 */
const guardar = async ({ personalId, fechaInicio, fechaFin, agregar = [], quitar = [], observaciones = null, usuarioId = null }) => {
  try {
    if (!personalId) throw new ValidationError('Seleccione el trabajador al que se le registra el turno adicional.');
    const { desde, hasta } = periodoDe(fechaInicio, fechaFin);
    const diasAgregar = aDias(agregar, desde, hasta, 'registrar');
    const diasQuitar = aDias(quitar, desde, hasta, 'quitar');
    if (diasAgregar.length + diasQuitar.length === 0) throw new ValidationError('Marque al menos un día para agregar o quitar un turno adicional.');
    if (diasAgregar.some((d) => diasQuitar.includes(d))) throw new ValidationError('Un mismo día no puede agregarse y quitarse a la vez.');

    const personal = await prisma.personal.findUnique({
      where: { id: Number(personalId) },
      select: { id: true, empresaId: true, nombres: true, apellidos: true, marcaAsistencia: true },
    });
    if (!personal) throw new NotFoundError('El trabajador no existe.');
    const nombre = `${personal.apellidos} ${personal.nombres}`.trim();
    const inicio = new Date(`${desde}T00:00:00Z`);
    const fin = new Date(`${hasta}T00:00:00Z`);

    const contrato = await prisma.contratoPersonal.findFirst({
      where: { personalId: personal.id, activo: true, esLocacionServicios: false, fechaInicio: { lte: fin }, OR: [{ fechaFin: null }, { fechaFin: { gte: inicio } }] },
      select: { id: true },
    });
    if (!contrato) {
      throw new ValidationError(`${nombre} no tiene un contrato de planilla vigente en el periodo (${formatoDia(desde)} al ${formatoDia(hasta)}): los locadores de servicios no tienen turnos adicionales.`);
    }

    // Planillas aprobadas: bloquean cualquier cambio en sus días
    const todosLosDias = [...diasAgregar, ...diasQuitar].sort();
    const planillas = await planillasQueCubren(prisma, personal.id, personal.empresaId, todosLosDias);
    const bloqueados = todosLosDias
      .map((dia) => ({ dia, planilla: planillas.find((p) => p.aprobada && dia >= p.desde && dia <= p.hasta) }))
      .filter((x) => x.planilla);
    if (bloqueados.length > 0) {
      const detalle = bloqueados.map((b) => `${formatoDia(b.dia)} (planilla "${b.planilla.descripcion}")`).join(', ');
      throw new ValidationError(`No se pueden cambiar los turnos adicionales de ${nombre} en ${detalle}: esa planilla ya está aprobada. Reábrala o revierta su aprobación y vuelva a intentar.`);
    }

    // Solo hay turno adicional en un día asistido (reloj o manual)
    if (diasAgregar.length > 0) {
      const hoy = diaPeru(new Date());
      const futuros = diasAgregar.filter((d) => d > hoy);
      if (futuros.length > 0) throw new ValidationError(`No se puede registrar un turno adicional en una fecha futura (${futuros.map(formatoDia).join(', ')}).`);
      const ordenados = [...diasAgregar].sort();
      const accesos = await prisma.accesoInstalacion.findMany({
        where: { personalIngresoId: personal.id, fechaHora: { gte: ventana(ordenados[0], ordenados[0]).gte, lt: ventana(ordenados[ordenados.length - 1], ordenados[ordenados.length - 1]).lt } },
        select: { fechaHora: true },
      });
      const asistidos = new Set(accesos.map((a) => diaPeru(a.fechaHora)));
      const sinAsistencia = diasAgregar.filter((d) => !asistidos.has(d));
      if (sinAsistencia.length > 0) {
        throw new ValidationError(`${nombre} no tiene asistencia registrada el ${sinAsistencia.map(formatoDia).join(', ')}: un turno adicional solo se registra en un día que el trabajador asistió. Registre primero su asistencia (reloj o marcación manual).`);
      }
    }

    const observacion = observaciones ? String(observaciones).trim().slice(0, 250) : null;
    const auditoria = usuarioId ? BigInt(usuarioId) : null;
    const resultado = await prisma.$transaction(async (tx) => {
      const existentes = await tx.turnoAdicionalPersonal.findMany({ where: { personalId: personal.id, fecha: { in: diasAgregar.map((d) => new Date(`${d}T00:00:00Z`)) } }, select: { fecha: true } });
      const yaRegistrados = new Set(existentes.map((e) => e.fecha.toISOString().slice(0, 10)));
      for (const dia of diasAgregar) {
        const fecha = new Date(`${dia}T00:00:00Z`);
        await tx.turnoAdicionalPersonal.upsert({
          where: { personalId_fecha: { personalId: personal.id, fecha } },
          create: { empresaId: personal.empresaId, personalId: personal.id, fecha, cantidad: 1, observaciones: observacion, creadoPor: auditoria, actualizadoPor: auditoria },
          update: { observaciones: observacion, actualizadoPor: auditoria },
        });
      }
      const quitados = diasQuitar.length
        ? await tx.turnoAdicionalPersonal.deleteMany({ where: { personalId: personal.id, fecha: { in: diasQuitar.map((d) => new Date(`${d}T00:00:00Z`)) } } })
        : { count: 0 };
      return { agregados: diasAgregar.filter((d) => !yaRegistrados.has(d)).length, quitados: quitados.count };
    });

    // Planillas pendientes que cubren esos días: ya calcularon sin este cambio y deben regenerarse
    const regenerar = [...new Set(planillas.filter((p) => !p.aprobada && todosLosDias.some((d) => d >= p.desde && d <= p.hasta)).map((p) => p.descripcion))];
    return { ...resultado, regenerar };
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && String(err.code).startsWith('P')) throw new DatabaseError('Error de base de datos al guardar los turnos adicionales', err.message);
    throw err;
  }
};

export default { guardar };
