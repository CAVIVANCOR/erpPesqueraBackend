import { cargarCalendario } from '../calendarioLaboral.service.js';
import { cargarHorariosPeriodo, horarioDelDia } from '../horarioTrabajo.service.js';

/**
 * Días pagados según CALENDARIO LABORAL + HORARIO DE CADA TRABAJADOR + ASISTENCIA (reloj o días laborados manuales).
 *
 * Reglas del propietario:
 *  - Aplica a quienes tienen "Marca asistencia" activo (no a locaciones). Quien no marca se paga por días calendario menos suspensiones.
 *  - El calendario de la empresa dice cómo es cada día (laborable, sábado, domingo, feriado, no laborable pagado) y el horario del
 *    trabajador dice si ese día se le exigía asistir y cuántas horas. Si el día no es laborable para él, se paga automáticamente.
 *  - Un día laborable sin jornada completa, sin vacaciones ni licencia, debe ser RESUELTO por la jefa de personal (AsistenciaResolucion):
 *      INJUSTIFICADA             → falta, se descuenta.
 *      COMPENSADA_HORAS          → se paga completo; las horas se recuperan después (el saldo se arrastra de mes en mes hasta agotarse).
 *      COMPENSADA_VACACIONES     → se registra como vacación (suspensión) y se paga como tal.
 *      VIAJE_COMISION            → asistido: cuenta como día laborado.
 *      DESCANSO_SUSTITUTORIO     → día libre pagado que compensa un feriado trabajado (ese feriado no se paga doble).
 *    Mientras haya días sin resolver la planilla no se genera.
 *  - Los feriados solo se trabajan si el horario "labora en feriados"; trabajar un día de descanso son HORAS EXTRA.
 *  - FERIADO TRABAJADO: un feriado del calendario (no los días no laborables) trabajado por quien tiene un horario que "labora en feriados" se cuenta
 *    como feriado trabajado (día completo). El concepto de planilla que lo paga doble usa DIAS_FERIADO_TRABAJADO. Si la jefa de personal da un
 *    DESCANSO_SUSTITUTORIO en otro día del mismo periodo, ese feriado ya no se paga doble (se compensó con descanso).
 *  - JORNALEROS: se pagan por día laborado más los días de descanso (si laboraron), vacaciones y licencias con goce.
 *  - TARDANZA: según la hora de ingreso y tolerancia del horario del día; solo se muestra (no se descuenta). Solo marcas del reloj.
 *  - HORAS EXTRA: horas del reloj sobre las del horario, o todas las de un día de descanso. Hoy no se pagan (se compensan); el pago se
 *    activa con el parámetro PAGA_HORAS_EXTRAS. Solo cuentan las marcas del reloj, no las jornadas registradas a mano.
 */

const MS_DIA = 24 * 60 * 60 * 1000;
const OFFSET_PERU = '-05:00';
const DESFASE_PERU_MS = 5 * 60 * 60 * 1000;
// Las jornadas registradas a mano llevan esta observación (diasLaborados.service.js); sus horas son referenciales
const MARCA_MANUAL = 'ASISTENCIA MANUAL';
const ES_INGRESO = new Set(['INGRESO INICIAL', 'INGRESO TEMPORAL']);
const ES_SALIDA = new Set(['SALIDA TEMPORAL', 'SALIDA DEFINITIVA']);

/** Instante expresado en hora de Perú (se leen con los getters UTC) */
const aHoraPeru = (instante) => new Date(new Date(instante).getTime() - DESFASE_PERU_MS);
export const diaPeruTexto = (instante) => aHoraPeru(instante).toISOString().slice(0, 10);
export const indiceDeTexto = (texto) => Math.floor(new Date(`${texto}T00:00:00Z`).getTime() / MS_DIA);
export const textoDeIndice = (indice) => new Date(indice * MS_DIA).toISOString().slice(0, 10);
export const esJornadaManual = (observaciones) => String(observaciones || '').toUpperCase().startsWith(MARCA_MANUAL);

/**
 * Minutos de tardanza de una marca de ingreso según el horario del día: 0 si no hay hora de ingreso (horario flexible) o si llegó hasta
 * la tolerancia; pasada la tolerancia se cuentan los minutos desde la hora de ingreso. Ej. (08:30, 10 min): 08:40 → 0; 08:41 → 11.
 */
export const minutosTardanzaHorario = (entrada, horaEntrada, toleranciaMinutos) => {
  if (!horaEntrada) return 0;
  const [h, m] = horaEntrada.split(':').map(Number);
  const esperado = h * 60 + m;
  const local = aHoraPeru(entrada);
  const minutos = local.getUTCHours() * 60 + local.getUTCMinutes();
  return minutos > esperado + Number(toleranciaMinutos || 0) ? minutos - esperado : 0;
};

