// Liquidación mensual de impuestos (IGV y Renta de tercera categoría). Ver services/Contabilidad/liquidacionImpuesto.service.js

// Cuentas contables del pasivo tributario. La liquidación NO escribe ids: busca el tipo de deuda tributaria ACTIVO cuya cuenta contable sea una de estas
// (hoy "IGV" y "PAGOS A CUENTA RENTA") y, si falta, avisa nombrando la cuenta.
export const CUENTA_DEUDA_IGV = '401111';
export const CUENTA_DEUDA_RENTA = '401711';

// Tasas de IGV que reconoce la liquidación (18 % general y 10.5 % del régimen de IGV Justo); cada documento se agrupa en la más cercana a su tasa
export const TASAS_IGV = [18, 10.5];

// Comprobantes que van a los registros de ventas y compras: factura, boleta, nota de crédito y nota de débito
export const CODIGOS_SUNAT_COMPROBANTES = ['01', '03', '07', '08'];

// Estados de una PreFactura facturada y aceptada (los mismos del Registro de Ventas)
export const ESTADOS_PREFACTURA_FACTURADA = [95, 96, 97, 98];

export const ESTADO_DEUDA_TRIBUTARIA_ANULADA = 124;

export const CONCEPTO_LIQUIDACION = {
  VENTAS_GRAVADAS: 'VENTAS_GRAVADAS',
  VENTAS_NO_GRAVADAS: 'VENTAS_NO_GRAVADAS',
  COMPRAS_GRAVADAS: 'COMPRAS_GRAVADAS',
  COMPRAS_NO_GRAVADAS: 'COMPRAS_NO_GRAVADAS',
};
