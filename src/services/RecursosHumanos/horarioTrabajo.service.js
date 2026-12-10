import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';
import { ESTADO_PLANILLA } from '../../utils/planilla.constants.js';

/**
 * HORARIOS DE TRABAJO y su asignación a cada trabajador.
 *
 * Un horario define, para cada día de la semana (0 domingo ... 6 sábado): si se trabaja, la hora de ingreso, las horas de jornada y la
 * tolerancia de tardanza; y si el horario trabaja los feriados. La asignación al trabajador tiene vigencia (historial): al asignar un
 * horario nuevo se cierra el anterior el día previo. Un día sin hora de ingreso (horario flexible) no genera tardanza.
 *
 * Con el calendario laboral, el horario dice qué se esperaba de cada trabajador cada día; las horas se pagan por días, no por horas.
 */

const MS_DIA = 86400000;
const NOMBRES_DIA = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  throw new DatabaseError(`Error al ${contexto}: ${err.message}`);
};

const incluirHorario = { dias: { orderBy: { diaSemana: 'asc' } }, _count: { select: { asignaciones: true } } };

const validarDias = (dias) => {
  if (!Array.isArray(dias) || dias.length !== 7) throw new ValidationError('El horario debe definir los 7 días de la semana.');
  const vistos = new Set();
  return dias.map((d) => {
    const diaSemana = Number(d.diaSemana);
    if (!Number.isInteger(diaSemana) || diaSemana < 0 || diaSemana > 6 || vistos.has(diaSemana)) {
      throw new ValidationError('Los días del horario deben ser del 0 (domingo) al 6 (sábado), sin repetir.');
    }
    vistos.add(diaSemana);
    const laborable = Boolean(d.laborable);
    const horaEntrada = d.horaEntrada ? String(d.horaEntrada).trim() : null;
    if (horaEntrada && !/^([01]\d|2[0-3]):[0-5]\d$/.test(horaEntrada)) {
      throw new ValidationError(`La hora de ingreso del ${NOMBRES_DIA[diaSemana]} ("${d.horaEntrada}") no es válida: use hh:mm de 00:00 a 23:59.`);
    }
    const horasJornada = laborable ? Number(d.horasJornada || 0) : 0;
    if (!Number.isFinite(horasJornada) || horasJornada < 0 || horasJornada > 24) {
      throw new ValidationError(`Las horas de jornada del ${NOMBRES_DIA[diaSemana]} deben estar entre 0 y 24.`);
    }
    if (laborable && horasJornada === 0) throw new ValidationError(`El ${NOMBRES_DIA[diaSemana]} es laborable: indique sus horas de jornada.`);
    const toleranciaMinutos = Number(d.toleranciaMinutos ?? 10);
    if (!Number.isInteger(toleranciaMinutos) || toleranciaMinutos < 0 || toleranciaMinutos > 120) {
      throw new ValidationError(`La tolerancia del ${NOMBRES_DIA[diaSemana]} debe ser de 0 a 120 minutos.`);
    }
    return { diaSemana, laborable, horaEntrada: laborable ? horaEntrada : null, horasJornada, toleranciaMinutos };
  });
};

const listar = async ({ empresaId }) => {
  try {
    if (!empresaId) throw new ValidationError('Indique la empresa de los horarios.');
    return await prisma.horarioTrabajo.findMany({ where: { empresaId }, include: incluirHorario, orderBy: { nombre: 'asc' } });
  } catch (err) {
    manejarError(err, 'listar los horarios de trabajo');
  }
};

/** Crea o actualiza un horario con sus 7 días (los días se reemplazan completos) */
const guardar = async (data, usuarioId) => {
  try {
    const empresaId = Number(data.empresaId);
    if (!empresaId) throw new ValidationError('Indique la empresa del horario.');
    const nombre = String(data.nombre || '').trim().toUpperCase();
    if (!nombre) throw new ValidationError('El nombre del horario es obligatorio.');
    const dias = validarDias(data.dias);
    const base = { nombre, descripcion: data.descripcion ? String(data.descripcion).trim().toUpperCase().slice(0, 250) : null, laboraEnFeriados: Boolean(data.laboraEnFeriados), activo: data.activo !== false };

    const duplicado = await prisma.horarioTrabajo.findFirst({ where: { empresaId, nombre, ...(data.id ? { id: { not: Number(data.id) } } : {}) } });
    if (duplicado) throw new ConflictError(`Ya existe un horario llamado "${nombre}" en la empresa.`);

    const id = await prisma.$transaction(async (tx) => {
      let horarioId;
      if (data.id) {
        const existente = await tx.horarioTrabajo.findUnique({ where: { id: Number(data.id) } });
        if (!existente || Number(existente.empresaId) !== empresaId) throw new NotFoundError('El horario no existe en esta empresa.');
        await tx.horarioTrabajo.update({ where: { id: existente.id }, data: { ...base, actualizadoPor: usuarioId } });
        await tx.horarioTrabajoDia.deleteMany({ where: { horarioId: existente.id } });
        horarioId = existente.id;
      } else {
        horarioId = (await tx.horarioTrabajo.create({ data: { empresaId, ...base, creadoPor: usuarioId, actualizadoPor: usuarioId } })).id;
      }
      await tx.horarioTrabajoDia.createMany({ data: dias.map((d) => ({ ...d, horarioId })) });
      return horarioId;
    });
    return await prisma.horarioTrabajo.findUnique({ where: { id }, include: incluirHorario });
  } catch (err) {
    manejarError(err, 'guardar el horario de trabajo');
  }
};

