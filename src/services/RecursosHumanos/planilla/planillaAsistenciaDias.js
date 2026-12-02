import { esFeriado } from '../../../utils/feriadosPeru.util.js';

/**
 * Días pagados según la asistencia (reloj o días laborados registrados a mano) y tardanzas.
 *
 * Reglas del propietario:
 *  - Aplica a los trabajadores con "Marca asistencia" activo (no a locaciones de servicio). Quien no marca se paga por días
 *    calendario menos las suspensiones registradas.
 *  - Un día laborable (lunes a sábado, no feriado) sin jornada completa, sin vacaciones ni licencia, es FALTA INJUSTIFICADA y se descuenta.
 *  - Los domingos y feriados se pagan automáticamente: nunca son falta.
 *  - JORNALEROS: se pagan por día laborado (jornada completa) más los domingos y feriados del periodo, siempre que hayan laborado
 *    al menos un día; los días de vacaciones y las licencias con goce se pagan aparte, como a todos.
 *  - TARDANZA: hora oficial de ingreso 08:30 con 10 minutos de tolerancia. Solo se MUESTRA (no se descuenta); queda el historial
 *    en las marcaciones para reportes. Solo cuentan las marcas del reloj, no las jornadas registradas a mano.
 *  - Las horas extra no se pagan.
 */

const MS_DIA = 24 * 60 * 60 * 1000;
const OFFSET_PERU = '-05:00';
const DESFASE_PERU_MS = 5 * 60 * 60 * 1000;

export const HORA_INGRESO_OFICIAL_MIN = 8 * 60 + 30; // 08:30
export const TOLERANCIA_TARDANZA_MIN = 10;
// Las jornadas registradas a mano llevan esta observación (diasLaborados.service.js); sus horas son referenciales
const MARCA_MANUAL = 'ASISTENCIA MANUAL';

/** Instante expresado en hora de Perú (se leen con los getters UTC) */
const aHoraPeru = (instante) => new Date(instante.getTime() - DESFASE_PERU_MS);
const diaPeruTexto = (instante) => aHoraPeru(instante).toISOString().slice(0, 10);
const indiceDeTexto = (texto) => Math.floor(new Date(`${texto}T00:00:00Z`).getTime() / MS_DIA);
const textoDeIndice = (indice) => new Date(indice * MS_DIA).toISOString().slice(0, 10);

/**
 * Minutos de tardanza de una marca de ingreso: 0 si llegó hasta la tolerancia (08:40); pasada la tolerancia se cuentan los minutos
 * desde la hora oficial (08:30). Ej.: 08:40 → 0; 08:41 → 11; 09:00 → 30.
 */
export const minutosTardanza = (entrada) => {
  const local = aHoraPeru(new Date(entrada));
  const minutos = local.getUTCHours() * 60 + local.getUTCMinutes();
  return minutos > HORA_INGRESO_OFICIAL_MIN + TOLERANCIA_TARDANZA_MIN ? minutos - HORA_INGRESO_OFICIAL_MIN : 0;
};

export const esJornadaManual = (observaciones) => String(observaciones || '').toUpperCase().startsWith(MARCA_MANUAL);

/**
 * Jornadas completas por trabajador dentro del periodo (índices de día) y la tardanza de cada día (primera marca del reloj).
 * @returns {Promise<Map<number, {completos: Set<number>, tardanzas: Map<number, {entrada: Date, minutos: number}>}>>}
 */
export async function cargarJornadasPorTrabajador(tx, planilla, personalIds) {
  const resultado = new Map(personalIds.map((id) => [Number(id), { completos: new Set(), tardanzas: new Map() }]));
  if (personalIds.length === 0) return resultado;
  const desde = new Date(planilla.fechaInicio).toISOString().slice(0, 10);
  const hasta = new Date(planilla.fechaFin).toISOString().slice(0, 10);
  const inicioVentana = new Date(`${desde}T00:00:00${OFFSET_PERU}`);
  const finVentana = new Date(new Date(`${hasta}T00:00:00${OFFSET_PERU}`).getTime() + MS_DIA);
  const accesos = await tx.accesoInstalacion.findMany({
    where: { personalIngresoId: { in: personalIds.map(Number) }, fechaHora: { gte: inicioVentana, lt: finVentana } },
    select: { personalIngresoId: true, fechaHora: true, accesoSellado: true, fechaHoraSalidaDefinitiva: true, observaciones: true },
    orderBy: { fechaHora: 'asc' },
  });
  for (const a of accesos) {
    const trabajador = resultado.get(Number(a.personalIngresoId));
    const dia = indiceDeTexto(diaPeruTexto(a.fechaHora));
    if (a.accesoSellado || a.fechaHoraSalidaDefinitiva) trabajador.completos.add(dia);
    if (!esJornadaManual(a.observaciones) && !trabajador.tardanzas.has(dia)) {
      trabajador.tardanzas.set(dia, { entrada: a.fechaHora, minutos: minutosTardanza(a.fechaHora) });
    }
  }
  return resultado;
}

/**
 * Clasifica cada día del rango del contrato: laborado, descanso (domingo o feriado), falta injustificada, o cubierto por una
 * suspensión (vacaciones, licencia, subsidio), que se paga o descuenta por su propio tipo.
 *
 * @param {{inicio: number, fin: number}} rango - Días (índices) en que el contrato está vigente dentro del periodo
 * @param {Array} suspensiones - Suspensiones del trabajador en el periodo ({ fechaInicio, fechaFin })
 * @param {{completos: Set<number>}} jornadas - Jornadas completas del trabajador
 */
export function clasificarDias(rango, suspensiones, jornadas) {
  const suspendidos = new Set();
  for (const s of suspensiones) {
    const desde = Math.max(rango.inicio, Math.floor(new Date(s.fechaInicio).getTime() / MS_DIA));
    const hasta = Math.min(rango.fin, Math.floor(new Date(s.fechaFin).getTime() / MS_DIA));
    for (let d = desde; d <= hasta; d++) suspendidos.add(d);
  }
  const resultado = { laborados: 0, descansos: 0, faltas: 0, diasFalta: new Set() };
  for (let d = rango.inicio; d <= rango.fin; d++) {
    if (suspendidos.has(d)) continue;
    const texto = textoDeIndice(d);
    const diaSemana = new Date(d * MS_DIA).getUTCDay(); // 0 domingo ... 6 sábado
    const laborable = diaSemana !== 0 && !esFeriado(texto);
    if (jornadas.completos.has(d)) resultado.laborados += 1;
    else if (laborable) {
      resultado.faltas += 1;
      resultado.diasFalta.add(d);
    } else resultado.descansos += 1;
  }
  return resultado;
}
