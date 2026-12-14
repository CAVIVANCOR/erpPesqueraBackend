import { CODIGOS_CUENTAS_ITF_COMISION } from "./letrasCambio.constants.js";

/**
 * Conceptos del registro especializado de Gastos Bancarios (cargos del banco que no nacen de otra operación).
 * Cada concepto va a una cuenta de gasto; el prefijo de la descripción del movimiento (ITF / COMISIÓN) sigue la
 * convención que ya usan las demás operaciones para identificar estos cargos.
 */
export const CONCEPTOS_GASTO_BANCARIO = {
  COMISION_MANTENIMIENTO: {
    etiqueta: "Comisión de mantenimiento de cuenta",
    cuenta: CODIGOS_CUENTAS_ITF_COMISION.COMISIONES_BANCARIAS,
    prefijo: "COMISIÓN",
    glosaAsiento: "POR LA COMISIÓN BANCARIA",
  },
  COMISION_RETENCION_JUDICIAL: {
    etiqueta: "Comisión por retención judicial",
    cuenta: "679404",
    prefijo: "COMISIÓN",
    glosaAsiento: "POR LA COMISIÓN BANCARIA",
  },
  COMISION_TRANSFERENCIA: {
    etiqueta: "Comisión por transferencia u operación bancaria",
    cuenta: CODIGOS_CUENTAS_ITF_COMISION.COMISIONES_BANCARIAS,
    prefijo: "COMISIÓN",
    glosaAsiento: "POR LA COMISIÓN BANCARIA",
  },
  COMISION_OTROS: {
    etiqueta: "Otras comisiones y portes",
    cuenta: CODIGOS_CUENTAS_ITF_COMISION.COMISIONES_BANCARIAS,
    prefijo: "COMISIÓN",
    glosaAsiento: "POR LA COMISIÓN BANCARIA",
  },
  // Gastos de protesto de una letra (Cámara de Comercio): se registran APARTE del interés y la mora que se pagan con la letra, y se revierten por operación
  PROTESTO_LETRA: {
    etiqueta: "Gastos de protesto de letra (Cámara de Comercio)",
    cuenta: "673111",
    prefijo: "GASTOS DE PROTESTO",
    glosaAsiento: "POR LOS GASTOS DE PROTESTO DE LETRA",
  },
  // DEVOLUCIONES DEL BANCO (abonos): son INGRESOS de caja que extornan el gasto (Debe banco / Haber la misma cuenta del cargo). Si la devolución corresponde a un
  // ejercicio ya cerrado, la línea puede llevar una cuenta alternativa (p. ej. otros ingresos) elegida por la contadora.
  DEVOLUCION_ITF: {
    etiqueta: "Devolución de ITF",
    cuenta: CODIGOS_CUENTAS_ITF_COMISION.ITF,
    prefijo: "DEVOLUCIÓN ITF",
    glosaAsiento: "POR LA DEVOLUCIÓN DEL ITF",
    esDevolucion: true,
    prefijoCargo: "ITF",
  },
  DEVOLUCION_COMISION: {
    etiqueta: "Devolución de comisión bancaria",
    cuenta: CODIGOS_CUENTAS_ITF_COMISION.COMISIONES_BANCARIAS,
    prefijo: "DEVOLUCIÓN COMISIÓN",
    glosaAsiento: "POR LA DEVOLUCIÓN DE LA COMISIÓN BANCARIA",
    esDevolucion: true,
    prefijoCargo: "COMISIÓN",
  },
  ITF: {
    etiqueta: "ITF (Impuesto a las Transacciones Financieras)",
    cuenta: CODIGOS_CUENTAS_ITF_COMISION.ITF,
    prefijo: "ITF",
    glosaAsiento: "POR EL ITF",
  },
};
