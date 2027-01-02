import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';
import vacacionesService from './vacaciones.service.js';
import diasLaboradosService from './diasLaborados.service.js';
import { prepararAsistencia, clasificarDiasConHorario, indiceDeTexto, textoDeIndice } from './planilla/planillaAsistenciaDias.js';

/**
 * RESOLUCIÓN DE LA ASISTENCIA por la jefa de personal (AsistenciaResolucion) y COMPENSACIÓN DE HORAS.
 *
 * Flujo: el trabajador avisa que no asistirá un día y pide compensar; la jefa acuerda cómo. Al leer las marcaciones, la jefa primero
 * corrige las marcaciones y luego marca cada día laborable sin asistencia como:
 *   INJUSTIFICADA          → falta, se descuenta.
 *   COMPENSADA_HORAS       → se paga completo; el trabajador recupera las horas con horas extra. El saldo se arrastra de mes en mes
 *                            hasta agotarse; al cierre de cada mes la jefa elige EXTENDER o PERDONAR. Nunca se descuenta.
 *                            También sirve para un PERMISO POR HORAS en un día asistido (unas horas por recuperar).
 *   COMPENSADA_VACACIONES  → se registra una vacación de ese día (consume el saldo del periodo vacacional) y se paga como tal.
 *   VIAJE_COMISION         → asistido: cuenta como día laborado (el trabajador está en provincia por asuntos de la empresa).
 *   DESCANSO_SUSTITUTORIO  → día libre pagado que compensa un feriado trabajado: ese feriado no se paga doble en la misma planilla.
 * La planilla no se genera mientras haya días laborables sin resolver (planillaCalculo.js).
 */

const MS_DIA = 86400000;
export const RESOLUCIONES = ['INJUSTIFICADA', 'COMPENSADA_HORAS', 'COMPENSADA_VACACIONES', 'VIAJE_COMISION', 'DESCANSO_SUSTITUTORIO'];

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  throw new DatabaseError(`Error al ${contexto}: ${err.message}`);
};

const aFechaUtc = (texto) => new Date(`${texto}T00:00:00Z`);
const finDeMes = (fecha) => new Date(Date.UTC(fecha.getUTCFullYear(), fecha.getUTCMonth() + 1, 0));
const esUltimoDiaDelMes = (fecha) => new Date(fecha.getTime() + MS_DIA).getUTCDate() === 1;
const formatoDia = (texto) => texto.split('-').reverse().slice(0, 2).join('/');

/**
 * Horas por compensar de cada falta compensada con horas, ya descontadas las horas extra que el trabajador hizo DESPUÉS de la falta
 * (de la más antigua a la más reciente). Las perdonadas no cuentan. Las horas extra salen de las marcas del reloj y el horario.
 * @returns {Promise<Array<{personalId, resolucion, horas, compensadas, pendientes}>>}
 */
