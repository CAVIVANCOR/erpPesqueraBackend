import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError } from '../../utils/errors.js';
import { esJornadaManual, minutosTardanzaHorario, horasTrabajadas } from './planilla/planillaAsistenciaDias.js';
import { cargarHorariosPeriodo, horarioDelDia } from './horarioTrabajo.service.js';

/**
 * Marcaciones (jornadas de control de acceso) de los trabajadores de una planilla, dentro del periodo de la planilla.
 * Solo lectura: se muestran en el detalle de cada boleta para sustentar los días laborados. Las correcciones se hacen en
 * Accesos a Instalaciones (filtro "Marcas impares por completar"), nunca desde la planilla.
 */

const OFFSET_PERU = '-05:00';
const DESFASE_PERU_MS = 5 * 60 * 60 * 1000;

// Día (yyyy-MM-dd) en hora de Perú de un instante
const diaPeru = (instante) => new Date(instante.getTime() - DESFASE_PERU_MS).toISOString().slice(0, 10);


const obtener = async (planillaId) => {
  try {
    const planilla = await prisma.planilla.findUnique({
      where: { id: planillaId },
      select: { id: true, fechaInicio: true, fechaFin: true, trabajadores: { select: { personalId: true } } },
    });
    if (!planilla) throw new NotFoundError('La planilla no existe');

    // Las fechas del periodo se guardan como fecha (medianoche UTC): se toma el día calendario y se abre la ventana en hora de Perú.
    const desde = planilla.fechaInicio.toISOString().slice(0, 10);
    const hasta = planilla.fechaFin.toISOString().slice(0, 10);
    const inicioVentana = new Date(`${desde}T00:00:00${OFFSET_PERU}`);
    const finVentana = new Date(new Date(`${hasta}T00:00:00${OFFSET_PERU}`).getTime() + 86400000);
    const personalIds = [...new Set(planilla.trabajadores.map((t) => t.personalId))];

    const accesos = personalIds.length
      ? await prisma.accesoInstalacion.findMany({
          where: { personalIngresoId: { in: personalIds }, fechaHora: { gte: inicioVentana, lt: finVentana } },
          select: {
            id: true,
            personalIngresoId: true,
            fechaHora: true,
            fechaHoraSalidaDefinitiva: true,
            accesoSellado: true,
            observaciones: true,
            detalles: { select: { fechaHora: true, tipoMovimiento: { select: { nombre: true } } }, orderBy: { fechaHora: 'asc' } },
          },
          orderBy: { fechaHora: 'asc' },
        })
      : [];

    // La tardanza se evalúa con la hora de ingreso y la tolerancia del horario que tenía el trabajador ese día (sin horario o sin hora: no hay tardanza)
    const horarios = await cargarHorariosPeriodo(prisma, personalIds, desde, hasta);
    const tardanzaDe = (a) => {
      if (esJornadaManual(a.observaciones)) return 0;
      const dia = diaPeru(a.fechaHora);
      const horario = horarioDelDia(horarios.get(Number(a.personalIngresoId)), dia, new Date(`${dia}T00:00:00Z`).getUTCDay());
      return horario ? minutosTardanzaHorario(a.fechaHora, horario.dia.horaEntrada, horario.dia.toleranciaMinutos) : 0;
    };
    const porTrabajador = new Map(personalIds.map((id) => [Number(id), []]));
    accesos.forEach((a) => {
      const marcas = a.detalles.map((d) => ({ fechaHora: d.fechaHora, movimiento: String(d.tipoMovimiento?.nombre || '').toUpperCase() }));
      porTrabajador.get(Number(a.personalIngresoId)).push({
        accesoId: a.id,
        dia: diaPeru(a.fechaHora),
        marcas,
        horasTrabajadas: horasTrabajadas(marcas),
        estado: a.accesoSellado || a.fechaHoraSalidaDefinitiva ? 'COMPLETA' : 'ABIERTA',
        observaciones: a.observaciones || null,
        // Tardanza según el horario del trabajador: solo se muestra, no se descuenta. Las jornadas registradas a mano no tienen hora real.
        tardanzaMin: tardanzaDe(a),
      });
    });

    return {
      planillaId: planilla.id,
      desde,
      hasta,
      trabajadores: [...porTrabajador.entries()].map(([personalId, jornadas]) => ({
        personalId,
        jornadas,
        totales: {
          dias: new Set(jornadas.map((j) => j.dia)).size,
          horas: Math.round(jornadas.reduce((s, j) => s + j.horasTrabajadas, 0) * 100) / 100,
          abiertas: jornadas.filter((j) => j.estado === 'ABIERTA').length,
          minutosTardanza: jornadas.reduce((s, j) => s + j.tardanzaMin, 0),
          diasTarde: jornadas.filter((j) => j.tardanzaMin > 0).length,
        },
      })),
    };
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && String(err.code).startsWith('P')) throw new DatabaseError('Error de base de datos al consultar las marcaciones de la planilla', err.message);
    throw err;
  }
};

export default { obtener };
