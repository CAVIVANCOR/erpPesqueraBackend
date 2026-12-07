/**
 * CONSTANTES: PRÉSTAMOS AL PERSONAL
 *
 * Los estados no se identifican por id (cambia entre bases de datos): se buscan en EstadoMultiFuncion por su descripción,
 * que crea el script de datos de este módulo. Las políticas (plazo máximo e intervalo entre préstamos) viven en ParametroLegal.
 */

export const ESTADO_PRESTAMO_PERSONAL = {
  BORRADOR: 'PRESTAMO PERSONAL: BORRADOR',
  APROBADO: 'PRESTAMO PERSONAL: APROBADO',
  DESEMBOLSADO: 'PRESTAMO PERSONAL: DESEMBOLSADO',
  CANCELADO: 'PRESTAMO PERSONAL: CANCELADO',
  ANULADO: 'PRESTAMO PERSONAL: ANULADO',
};

export const ESTADO_CUOTA_PRESTAMO_PERSONAL = {
  PENDIENTE: 'CUOTA PRESTAMO PERSONAL: PENDIENTE',
  PARCIAL: 'CUOTA PRESTAMO PERSONAL: PARCIAL',
  COBRADA: 'CUOTA PRESTAMO PERSONAL: COBRADA',
};

// Claves de ParametroLegal (valores configurables por la jefa de personal, sin tocar el código)
export const PARAMETRO_PRESTAMO_PERSONAL = {
  PLAZO_MAX_MESES: 'PRESTAMO_PERSONAL_PLAZO_MAX_MESES',
  INTERVALO_MESES: 'PRESTAMO_PERSONAL_INTERVALO_MESES',
};
export const PLAZO_MAX_MESES_DEFECTO = 4;
export const INTERVALO_MESES_DEFECTO = 6;

export const TIPO_COBRO_CUOTA_PERSONAL = {
  CRUCE_SUELDO: 'CRUCE_SUELDO',
  PAGO_BANCO: 'PAGO_BANCO',
  LIQUIDACION: 'LIQUIDACION',
};

// Cuentas del activo "Préstamos al personal" por moneda (definidas por la contadora). Se resuelven en el plan de cuentas por su código.
export const CUENTA_PRESTAMO_PERSONAL = { PEN: '141111', USD: '141112' };

// Las deudas de sueldos y salarios (411101 / 411102) son las únicas contra las que se cruza una cuota
export const PREFIJO_CUENTA_REMUNERACIONES = '4111';

// Periodicidades de pago admitidas (días): semanal, quincenal y mensual
export const PERIODICIDADES_PRESTAMO_PERSONAL = [7, 15, 30];

// Submódulo (SubmoduloSistema.nombreModeloOrigen) de los asientos de cobro sin caja (cruce contra sueldo)
export const MODELO_ORIGEN_COBRO_CUOTA_PERSONAL = 'CobroCuotaPrestamoPersonal';