async function calcularCompensaciones(db, empresaId, personalIds, hasta) {
  const filas = await db.asistenciaResolucion.findMany({
    where: { empresaId, resolucion: 'COMPENSADA_HORAS', perdonada: false, fecha: { lte: aFechaUtc(hasta) }, ...(personalIds ? { personalId: { in: personalIds.map(Number) } } : {}) },
    orderBy: [{ personalId: 'asc' }, { fecha: 'asc' }],
  });
  const porPersonal = new Map();
  for (const f of filas) porPersonal.set(Number(f.personalId), [...(porPersonal.get(Number(f.personalId)) || []), f]);

  const resultado = [];
  for (const [personalId, faltas] of porPersonal) {
    const desde = faltas[0].fecha.toISOString().slice(0, 10);
    // Horas extra del trabajador entre la primera falta y el corte
    const datos = await prepararAsistencia(db, { empresaId, fechaInicio: aFechaUtc(desde), fechaFin: aFechaUtc(hasta) }, [personalId]);
    const suspensiones = (await vacacionesService.suspensionesEnPeriodo(db, [personalId], aFechaUtc(desde), aFechaUtc(hasta))).get(personalId) || [];
    const extras = clasificarDiasConHorario({ inicio: indiceDeTexto(desde), fin: indiceDeTexto(hasta) }, suspensiones, personalId, datos).extraPorDia.map((e) => ({ ...e }));
    for (const falta of faltas) {
      const diaFalta = indiceDeTexto(falta.fecha.toISOString().slice(0, 10));
      let debe = Number(falta.horasPorCompensar || 0);
      let compensadas = 0;
      for (const extra of extras) {
        if (debe <= 0) break;
        if (extra.dia <= diaFalta || extra.horas <= 0) continue;
        const toma = Math.min(debe, extra.horas);
        extra.horas -= toma;
        debe -= toma;
        compensadas += toma;
      }
      resultado.push({ personalId, resolucion: falta, horas: Number(falta.horasPorCompensar || 0), compensadas: Math.round(compensadas * 100) / 100, pendientes: Math.round(debe * 100) / 100 });
    }
  }
  return resultado;
}

/** Horas por compensar pendientes de cada trabajador al corte (para mostrarlas en la boleta y descontarlas de las horas extra pagables) */
export async function horasPendientesDeCompensar(db, empresaId, personalIds, fechaCorte) {
  const mapa = new Map();
  if (!personalIds.length) return mapa;
  const filas = await calcularCompensaciones(db, empresaId, personalIds, new Date(fechaCorte).toISOString().slice(0, 10));
  for (const f of filas) mapa.set(f.personalId, (mapa.get(f.personalId) || 0) + f.pendientes);
  return mapa;
}

/**
 * Al liquidar la planilla que cierra el mes (su fecha fin es el último día del mes), las horas por compensar con plazo vencido obligan a
 * decidir: la jefa debe EXTENDER el plazo (se arrastra al mes siguiente) o PERDONARLAS. Nunca se descuentan.
 */
export async function validarCompensacionesAlCierre(db, planilla, personalIds) {
  const fin = new Date(planilla.fechaFin);
  if (!personalIds.length || !esUltimoDiaDelMes(fin)) return;
  const hasta = fin.toISOString().slice(0, 10);
  const filas = (await calcularCompensaciones(db, planilla.empresaId, personalIds, hasta)).filter(
    (f) => f.pendientes > 0 && f.resolucion.fechaLimiteCompensacion && f.resolucion.fechaLimiteCompensacion <= fin,
  );
  if (filas.length === 0) return;
  const personal = await db.personal.findMany({ where: { id: { in: [...new Set(filas.map((f) => f.personalId))] } }, select: { id: true, nombres: true, apellidos: true } });
  const nombres = new Map(personal.map((p) => [Number(p.id), `${p.apellidos} ${p.nombres}`.trim()]));
  const detalle = filas
    .slice(0, 8)
    .map((f) => `${nombres.get(f.personalId)}: faltan ${f.pendientes} h de la falta del ${formatoDia(f.resolucion.fecha.toISOString().slice(0, 10))}`)
    .join('; ');
  throw new ValidationError(
    `Hay horas por compensar con plazo vencido al cierre del mes: ${detalle}${filas.length > 8 ? '; ...' : ''}. La jefa de personal debe EXTENDERLAS al mes siguiente o PERDONARLAS en Planillas → Asistencia → Compensaciones, y luego generar la planilla de nuevo.`,
  );
}

/**
 * Faltas por resolver de los trabajadores hábiles de un periodo (los mismos de "Días laborados por trabajador"): días laborables sin
 * asistencia, vacación ni licencia, junto con las resoluciones ya registradas.
 */