const eliminar = async (id) => {
  try {
    const horario = await prisma.horarioTrabajo.findUnique({ where: { id }, include: { _count: { select: { asignaciones: true } } } });
    if (!horario) throw new NotFoundError(`No existe el horario ${id}.`);
    if (horario._count.asignaciones > 0) {
      throw new ConflictError(`No se puede eliminar el horario "${horario.nombre}": está asignado ${horario._count.asignaciones} vez(es) a trabajadores. Desactívelo si ya no se usa.`);
    }
    await prisma.horarioTrabajo.delete({ where: { id } });
    return { eliminado: true, id: Number(id) };
  } catch (err) {
    manejarError(err, 'eliminar el horario de trabajo');
  }
};

// Solo tienen horario los trabajadores en planilla (contrato vigente que no es locación de servicios): quien no tiene contrato o presta
// locación de servicios cobra por recibo por honorarios y no se le controla la jornada.
const contratoDePlanilla = (empresaId) => ({ contratosPersonal: { some: { empresaId, activo: true, esLocacionServicios: false } } });

/** Horario vigente de cada trabajador de planilla de la empresa (con marca de asistencia), para la pantalla de asignación */
const listarAsignaciones = async ({ empresaId }) => {
  try {
    if (!empresaId) throw new ValidationError('Indique la empresa de las asignaciones.');
    const trabajadores = await prisma.personal.findMany({
      where: { empresaId, cesado: false, marcaAsistencia: true, ...contratoDePlanilla(empresaId) },
      select: {
        id: true, nombres: true, apellidos: true, numeroDocumento: true,
        horariosAsignados: { where: { vigenteHasta: null }, include: { horario: { select: { id: true, nombre: true } } }, orderBy: { vigenteDesde: 'desc' }, take: 1 },
      },
      orderBy: [{ apellidos: 'asc' }, { nombres: 'asc' }],
    });
    return trabajadores.map((t) => ({
      personalId: Number(t.id),
      nombre: `${t.apellidos} ${t.nombres}`.trim(),
      numeroDocumento: t.numeroDocumento,
      horarioId: t.horariosAsignados[0] ? Number(t.horariosAsignados[0].horario.id) : null,
      horario: t.horariosAsignados[0]?.horario.nombre || null,
      vigenteDesde: t.horariosAsignados[0]?.vigenteDesde || null,
    }));
  } catch (err) {
    manejarError(err, 'listar las asignaciones de horario');
  }
};

