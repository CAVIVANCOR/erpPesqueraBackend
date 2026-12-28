/**
 * Turnos adicionales del periodo por trabajador (doble turno de vigilancia), para las variables de la boleta.
 *
 * La jefa de personal los registra a mano por trabajador y día (TurnoAdicionalPersonal). La asistencia no cambia: el día sigue contando UNA vez
 * (días laborados, PLAME, vacaciones). Lo que se paga aparte es el turno extra, con dos variables que usan los conceptos de planilla:
 *   TURNOS_ADICIONALES          → turnos adicionales en días comunes (1 jornal cada uno)
 *   TURNOS_ADICIONALES_FERIADO  → turnos adicionales en feriados del calendario laboral (el concepto los paga doble)
 * Si el día es feriado lo decide el calendario laboral de la empresa, el mismo que usa la planilla para el feriado trabajado.
 */

const diaTexto = (fecha) => new Date(fecha).toISOString().slice(0, 10);

/**
 * @param {Object} tx - transacción de Prisma
 * @param {{fechaInicio: Date, fechaFin: Date}} planilla
 * @param {number[]} personalIds
 * @param {Map<string, {tipoDia: string}>} calendario - calendario laboral del periodo (clave yyyy-MM-dd)
 * @returns {Promise<Map<number, {normales: number, feriados: number}>>}
 */
export async function cargarTurnosAdicionales(tx, planilla, personalIds, calendario) {
  const resultado = new Map();
  if (!personalIds.length) return resultado;
  const filas = await tx.turnoAdicionalPersonal.findMany({
    where: {
      personalId: { in: personalIds.map(Number) },
      fecha: { gte: new Date(`${diaTexto(planilla.fechaInicio)}T00:00:00Z`), lte: new Date(`${diaTexto(planilla.fechaFin)}T00:00:00Z`) },
    },
    select: { personalId: true, fecha: true, cantidad: true },
  });
  for (const f of filas) {
    const acumulado = resultado.get(Number(f.personalId)) || { normales: 0, feriados: 0 };
    const esFeriado = calendario?.get(diaTexto(f.fecha))?.tipoDia === 'FERIADO';
    if (esFeriado) acumulado.feriados += Number(f.cantidad);
    else acumulado.normales += Number(f.cantidad);
    resultado.set(Number(f.personalId), acumulado);
  }
  return resultado;
}