/** Horas trabajadas de una jornada: suma de los tramos ingreso → salida consecutivos (un ingreso sin salida no suma) */
export const horasTrabajadas = (marcas) => {
  let minutos = 0;
  for (let i = 0; i < marcas.length - 1; i++) {
    if (ES_INGRESO.has(marcas[i].movimiento) && ES_SALIDA.has(marcas[i + 1].movimiento)) {
      minutos += (new Date(marcas[i + 1].fechaHora) - new Date(marcas[i].fechaHora)) / 60000;
      i++;
    }
  }
  return Math.round((minutos / 60) * 100) / 100;
};

/**
 * Jornadas por trabajador dentro del periodo: días completos (reloj o manuales), primera marca del reloj de cada día y horas
 * trabajadas del reloj por día (las jornadas manuales no aportan horas: sus horas son referenciales).
 */
export async function cargarJornadasPorTrabajador(tx, periodo, personalIds) {
  const resultado = new Map(personalIds.map((id) => [Number(id), { completos: new Set(), entradas: new Map(), horasPorDia: new Map() }]));
  if (personalIds.length === 0) return resultado;
  const desde = new Date(periodo.fechaInicio).toISOString().slice(0, 10);
  const hasta = new Date(periodo.fechaFin).toISOString().slice(0, 10);
  const accesos = await tx.accesoInstalacion.findMany({
    where: {
      personalIngresoId: { in: personalIds.map(Number) },
      fechaHora: { gte: new Date(`${desde}T00:00:00${OFFSET_PERU}`), lt: new Date(new Date(`${hasta}T00:00:00${OFFSET_PERU}`).getTime() + MS_DIA) },
    },
    select: {
      personalIngresoId: true, fechaHora: true, accesoSellado: true, fechaHoraSalidaDefinitiva: true, observaciones: true,
      detalles: { select: { fechaHora: true, tipoMovimiento: { select: { nombre: true } } }, orderBy: { fechaHora: 'asc' } },
    },
    orderBy: { fechaHora: 'asc' },
  });
  for (const a of accesos) {
    const trabajador = resultado.get(Number(a.personalIngresoId));
    const dia = indiceDeTexto(diaPeruTexto(a.fechaHora));
    const completo = Boolean(a.accesoSellado || a.fechaHoraSalidaDefinitiva);
    if (completo) trabajador.completos.add(dia);
    if (!esJornadaManual(a.observaciones)) {
      if (!trabajador.entradas.has(dia)) trabajador.entradas.set(dia, a.fechaHora);
      if (completo) {
        const marcas = a.detalles.map((d) => ({ fechaHora: d.fechaHora, movimiento: String(d.tipoMovimiento?.nombre || '').toUpperCase() }));
        trabajador.horasPorDia.set(dia, (trabajador.horasPorDia.get(dia) || 0) + horasTrabajadas(marcas));
      }
    }
  }
  return resultado;
}

/**
 * Reúne todo lo necesario para clasificar los días de un conjunto de trabajadores: calendario laboral (falla si falta configurar un mes),
 * horarios con vigencia, resoluciones de la jefa y jornadas.
 */
export async function prepararAsistencia(tx, { empresaId, fechaInicio, fechaFin }, personalIds) {
  const desde = new Date(fechaInicio).toISOString().slice(0, 10);
  const hasta = new Date(fechaFin).toISOString().slice(0, 10);
  const calendario = await cargarCalendario(tx, empresaId, desde, hasta);
  const horarios = await cargarHorariosPeriodo(tx, personalIds, desde, hasta);
  const jornadas = await cargarJornadasPorTrabajador(tx, { fechaInicio, fechaFin }, personalIds);
  const filas = personalIds.length
    ? await tx.asistenciaResolucion.findMany({
        where: { personalId: { in: personalIds.map(Number) }, fecha: { gte: new Date(`${desde}T00:00:00Z`), lte: new Date(`${hasta}T00:00:00Z`) } },
      })
    : [];
  const resoluciones = new Map(personalIds.map((id) => [Number(id), new Map()]));
  for (const f of filas) resoluciones.get(Number(f.personalId)).set(indiceDeTexto(f.fecha.toISOString().slice(0, 10)), f);
  return { calendario, horarios, jornadas, resoluciones };
}

/**
 * Un día es laborable para el trabajador si el calendario lo permite y su horario lo exige:
 *  - LABORABLE o SABADO: laborable si el horario trabaja ese día de la semana.
 *  - FERIADO o NO_LABORABLE: solo si el horario "labora en feriados" y trabaja ese día de la semana.
 *  - DOMINGO: descanso.
 */
const esDiaLaborable = (tipoDia, horario) => {
  if (!horario || !horario.dia.laborable) return false;
  if (tipoDia === 'DOMINGO') return false;
  if (tipoDia === 'FERIADO' || tipoDia === 'NO_LABORABLE') return Boolean(horario.horario.laboraEnFeriados);
  return true;
};

