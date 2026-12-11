// Días hábiles (lunes a viernes). No considera feriados: la alerta del plazo de la detracción es una referencia
// y la contadora confirma el vencimiento exacto.
const MS_DIA = 24 * 60 * 60 * 1000;
// Las fechas se guardan como medianoche local de Perú (UTC-5): se resta ese desfase para obtener el día calendario real.
const DESFASE_PERU_MS = 5 * 60 * 60 * 1000;

const diaCalendario = (fecha) => {
  const d = new Date(new Date(fecha).getTime() - DESFASE_PERU_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};
const esHabil = (t) => {
  const dia = new Date(t).getUTCDay();
  return dia !== 0 && dia !== 6;
};

/** Suma `dias` días hábiles a la fecha y devuelve la medianoche local del día resultante. */
export const sumarDiasHabiles = (fecha, dias) => {
  let t = diaCalendario(fecha);
  let restantes = dias;
  while (restantes > 0) {
    t += MS_DIA;
    if (esHabil(t)) restantes -= 1;
  }
  return new Date(t + DESFASE_PERU_MS);
};

/** Días hábiles de `desde` a `hasta`: positivo si `hasta` es posterior, negativo si ya pasó. */
export const diasHabilesEntre = (desde, hasta) => {
  const a = diaCalendario(desde);
  const b = diaCalendario(hasta);
  const signo = b >= a ? 1 : -1;
  let t = a;
  let cuenta = 0;
  while (t !== b) {
    t += signo * MS_DIA;
    if (esHabil(t)) cuenta += signo;
  }
  return cuenta;
};
