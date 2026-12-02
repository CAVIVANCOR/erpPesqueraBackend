/**
 * Feriados NACIONALES del Perú (día no laborable remunerado), calculados por año:
 *  - Fijos: 1 ene, 1 may, 29 jun, 28 y 29 jul, 6 ago, 30 ago, 8 oct, 1 nov, 8 y 9 dic, 25 dic.
 *  - Móviles: Jueves y Viernes Santo (dependen de la Pascua).
 * No incluye los feriados o días no laborables que el Gobierno decreta cada año (puentes, feriados regionales): si alguno aplica,
 * RRHH lo registra como suspensión con goce de remuneración a los trabajadores afectados.
 *
 * Los feriados y los domingos se pagan automáticamente en la planilla (decisión del propietario): no se descuentan como falta.
 */

const FIJOS = ['01-01', '05-01', '06-29', '07-28', '07-29', '08-06', '08-30', '10-08', '11-01', '12-08', '12-09', '12-25'];

/** Domingo de Pascua (calendario gregoriano, algoritmo de Meeus/Jones/Butcher) como fecha UTC */
const pascua = (anio) => {
  const a = anio % 19;
  const b = Math.floor(anio / 100);
  const c = anio % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31);
  const dia = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(anio, mes - 1, dia));
};

const cache = new Map();

/** Conjunto de feriados nacionales del año como textos yyyy-MM-dd */
export const feriadosDelAnio = (anio) => {
  if (cache.has(anio)) return cache.get(anio);
  const santos = [-3, -2].map((desfase) => new Date(pascua(anio).getTime() + desfase * 86400000).toISOString().slice(0, 10));
  const feriados = new Set([...FIJOS.map((f) => `${anio}-${f}`), ...santos]);
  cache.set(anio, feriados);
  return feriados;
};

/** ¿La fecha (yyyy-MM-dd) es feriado nacional? */
export const esFeriado = (diaTexto) => feriadosDelAnio(Number(diaTexto.slice(0, 4))).has(diaTexto);
