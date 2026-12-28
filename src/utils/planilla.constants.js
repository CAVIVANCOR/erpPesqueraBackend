/**
 * Constantes del módulo de Planillas (RRHH).
 */

/**
 * Estados de la planilla (EstadoMultiFuncion, tipo "RECURSOS HUMANOS").
 * Flujo: PENDIENTE (se puede regenerar) → APROBADO_JEFE_PERSONAL → APROBADO_GERENCIA.
 * Al aprobar la gerencia se crean las deudas con el personal y el asiento contable.
 */
export const ESTADO_PLANILLA = {
  PENDIENTE: 147,
  APROBADO_JEFE_PERSONAL: 148,
  APROBADO_GERENCIA: 149,
};

/**
 * Conceptos de AJUSTE DE PAGO de la boleta (manuales, montos netos): corrigen la diferencia de pocos soles entre lo que la boleta calcula y lo que
 * realmente se pagó en una planilla ya pagada. No afectan aportes (AFP/ONP, EsSalud, 5.ª) ni beneficios (CTS, gratificación, vacaciones) y no se declaran
 * en PLAME (la remuneración declarada es la calculada, no la pagada).
 *   PAGO DE MÁS  (ingreso):   se pagó más de lo calculado → Debe 659306 (gasto) / Haber la deuda del trabajador.
 *   PAGO DE MENOS (descuento): se pagó menos de lo calculado → Debe la deuda del trabajador / Haber 759902 (ingreso).
 * Las cuentas viven en ConceptoPlanillaCuenta (se configuran en Conceptos de Planilla), no en el código.
 */
export const CODIGO_AJUSTE_PAGO_DE_MAS = 'AJUSTE_PAGO_DE_MAS';
export const CODIGO_AJUSTE_PAGO_DE_MENOS = 'AJUSTE_PAGO_DE_MENOS';
// La planilla GERENCIAL solo calcula conceptos cuya condición menciona ES_GERENCIAL y la ordinaria los ignora (planillaCalculo.js), así que el ajuste de pago de la gerencial
// es otro par de conceptos, con el mismo significado: de más = ingreso, de menos = descuento.
export const CODIGO_AJUSTE_PAGO_DE_MAS_GERENCIAL = 'AJUSTE_PAGO_DE_MAS_GERENCIAL';
export const CODIGO_AJUSTE_PAGO_DE_MENOS_GERENCIAL = 'AJUSTE_PAGO_DE_MENOS_GERENCIAL';
export const CODIGOS_AJUSTE_PAGO = [
  CODIGO_AJUSTE_PAGO_DE_MAS,
  CODIGO_AJUSTE_PAGO_DE_MENOS,
  CODIGO_AJUSTE_PAGO_DE_MAS_GERENCIAL,
  CODIGO_AJUSTE_PAGO_DE_MENOS_GERENCIAL,
];
/** Códigos de los conceptos de ajuste de pago que corresponden al tipo de planilla. */
export const codigosAjustePago = (tipoPlanilla) =>
  tipoPlanilla === 'GERENCIAL'
    ? { mas: CODIGO_AJUSTE_PAGO_DE_MAS_GERENCIAL, menos: CODIGO_AJUSTE_PAGO_DE_MENOS_GERENCIAL }
    : { mas: CODIGO_AJUSTE_PAGO_DE_MAS, menos: CODIGO_AJUSTE_PAGO_DE_MENOS };
/** Tope por trabajador y planilla: el ajuste es una diferencia de pocos soles, no una forma de pagar remuneración sin planilla. */
export const MAXIMO_AJUSTE_PAGO_PLANILLA = 100;

/**
 * Cuenta de cargas imputables (Haber) del asiento de DESTINO de la planilla: traslada el gasto por naturaleza (62/63) a la cuenta del centro de costo
 * del trabajador (clase 9). Misma cuenta que el asiento de destino de compras.
 */
export const CUENTA_CARGAS_IMPUTABLES = '791101';

/** Estado PENDIENTE de las deudas con el personal (EstadoMultiFuncion, tipo "DEUDAS CON EL PERSONAL"). */
export const ESTADO_DEUDA_PERSONAL_PENDIENTE = 114;

/** Módulo RECURSOS HUMANOS (ModuloSistema): origen de las deudas creadas por la planilla. */
export const MODULO_RECURSOS_HUMANOS_ID = 17;

/** Nombre del modelo que identifica al submódulo origen de los asientos de planilla (SubmoduloSistema.nombreModeloOrigen). */
export const MODELO_ORIGEN_PLANILLA = 'Planilla';

/** Estado PENDIENTE de las deudas tributarias (EstadoMultiFuncion, tipo "DEUDAS TRIBUTARIAS"). */
export const ESTADO_DEUDA_TRIBUTARIA_PENDIENTE = 120;

/**
 * Cargos (CargosPersonal) que son siempre pescadores: patrón, motorista, panguero y tripulante.
 * Define la categoría pescador de la planilla; el Bahía y el resto de cargos son empleados u obreros (Personal.esObrero).
 */
export const CARGOS_PESCADOR_IDS = [22, 14, 27, 21];