/** Asigna un horario a varios trabajadores desde una fecha; cierra la asignación vigente anterior el día previo */
const asignar = async ({ horarioId, personalIds, vigenteDesde }, usuarioId) => {
  try {
    const horario = await prisma.horarioTrabajo.findUnique({ where: { id: Number(horarioId) } });
    if (!horario) throw new ValidationError('Elija el horario que se asignará.');
    if (!Array.isArray(personalIds) || personalIds.length === 0) throw new ValidationError('Elija al menos un trabajador.');
    if (!vigenteDesde || Number.isNaN(new Date(vigenteDesde).getTime())) throw new ValidationError('Indique desde qué fecha rige el horario.');
    // La fecha llega como medianoche local de Perú (toISOString): se toma su día calendario
    const fechaDesde = new Date(new Date(vigenteDesde).getTime() - 5 * 3600000);
    const inicio = new Date(Date.UTC(fechaDesde.getUTCFullYear(), fechaDesde.getUTCMonth(), fechaDesde.getUTCDate()));

    const trabajadores = await prisma.personal.findMany({ where: { id: { in: personalIds.map(Number) }, empresaId: horario.empresaId }, select: { id: true, nombres: true, apellidos: true, contratosPersonal: { where: { empresaId: horario.empresaId, activo: true, esLocacionServicios: false }, select: { id: true }, take: 1 } } });
    if (trabajadores.length !== personalIds.length) throw new ValidationError('Algún trabajador elegido no pertenece a la empresa del horario.');
    const sinContratoPlanilla = trabajadores.filter((t) => t.contratosPersonal.length === 0).map((t) => `${t.apellidos} ${t.nombres}`.trim());
    if (sinContratoPlanilla.length > 0) {
      throw new ValidationError(`No se asigna horario a quien no tiene contrato de planilla vigente (sin contrato o locación de servicios): ${sinContratoPlanilla.join(', ')}.`);
    }

    await prisma.$transaction(async (tx) => {
      for (const t of trabajadores) {
        // Un horario se puede cambiar con efecto retroactivo mientras NINGUNA planilla aprobada lo haya usado: las planillas pendientes se regeneran
        // y recalculan con el horario nuevo, pero una aprobada ya descontó tardanzas y faltas con el anterior y no debe alterarse.
        const planillaAprobada = await tx.planillaTrabajador.findFirst({
          where: { personalId: t.id, planilla: { fechaFin: { gte: inicio }, estadoId: { in: [ESTADO_PLANILLA.APROBADO_JEFE_PERSONAL, ESTADO_PLANILLA.APROBADO_GERENCIA] } } },
          select: { planilla: { select: { descripcion: true, fechaFin: true } } },
          orderBy: { planilla: { fechaFin: 'desc' } },
        });
        if (planillaAprobada) {
          const aTextoPlanilla = (d) => d.toISOString().slice(0, 10).split('-').reverse().join('/');
          throw new ConflictError(`${t.apellidos} ${t.nombres} ya tiene la planilla aprobada "${planillaAprobada.planilla.descripcion}" (hasta el ${aTextoPlanilla(planillaAprobada.planilla.fechaFin)}), que usó su horario: no se puede cambiar con efecto desde el ${aTextoPlanilla(inicio)}. Elija una fecha posterior al ${aTextoPlanilla(planillaAprobada.planilla.fechaFin)}.`);
        }
        const vigentes = await tx.personalHorario.findMany({ where: { personalId: t.id, OR: [{ vigenteHasta: null }, { vigenteHasta: { gte: inicio } }] }, orderBy: { vigenteDesde: 'asc' }, include: { horario: { select: { nombre: true } } } });
        let corregido = false;
        for (const v of vigentes) {
          // Mismo inicio y aún vigente: es una corrección del horario asignado (p. ej. se eligió mal al asignarlo), no un cambio posterior.
          // Se reemplaza el horario de esa misma asignación para no dejar una vigencia de cero días.
          if (v.vigenteDesde.getTime() === inicio.getTime() && !v.vigenteHasta) {
            await tx.personalHorario.update({ where: { id: v.id }, data: { horarioId: horario.id, actualizadoPor: usuarioId } });
            corregido = true;
            continue;
          }
          // Una asignación que empieza en la fecha elegida o después y que ninguna planilla aprobada usó queda sustituida por la nueva
          if (v.vigenteDesde >= inicio) {
            await tx.personalHorario.delete({ where: { id: v.id } });
            continue;
          }
          await tx.personalHorario.update({ where: { id: v.id }, data: { vigenteHasta: new Date(inicio.getTime() - MS_DIA), actualizadoPor: usuarioId } });
        }
        if (corregido) continue;
        await tx.personalHorario.create({ data: { personalId: t.id, horarioId: horario.id, vigenteDesde: inicio, creadoPor: usuarioId, actualizadoPor: usuarioId } });
      }
    });
    return { asignados: trabajadores.length };
  } catch (err) {
    manejarError(err, 'asignar el horario');
  }
};

/**
 * Horarios de los trabajadores durante un periodo para la planilla: mapa personalId → asignaciones (con los días del horario),
 * ordenadas por vigencia. Usa `horarioDelDia` para resolver el horario de un día concreto.
 */
export async function cargarHorariosPeriodo(db, personalIds, desde, hasta) {
  const inicio = new Date(`${desde}T00:00:00Z`);
  const fin = new Date(`${hasta}T00:00:00Z`);
  const filas = personalIds.length
    ? await db.personalHorario.findMany({
        where: { personalId: { in: personalIds.map(Number) }, vigenteDesde: { lte: fin }, OR: [{ vigenteHasta: null }, { vigenteHasta: { gte: inicio } }] },
        include: { horario: { include: { dias: true } } },
        orderBy: { vigenteDesde: 'asc' },
      })
    : [];
  const mapa = new Map(personalIds.map((id) => [Number(id), []]));
  for (const f of filas) mapa.get(Number(f.personalId)).push({ desde: f.vigenteDesde.toISOString().slice(0, 10), hasta: f.vigenteHasta ? f.vigenteHasta.toISOString().slice(0, 10) : '9999-12-31', horario: f.horario });
  return mapa;
}

/** Horario (y su configuración del día de la semana) de un trabajador en una fecha yyyy-MM-dd, o null si no tiene horario ese día */
export const horarioDelDia = (asignaciones, diaTexto, diaSemana) => {
  const asignacion = (asignaciones || []).find((a) => a.desde <= diaTexto && diaTexto <= a.hasta);
  if (!asignacion) return null;
  const dia = asignacion.horario.dias.find((d) => d.diaSemana === diaSemana);
  return dia ? { horario: asignacion.horario, dia } : null;
};

export default { listar, guardar, eliminar, listarAsignaciones, asignar };
