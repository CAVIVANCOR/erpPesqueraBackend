import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';
import { esFeriado } from '../../utils/feriadosPeru.util.js';
import { ESTADO_PLANILLA } from '../../utils/planilla.constants.js';

/**
 * CALENDARIO LABORAL de la empresa: cómo se configuró cada día del mes (laborable, sábado, domingo, feriado o no laborable pagado).
 *
 * Es la base de la planilla: se configura UNA VEZ al mes (pantalla gráfica), se aplica a todos los trabajadores y sobre él se suman
 * el horario de cada uno y su asistencia (reloj o manual). Se puede editar mientras ninguna planilla del mes esté aprobada por gerencia.
 * Un mes sin configurar no se puede liquidar: la planilla avisa qué mes falta.
 *
 * Tipos de día:
 *  - LABORABLE / SABADO: se trabaja según el horario de cada trabajador.
 *  - DOMINGO: descanso, se paga automáticamente.
 *  - FERIADO / NO_LABORABLE: se pagan automáticamente; solo se trabajan si el horario del trabajador "labora en feriados".
 */

export const TIPOS_DIA = ['LABORABLE', 'SABADO', 'DOMINGO', 'FERIADO', 'NO_LABORABLE'];
const MS_DIA = 86400000;

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  throw new DatabaseError(`Error al ${contexto}: ${err.message}`);
};

const nombreMes = (mes) => String(mes).padStart(2, '0');
const diasDelMes = (anio, mes) => new Date(Date.UTC(anio, mes, 0)).getUTCDate();
const textoDia = (anio, mes, dia) => `${anio}-${nombreMes(mes)}-${String(dia).padStart(2, '0')}`;

const validarMes = ({ empresaId, anio, mes }) => {
  if (!empresaId) throw new ValidationError('Indique la empresa del calendario laboral.');
  if (!Number.isInteger(anio) || anio < 2000 || anio > 2100) throw new ValidationError(`El año ${anio} no es válido.`);
  if (!Number.isInteger(mes) || mes < 1 || mes > 12) throw new ValidationError(`El mes ${mes} no es válido (1 a 12).`);
};

/** Propuesta inicial de un mes: feriados nacionales, domingos, sábados y resto laborables (RRHH la revisa y la guarda) */
const propuestaDelMes = (anio, mes) =>
  Array.from({ length: diasDelMes(anio, mes) }, (_, i) => {
    const fecha = textoDia(anio, mes, i + 1);
    const diaSemana = new Date(`${fecha}T00:00:00Z`).getUTCDay();
    if (esFeriado(fecha)) return { fecha, tipoDia: 'FERIADO', descripcion: 'FERIADO NACIONAL' };
    if (diaSemana === 0) return { fecha, tipoDia: 'DOMINGO', descripcion: null };
    if (diaSemana === 6) return { fecha, tipoDia: 'SABADO', descripcion: null };
    return { fecha, tipoDia: 'LABORABLE', descripcion: null };
  });

/** Planillas de la empresa cuyo periodo toca el mes */
const planillasDelMes = (empresaId, anio, mes) =>
  prisma.planilla.findMany({
    where: { empresaId, fechaInicio: { lte: new Date(Date.UTC(anio, mes, 0)) }, fechaFin: { gte: new Date(Date.UTC(anio, mes - 1, 1)) } },
    select: { id: true, descripcion: true, estadoId: true },
  });

/** Calendario guardado del mes o, si no se configuró, la propuesta inicial marcada como no configurada */
const obtenerMes = async ({ empresaId, anio, mes }) => {
  try {
    validarMes({ empresaId, anio, mes });
    const guardados = await prisma.calendarioLaboralDia.findMany({
      where: { empresaId, fecha: { gte: new Date(Date.UTC(anio, mes - 1, 1)), lte: new Date(Date.UTC(anio, mes, 0)) } },
    });
    const porFecha = new Map(guardados.map((g) => [g.fecha.toISOString().slice(0, 10), g]));
    const propuesta = propuestaDelMes(anio, mes);
    const configurado = porFecha.size === propuesta.length;
    const dias = propuesta.map((p) => {
      const g = porFecha.get(p.fecha);
      return g ? { fecha: p.fecha, tipoDia: g.tipoDia, descripcion: g.descripcion } : p;
    });
    const planillas = await planillasDelMes(empresaId, anio, mes);
    return {
      empresaId, anio, mes, configurado, dias,
      planillas: planillas.map((p) => ({ id: Number(p.id), descripcion: p.descripcion, estadoId: Number(p.estadoId) })),
      bloqueado: planillas.some((p) => Number(p.estadoId) === ESTADO_PLANILLA.APROBADO_GERENCIA),
    };
  } catch (err) {
    manejarError(err, 'obtener el calendario laboral');
  }
};