const faltasPorResolver = async ({ empresaId, fechaInicio, fechaFin, periodicidadDias, tipoPlanilla }) => {
  try {
    const base = await diasLaboradosService.listar({ empresaId, fechaInicio, fechaFin, periodicidadDias, tipoPlanilla });
    const controlados = base.trabajadores.filter((t) => t.marcaAsistencia);
    const ids = controlados.map((t) => t.personalId);
    if (ids.length === 0) return { desde: base.desde, hasta: base.hasta, trabajadores: [] };

    const datos = await prepararAsistencia(prisma, { empresaId: Number(empresaId), fechaInicio: aFechaUtc(base.desde), fechaFin: aFechaUtc(base.hasta) }, ids);
    const suspensiones = await vacacionesService.suspensionesEnPeriodo(prisma, ids, aFechaUtc(base.desde), aFechaUtc(base.hasta));
    const trabajadores = controlados.map((t) => {
      const clase = clasificarDiasConHorario({ inicio: indiceDeTexto(t.habilDesde), fin: indiceDeTexto(t.habilHasta) }, suspensiones.get(t.personalId) || [], t.personalId, datos);
      const resueltas = [...(datos.resoluciones.get(t.personalId)?.entries() || [])]
        .map(([dia, r]) => ({ fecha: textoDeIndice(dia), resolucion: r.resolucion, horasPorCompensar: r.horasPorCompensar === null ? null : Number(r.horasPorCompensar), observaciones: r.observaciones }))
        .sort((a, b) => a.fecha.localeCompare(b.fecha));
      return {
        personalId: t.personalId,
        nombre: t.nombre,
        sinHorario: clase.sinHorario.length > 0,
        sinResolver: clase.sinResolver.map(textoDeIndice),
        resueltas,
      };
    });
    return { desde: base.desde, hasta: base.hasta, trabajadores };
  } catch (err) {
    manejarError(err, 'consultar las faltas por resolver');
  }
};

/** Periodo vacacional con días libres del trabajador (el más antiguo primero) y el tipo de suspensión de descanso vacacional */
const prepararVacacion = async (personalId) => {
  const tipo = await prisma.tipoSuspensionLaboral.findFirst({ where: { esDescansoVacacional: true, activo: true }, orderBy: { id: 'asc' } });
  if (!tipo) throw new ValidationError('No existe un tipo de suspensión de descanso vacacional activo. Créelo en Vacaciones y Suspensiones.');
  const periodos = await prisma.periodoVacacional.findMany({ where: { personalId, activo: true }, orderBy: { numeroPeriodo: 'asc' } });
  return { tipo, periodos };
};

/**
 * Registra la resolución de uno o varios días de un trabajador.
 * @param {{empresaId, personalId, fechas: string[], resolucion, horasPorCompensar?, observaciones?}} data (fechas yyyy-MM-dd)
 */
