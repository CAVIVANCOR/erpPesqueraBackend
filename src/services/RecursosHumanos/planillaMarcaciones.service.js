import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError } from '../../utils/errors.js';
import { esJornadaManual, minutosTardanza } from './planilla/planillaAsistenciaDias.js';

/**
 * Marcaciones (jornadas de control de acceso) de los trabajadores de una planilla, dentro del periodo de la planilla.
 * Solo lectura: se muestran en el detalle de cada boleta para sustentar los días laborados. Las correcciones se hacen en
 * Accesos a Instalaciones (filtro "Marcas impares por completar"), nunca desde la planilla.
 */

const OFFSET_PERU = '-05:00';
const DESFASE_PERU_MS = 5 * 60 * 60 * 1000;

// Día (yyyy-MM-dd) en hora de Perú de un instante
const diaPeru = (instante) => new Date(instante.getTime() - DESFASE_PERU_MS).toISOString().slice(0, 10);

const ES_INGRESO = new Set(['INGRESO INICIAL', 'INGRESO TEMPORAL']);
const ES_SALIDA = new Set(['SALIDA TEMPORAL', 'SALIDA DEFINITIVA']);

/**
 * Horas trabajadas de una jornada: suma de los tramos ingreso -> salida consecutivos. Un ingreso sin su salida
 * (jornada abierta) no suma: no se inventa ninguna hora.
 */
const horasTrabajadas = (marcas) => {
  let minutos = 0;
  for (let i = 0; i < marcas.length - 1; i++) {
    if (ES_INGRESO.has(marcas[i].movimiento) && ES_SALIDA.has(marcas[i + 1].movimiento)) {
      minutos += (new Date(marcas[i + 1].fechaHora) - new Date(marcas[i].fechaHora)) / 60000;
      i++;
    }
  }
  return Math.round((minutos / 60) * 100) / 100;
};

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

    // Solo el personal con horario rígido (esAdministrativo) tiene hora de ingreso: el de horario flexible no acumula tardanza
    const rigidos = new Set(
      (await prisma.personal.findMany({ where: { id: { in: personalIds }, esAdministrativo: true }, select: { id: true } })).map((p) => Number(p.id)),
    );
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
        // Tardanza (hora oficial 08:30, tolerancia 10 min): solo se muestra, no se descuenta. Las jornadas registradas a mano no tienen hora real.
        tardanzaMin: esJornadaManual(a.observaciones) || !rigidos.has(Number(a.personalIngresoId)) ? 0 : minutosTardanza(a.fechaHora),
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
