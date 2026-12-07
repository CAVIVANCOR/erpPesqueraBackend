// ════════════════════════════════════════════════════════════
// CONSTANTES: PRÉSTAMOS CON ACCIONISTAS Y TERCEROS (bidireccional, solo capital)
// ════════════════════════════════════════════════════════════

// Valores internos. En pantalla solo existen dos términos:
//   RECIBIDO = la empresa es el DEUDOR (recibe el préstamo y debe devolverlo)
//   OTORGADO = la empresa es el PRESTAMISTA (presta el dinero)
export const SENTIDO_PRESTAMO_ENTIDAD = {
  RECIBIDO: "RECIBIDO",
  OTORGADO: "OTORGADO",
};

export const PREFIJO_NUMERO_PRESTAMO_ENTIDAD = "PE";

// Submódulo (ruta) con el que se vinculan los movimientos de caja de la operación (opcional)
export const RUTA_SUBMODULO_PRESTAMO_ENTIDAD = "prestamoEntidad";

// Cuentas del plan contable por sentido, tipo de contraparte y moneda (1 = soles, 2 = dólares).
//   RECIBIDO : DESEMBOLSO = DEBE banco / HABER cuenta por pagar ; PAGO  = DEBE cuenta por pagar / HABER banco
//   OTORGADO : DESEMBOLSO = DEBE cuenta por cobrar / HABER banco ; COBRO = DEBE banco / HABER cuenta por cobrar
export const CUENTAS_PRESTAMO_ENTIDAD = {
  RECIBIDO: {
    accionista: { 1: "441111", 2: "441112" },
    tercero: { 1: "461101", 2: "461102" },
  },
  OTORGADO: {
    accionista: { 1: "142211", 2: "142212" },
    // Préstamo otorgado a un tercero: solo 169901 (soles), otras cuentas por cobrar diversas. No hay cuenta en dólares: la operación se rechaza con un aviso
    tercero: { 1: "169901" },
  },
};