const resolver = async (data, usuarioId) => {
  try {
    const empresaId = Number(data.empresaId);
    const personalId = Number(data.personalId);
    const resolucion = String(data.resolucion || '').toUpperCase();
    if (!empresaId || !personalId) throw new ValidationError('Indique la empresa y el trabajador.');
    if (!RESOLUCIONES.includes(resolucion)) throw new ValidationError(`La resolución debe ser una de: ${RESOLUCIONES.join(', ')}.`);
    if (!Array.isArray(data.fechas) || data.fechas.length === 0 || data.fechas.some((f) => !/^\d{4}-\d{2}-\d{2}$/.test(f))) {
      throw new ValidationError('Elija los días a resolver (formato aaaa-mm-dd).');
    }
    const horas = data.horasPorCompensar === undefined || data.horasPorCompensar === null || data.horasPorCompensar === '' ? null : Number(data.horasPorCompensar);
    if (resolucion === 'COMPENSADA_HORAS' && (!Number.isFinite(horas) || horas <= 0 || horas > 24)) {
      throw new ValidationError('Indique las horas por compensar (mayor que 0 y hasta 24).');
    }
    const personal = await prisma.personal.findUnique({ where: { id: personalId }, select: { id: true, nombres: true, apellidos: true } });
    if (!personal) throw new NotFoundError('El trabajador indicado no existe.');
    const observaciones = data.observaciones ? String(data.observaciones).trim().toUpperCase().slice(0, 250) : null;

    const fechas = [...new Set(data.fechas)].sort();
    const previas = await prisma.asistenciaResolucion.findMany({ where: { personalId, fecha: { in: fechas.map(aFechaUtc) } } });
    const conVacacion = previas.find((p) => p.suspensionLaboralId);
    if (conVacacion) {
      throw new ConflictError(`El ${formatoDia(conVacacion.fecha.toISOString().slice(0, 10))} ya está registrado como vacaciones. Quite esa resolución primero para cambiarla.`);
    }

    const vacacion = resolucion === 'COMPENSADA_VACACIONES' ? await prepararVacacion(personalId) : null;
    for (const fecha of fechas) {
      const dia = aFechaUtc(fecha);
      let suspensionLaboralId = null;
      if (vacacion) {
        // El periodo más antiguo con días libres; si ninguno alcanza, el error dice qué falta
        let creada = null;
        let ultimoError = null;
        for (const periodo of vacacion.periodos) {
          try {
            creada = await vacacionesService.crearSuspension({
              personalId, tipoSuspensionLaboralId: vacacion.tipo.id, periodoVacacionalId: periodo.id, fechaInicio: dia, fechaFin: dia,
              estado: 'PROGRAMADA', observaciones: 'COMPENSACION DE FALTA CON VACACIONES', creadoPor: usuarioId,
            });
            break;
          } catch (err) {
            ultimoError = err;
          }
        }
        if (!creada) {
          throw new ValidationError(
            vacacion.periodos.length === 0
              ? `${personal.apellidos} ${personal.nombres} no tiene periodos vacacionales: genérelos en Vacaciones y Suspensiones antes de compensar con vacaciones.`
              : `No se pudo compensar el ${formatoDia(fecha)} con vacaciones: ${ultimoError?.message || 'sin días disponibles'}`,
          );
        }
        suspensionLaboralId = creada.id;
      }
      const campos = {
        resolucion, observaciones, suspensionLaboralId,
        horasPorCompensar: resolucion === 'COMPENSADA_HORAS' ? horas : null,
        fechaLimiteCompensacion: resolucion === 'COMPENSADA_HORAS' ? finDeMes(dia) : null,
        perdonada: false, observacionCierre: null,
      };
      await prisma.asistenciaResolucion.upsert({
        where: { personalId_fecha: { personalId, fecha: dia } },
        create: { empresaId, personalId, fecha: dia, ...campos, creadoPor: usuarioId, actualizadoPor: usuarioId },
        update: { ...campos, actualizadoPor: usuarioId },
      });
    }
    return { resueltos: fechas.length };
  } catch (err) {
    manejarError(err, 'registrar la resolución de asistencia');
  }
};

/** Quita la resolución de un día (si era vacación, elimina también la vacación registrada) */
const quitar = async ({ personalId, fecha }) => {
  try {
    const dia = aFechaUtc(fecha);
    const fila = await prisma.asistenciaResolucion.findUnique({ where: { personalId_fecha: { personalId: Number(personalId), fecha: dia } } });
    if (!fila) throw new NotFoundError(`No hay una resolución registrada para el ${formatoDia(fecha)}.`);
    if (fila.suspensionLaboralId) await vacacionesService.eliminarSuspension(fila.suspensionLaboralId);
    await prisma.asistenciaResolucion.delete({ where: { id: fila.id } });
    return { quitado: true };
  } catch (err) {
    manejarError(err, 'quitar la resolución de asistencia');
  }
};