/**
 * Clasifica cada día del rango del contrato de un trabajador que marca asistencia.
 *
 * @param {{inicio: number, fin: number}} rango - Días (índices) en que el contrato está vigente dentro del periodo
 * @param {Array} suspensiones - Suspensiones del trabajador en el periodo ({ fechaInicio, fechaFin })
 * @param {number} personalId
 * @param {Object} datos - Resultado de prepararAsistencia
 */
export function clasificarDiasConHorario(rango, suspensiones, personalId, datos) {
  const id = Number(personalId);
  const jornadas = datos.jornadas.get(id) || { completos: new Set(), entradas: new Map(), horasPorDia: new Map() };
  const resoluciones = datos.resoluciones.get(id) || new Map();
  const asignaciones = datos.horarios.get(id) || [];

  const suspendidos = new Set();
  for (const s of suspensiones) {
    const desde = Math.max(rango.inicio, Math.floor(new Date(s.fechaInicio).getTime() / MS_DIA));
    const hasta = Math.min(rango.fin, Math.floor(new Date(s.fechaFin).getTime() / MS_DIA));
    for (let d = desde; d <= hasta; d++) suspendidos.add(d);
  }

  const r = {
    laborados: 0, descansos: 0, faltas: 0, diasFalta: new Set(), sinResolver: [], sinHorario: [],
    feriadosTrabajados: 0, feriadosEnDescanso: 0, descansosSustitutorios: 0, comision: 0, compensadasHoras: 0, minutosTardanza: 0, diasTarde: 0, horasExtra25: 0, horasExtra35: 0, horasExtra: 0, extraPorDia: [],
  };
  for (let d = rango.inicio; d <= rango.fin; d++) {
    if (suspendidos.has(d)) continue;
    const texto = textoDeIndice(d);
    const diaSemana = new Date(d * MS_DIA).getUTCDay();
    const horario = horarioDelDia(asignaciones, texto, diaSemana);
    if (!horario) {
      r.sinHorario.push(d);
      continue;
    }
    const laborable = esDiaLaborable(datos.calendario.get(texto)?.tipoDia, horario);
    const trabajo = jornadas.completos.has(d);
    const resolucion = resoluciones.get(d);
    const horas = jornadas.horasPorDia.get(d) || 0;

    if (trabajo) {
      if (laborable) r.laborados += 1;
      else r.descansos += 1;
      // Feriado del calendario trabajado en un horario que labora en feriados: candidato al pago doble (días completos, sin importar las horas)
      if (laborable && datos.calendario.get(texto)?.tipoDia === 'FERIADO') r.feriadosTrabajados += 1;
      // Feriado del calendario trabajado en un horario que NO labora en feriados (p. ej. FLEXIBLE): no es candidato al pago doble de la
      // planilla fiscal (se trata como descanso trabajado), pero la planilla gerencial sí lo paga doble; se informa aparte para esa decisión.
      else if (!laborable && datos.calendario.get(texto)?.tipoDia === 'FERIADO') r.feriadosEnDescanso += 1;
      // Horas extra (solo reloj): las que exceden la jornada del horario o todas las de un día de descanso
      const extra = laborable ? Math.max(0, horas - Number(horario.dia.horasJornada)) : horas;
      if (extra > 0) {
        r.horasExtra += extra;
        r.horasExtra25 += Math.min(extra, 2);
        r.horasExtra35 += Math.max(0, extra - 2);
        r.extraPorDia.push({ dia: d, horas: extra });
      }
      const entrada = jornadas.entradas.get(d);
      if (entrada) {
        const minutos = minutosTardanzaHorario(entrada, horario.dia.horaEntrada, horario.dia.toleranciaMinutos);
        if (minutos > 0) {
          r.minutosTardanza += minutos;
          r.diasTarde += 1;
        }
      }
    } else if (!laborable) {
      r.descansos += 1;
    } else if (resolucion?.resolucion === 'VIAJE_COMISION') {
      r.laborados += 1;
      r.comision += 1;
    } else if (resolucion?.resolucion === 'DESCANSO_SUSTITUTORIO') {
      // Día libre dado en compensación de un feriado trabajado: se paga completo y le quita el pago doble a un feriado trabajado del periodo
      r.laborados += 1;
      r.descansosSustitutorios += 1;
    } else if (resolucion?.resolucion === 'COMPENSADA_HORAS') {
      r.laborados += 1;
      r.compensadasHoras += 1;
    } else if (resolucion?.resolucion === 'INJUSTIFICADA') {
      r.faltas += 1;
      r.diasFalta.add(d);
    } else {
      // Sin resolución (o COMPENSADA_VACACIONES sin su vacación registrada): la jefa debe resolverla antes de generar la planilla
      r.sinResolver.push(d);
    }
  }
  r.horasExtra = Math.round(r.horasExtra * 100) / 100;
  return r;
}