/** Guarda el calendario del mes completo (todos sus días). Se rechaza si hay una planilla del mes aprobada por gerencia. */
const guardarMes = async ({ empresaId, anio, mes, dias }, usuarioId) => {
  try {
    validarMes({ empresaId, anio, mes });
    if (!Array.isArray(dias) || dias.length !== diasDelMes(anio, mes)) {
      throw new ValidationError(`El calendario de ${nombreMes(mes)}/${anio} debe incluir sus ${diasDelMes(anio, mes)} días.`);
    }
    const fechasEsperadas = propuestaDelMes(anio, mes).map((p) => p.fecha);
    const normalizados = dias.map((d, i) => {
      if (d.fecha !== fechasEsperadas[i]) throw new ValidationError(`El día ${i + 1} del calendario debe ser ${fechasEsperadas[i]} (se recibió ${d.fecha}).`);
      if (!TIPOS_DIA.includes(d.tipoDia)) throw new ValidationError(`El día ${d.fecha} tiene un tipo no válido ("${d.tipoDia}"). Use: ${TIPOS_DIA.join(', ')}.`);
      return { fecha: new Date(`${d.fecha}T00:00:00Z`), tipoDia: d.tipoDia, descripcion: d.descripcion ? String(d.descripcion).trim().toUpperCase().slice(0, 100) : null };
    });

    const planillas = await planillasDelMes(empresaId, anio, mes);
    const aprobadas = planillas.filter((p) => Number(p.estadoId) === ESTADO_PLANILLA.APROBADO_GERENCIA);
    if (aprobadas.length > 0) {
      throw new ConflictError(
        `No se puede cambiar el calendario de ${nombreMes(mes)}/${anio}: ya hay ${aprobadas.length} planilla(s) aprobada(s) por gerencia (${aprobadas.map((p) => p.descripcion).join('; ')}). Revierta primero su aprobación.`,
      );
    }

    await prisma.$transaction(
      async (tx) => {
        for (const d of normalizados) {
          await tx.calendarioLaboralDia.upsert({
            where: { empresaId_fecha: { empresaId, fecha: d.fecha } },
            create: { empresaId, fecha: d.fecha, tipoDia: d.tipoDia, descripcion: d.descripcion, creadoPor: usuarioId, actualizadoPor: usuarioId },
            update: { tipoDia: d.tipoDia, descripcion: d.descripcion, actualizadoPor: usuarioId },
          });
        }
      },
      { timeout: 60000 },
    );
    // Las planillas pendientes del mes se calcularon con el calendario anterior: hay que regenerarlas
    return { guardado: true, planillasPorRegenerar: planillas.map((p) => p.descripcion) };
  } catch (err) {
    manejarError(err, 'guardar el calendario laboral');
  }
};

/**
 * Calendario de un periodo para la planilla: mapa fecha → { tipoDia, descripcion }. Cada mes que toca el periodo debe estar
 * completamente configurado; si no, lanza un error que dice qué mes configurar.
 * @param {Object} db - Cliente de Prisma o transacción
 * @param {string} desde - yyyy-MM-dd
 * @param {string} hasta - yyyy-MM-dd
 */
export async function cargarCalendario(db, empresaId, desde, hasta) {
  const inicio = new Date(`${desde}T00:00:00Z`);
  const fin = new Date(`${hasta}T00:00:00Z`);
  const filas = await db.calendarioLaboralDia.findMany({ where: { empresaId, fecha: { gte: inicio, lte: fin } } });
  const mapa = new Map(filas.map((f) => [f.fecha.toISOString().slice(0, 10), { tipoDia: f.tipoDia, descripcion: f.descripcion }]));
  const faltantes = new Set();
  for (let t = inicio.getTime(); t <= fin.getTime(); t += MS_DIA) {
    const texto = new Date(t).toISOString().slice(0, 10);
    if (!mapa.has(texto)) faltantes.add(`${texto.slice(5, 7)}/${texto.slice(0, 4)}`);
  }
  if (faltantes.size > 0) {
    throw new ValidationError(
      `Falta configurar el calendario laboral de ${[...faltantes].join(', ')}. Configúrelo en Planillas → Asistencia → Calendario laboral (feriados, sábados y domingos del mes) y genere la planilla de nuevo.`,
    );
  }
  return mapa;
}

export default { obtenerMes, guardarMes, cargarCalendario, propuestaDelMes };