/** Compensaciones de horas con saldo pendiente por trabajador, al corte indicado (hoy por defecto) */
const compensacionesPendientes = async ({ empresaId, hasta }) => {
  try {
    if (!empresaId) throw new ValidationError('Indique la empresa.');
    const corte = hasta || new Date().toISOString().slice(0, 10);
    const filas = await calcularCompensaciones(prisma, Number(empresaId), null, corte);
    const personal = await prisma.personal.findMany({
      where: { id: { in: [...new Set(filas.map((f) => f.personalId))] } },
      select: { id: true, nombres: true, apellidos: true, numeroDocumento: true },
    });
    const info = new Map(personal.map((p) => [Number(p.id), p]));
    const porTrabajador = new Map();
    for (const f of filas) {
      const p = info.get(f.personalId);
      const fila = porTrabajador.get(f.personalId) || { personalId: f.personalId, nombre: `${p.apellidos} ${p.nombres}`.trim(), numeroDocumento: p.numeroDocumento, pendientes: 0, items: [] };
      fila.pendientes = Math.round((fila.pendientes + f.pendientes) * 100) / 100;
      fila.items.push({
        resolucionId: Number(f.resolucion.id), fecha: f.resolucion.fecha.toISOString().slice(0, 10), horas: f.horas, compensadas: f.compensadas,
        pendientes: f.pendientes, fechaLimite: f.resolucion.fechaLimiteCompensacion?.toISOString().slice(0, 10) || null,
        vencida: Boolean(f.resolucion.fechaLimiteCompensacion && f.resolucion.fechaLimiteCompensacion <= aFechaUtc(corte)), observaciones: f.resolucion.observaciones,
      });
      porTrabajador.set(f.personalId, fila);
    }
    return { corte, trabajadores: [...porTrabajador.values()].sort((a, b) => b.pendientes - a.pendientes) };
  } catch (err) {
    manejarError(err, 'consultar las compensaciones de horas');
  }
};

/**
 * Decisión de la jefa al cierre del mes sobre horas por compensar: EXTENDER (el plazo pasa al fin del mes siguiente; se arrastra hasta
 * agotarse) o PERDONAR (se dan por cumplidas; exige una observación). Nunca hay descuento.
 */
const decidirCompensacion = async ({ resolucionIds, decision, observacion }, usuarioId) => {
  try {
    const accion = String(decision || '').toUpperCase();
    if (!['EXTENDER', 'PERDONAR'].includes(accion)) throw new ValidationError('La decisión debe ser EXTENDER o PERDONAR.');
    if (!Array.isArray(resolucionIds) || resolucionIds.length === 0) throw new ValidationError('Elija las compensaciones a decidir.');
    const texto = observacion ? String(observacion).trim().toUpperCase().slice(0, 250) : null;
    if (accion === 'PERDONAR' && !texto) throw new ValidationError('Para perdonar las horas indique el motivo (por ejemplo "AUTORIZADO POR GERENCIA").');
    const filas = await prisma.asistenciaResolucion.findMany({ where: { id: { in: resolucionIds.map(Number) }, resolucion: 'COMPENSADA_HORAS' } });
    if (filas.length !== resolucionIds.length) throw new ValidationError('Alguna de las compensaciones elegidas no existe o no es de tipo compensada con horas.');
    await prisma.$transaction(async (tx) => {
      for (const f of filas) {
        const limite = f.fechaLimiteCompensacion || finDeMes(f.fecha);
        await tx.asistenciaResolucion.update({
          where: { id: f.id },
          data:
            accion === 'EXTENDER'
              ? { fechaLimiteCompensacion: new Date(Date.UTC(limite.getUTCFullYear(), limite.getUTCMonth() + 2, 0)), observacionCierre: texto, actualizadoPor: usuarioId }
              : { perdonada: true, observacionCierre: texto, actualizadoPor: usuarioId },
        });
      }
    });
    return { decididas: filas.length, decision: accion };
  } catch (err) {
    manejarError(err, 'registrar la decisión sobre las horas por compensar');
  }
};

export default { faltasPorResolver, resolver, quitar, compensacionesPendientes, decidirCompensacion };
