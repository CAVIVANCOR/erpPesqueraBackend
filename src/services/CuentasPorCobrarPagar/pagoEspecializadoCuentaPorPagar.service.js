import prisma from '../../config/prismaClient.js';
import { obtenerIdTipoPorRol, obtenerIdTipoPorRolSinValidar } from '../Tesoreria/tipoMovimientoSistema.service.js';
import { NotFoundError, DatabaseError, ValidationError } from '../../utils/errors.js';
import { resolverCuentaAnticipoProveedor } from "../../utils/cuentaAnticipoProveedor.js";
import correlativoService from '../Tesoreria/correlativoOperacionCaja.service.js';
import asientoContableService from '../Contabilidad/asientoContable.service.js';
import periodoContableService from '../Contabilidad/periodoContable.service.js';
import { TIPO_LIBRO } from '../../utils/tiposLibroContable.js';
import { ESTADO_ASIENTO_CONTABLE, ESTADO_CUENTA_POR_PAGAR } from '../../utils/estados.constants.js';
import { generarVoucherContableMovimientoCaja } from '../FlujoCaja/voucherContableMovimientoCaja.service.js';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

import { registrarRetencionPercepcionDelPago } from "./retencionPercepcionPago.helper.js";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ════════════════════════════════════════════════════════════
// HELPER: COPIAR COMPROBANTE DE ORDEN DE COMPRA A MOVIMIENTO DE CAJA
// ════════════════════════════════════════════════════════════
/**
 * Copia el PDF del comprobante de orden de compra al directorio de comprobantes de movimiento de caja
 * @param {string} urlDocumentoRef - URL del PDF de la orden de compra (ej: /uploads/pdf-system/orden-compra-comprobante-proveedor/ORDEN-COMPRA-COMPROBANTE-PROVEEDOR-2957.pdf)
 * @param {number} movimientoId - ID del movimiento de caja
 * @returns {Promise<string>} URL del comprobante copiado
 */
async function copiarComprobanteOrdenCompraAMovimiento(urlDocumentoRef, movimientoId) {
  try {
    if (!urlDocumentoRef) {
      return null;
    }

    // Construir rutas absolutas
    const archivoOrigen = path.join(__dirname, '../../..', urlDocumentoRef);
    const directorioDestino = path.join(__dirname, '../../../uploads/pdf-system/movimiento-caja-comprobante');
    const nombreArchivoDestino = `MOVIMIENTO-CAJA-COMPROBANTE-${movimientoId}.pdf`;
    const archivoDestino = path.join(directorioDestino, nombreArchivoDestino);

    // Verificar que el archivo origen existe
    try {
      await fs.access(archivoOrigen);
    } catch (error) {
      return null;
    }

    // Crear directorio destino si no existe
    await fs.mkdir(directorioDestino, { recursive: true });

    // Copiar archivo
    await fs.copyFile(archivoOrigen, archivoDestino);

    const urlDestino = `/uploads/pdf-system/movimiento-caja-comprobante/${nombreArchivoDestino}`;

    return urlDestino;
  } catch (error) {
    // No lanzar error para no interrumpir el flujo del pago
    return null;
  }
}

/**
 * ════════════════════════════════════════════════════════════
 * SERVICIO PROFESIONAL: PAGO ESPECIALIZADO CUENTA POR PAGAR
 * ════════════════════════════════════════════════════════════
 * 
 * Procesa pagos a proveedores con operación especializada:
 * - Genera correlativo único de operación
 * - Crea múltiples MovimientoCaja (Egreso, ITF, Comisión)
 * - Crea Detraccion/Retencion/Percepcion según aplique
 * - Genera vouchers PDF (consolidado + individuales)
 * - Actualiza saldos y estados
 * - Transacción atómica
 * 
 * Documentado en español.
 */

// ════════════════════════════════════════════════════════════
// CONSTANTES DE NEGOCIO - ESTADOS
// ════════════════════════════════════════════════════════════

// Estados del catalogo de CUENTAS POR PAGAR (106-111). Los ids 100-105 son del catalogo de Cuentas por Cobrar: usarlos aqui dejaba
// la CxP con un estado de otro catalogo (p. ej. "PAGADO" 102 en vez de 108) que el resto del sistema y la reversion no reconocen.
const ESTADOS_CXP = {
  PENDIENTE: ESTADO_CUENTA_POR_PAGAR.PENDIENTE,
  PAGO_PARCIAL: ESTADO_CUENTA_POR_PAGAR.PAGO_PARCIAL,
  PAGADO: ESTADO_CUENTA_POR_PAGAR.PAGADO,
  VENCIDO: ESTADO_CUENTA_POR_PAGAR.VENCIDO,
  ANULADO: ESTADO_CUENTA_POR_PAGAR.ANULADO,
  CANJEADO: ESTADO_CUENTA_POR_PAGAR.CANJEADO
};

const ESTADOS_MOVIMIENTO_CAJA = {
  PENDIENTE: 20,
  VALIDADO: 21,
  ASIENTO_GENERADO: 22
};

const ESTADOS_DETRACCION = {
  PENDIENTE: 126,
  VALIDADO: 127,
  ASIENTO_GENERADO: 128
};

const ESTADOS_RETENCION = {
  PENDIENTE: 129,
  VALIDADO: 130,
  ASIENTO_GENERADO: 131
};

const ESTADOS_PERCEPCION = {
  PENDIENTE: 132,
  VALIDADO: 133,
  ASIENTO_GENERADO: 134
};

// ════════════════════════════════════════════════════════════
// CONSTANTES DE NEGOCIO - TIPOS DE MOVIMIENTO
// ════════════════════════════════════════════════════════════

// Los tipos se identifican por su ROL (codigoSistema), nunca por su id:
//   ITF_COMISION: ITF y comisión bancaria comparten el mismo tipo.
//   SUNAT: Detracción, retención y percepción comparten el mismo tipo.
// `estricto` = true al registrar movimientos (el rol debe existir y estar activo); false al solo reconocer movimientos existentes.
const cargarTiposMovimiento = async (tx = null, estricto = false) => {
  const resolver = estricto ? obtenerIdTipoPorRol : obtenerIdTipoPorRolSinValidar;
  const itf = await resolver('ITF_COMISION', tx);
  const sunat = await resolver('SUNAT', tx);
  return {
    ITF: itf,
    COMISION_BANCARIA: itf,
    DETRACCION_EGRESO: sunat,
    DETRACCION_SALIDA: sunat
  };
};

// ════════════════════════════════════════════════════════════
// CONSTANTES DE NEGOCIO - TIPOS DE DOCUMENTO
// ════════════════════════════════════════════════════════════

const TIPOS_DOCUMENTO = {
  DETRACCION: 26,
  RETENCION: 27,
  PERCEPCION: 28
};


// ════════════════════════════════════════════════════════════
// CONSTANTES DE NEGOCIO - SUBMÓDULOS
// ════════════════════════════════════════════════════════════

const SUBMODULOS = {
  PAGOS_CXP: 117,           // Pagos de Cuentas por Pagar
  MOVIMIENTOS_CAJA: 135     // Tesorería Pendientes
};

// ════════════════════════════════════════════════════════════
// CONSTANTES CONTABLES - CÓDIGOS DE CUENTAS
// ════════════════════════════════════════════════════════════

const CODIGOS_CUENTAS_CONTABLES = {
  FACTURAS_POR_PAGAR_SOLES: '421201',      // ✅ FACTURAS EMITIDAS POR PAGAR M.N. TERCEROS
  FACTURAS_POR_PAGAR_DOLARES: '421202',    // ✅ FACTURAS EMITIDAS POR PAGAR M.E. TERCEROS
  BN_DETRACCION: '107111',                 // ✅ CUENTA DETRACCION DL 940 (Banco de la Nación)
  HONORARIOS_POR_PAGAR_SOLES: '424101',    // ✅ HONORARIOS POR PAGAR MN
  HONORARIOS_POR_PAGAR_DOLARES: '424102',  // ✅ HONORARIOS POR PAGAR ME
  GASTOS_SUMINISTROS: '656101',            // ✅ SUMINISTROS (cuenta por defecto para gastos sin factura)
  ITF: '641201',                           // ✅ ITF
  COMISIONES_BANCARIAS: '679401'           // ✅ COMISIONES BANCARIAS
};

// ════════════════════════════════════════════════════════════
// FUNCIONES DE VALIDACIÓN
// ════════════════════════════════════════════════════════════

/**
 * Validar datos completos para procesamiento de pago especializado
 * @param {Object} data - Datos del pago
 * @param {Object} tx - Transacción de Prisma (opcional, usa prisma si no se proporciona)
 */
async function validarDatosPagoEspecializado(data, tx = null) {
  const db = tx || prisma;
  // ========================================
  // VALIDAR CAMPOS OBLIGATORIOS
  // ========================================
  const camposRequeridos = [
    'cuentaPorPagarId',
    'empresaId',
    'fechaPago',
    'montoPagado',
    'monedaPagoId',
    'tipoCambio',
    'montoAplicadoDeuda',
    'monedaDeudaId',
    'medioPagoId',
    'tipoMovimientoEgresoId',
    'usuarioId'  // ⭐ NUEVO
  ];

  const camposFaltantes = camposRequeridos.filter(campo => !data[campo]);

  if (camposFaltantes.length > 0) {
    throw new ValidationError(
      `Faltan campos obligatorios: ${camposFaltantes.join(', ')}`
    );
  }

  // ========================================
  // VALIDAR MONTOS
  // ========================================
  if (Number(data.montoPagado) <= 0) {
    throw new ValidationError('El monto pagado debe ser mayor a cero.');
  }
  if (Number(data.tipoCambio) <= 0) {
    throw new ValidationError('El tipo de cambio debe ser mayor a cero.');
  }
  if (Number(data.montoAplicadoDeuda) <= 0) {
    throw new ValidationError('El monto aplicado a la deuda debe ser mayor a cero.');
  }
  // Validar ITF y comisión no negativos
  if (data.montoITF && Number(data.montoITF) < 0) {
    throw new ValidationError('El ITF no puede ser negativo.');
  }
  if (data.montoComision && Number(data.montoComision) < 0) {
    throw new ValidationError('La comisión no puede ser negativa.');
  }

  // ========================================
  // VALIDAR CUENTA POR COBRAR
  // ========================================
  const cuentaPorPagar = await db.cuentaPorPagar.findUnique({
    where: { id: Number(data.cuentaPorPagarId) },
    include: {
      proveedor: {
        include: {
          tipoDocumento: true  // ⭐ Para glosa
        }
      },
      empresa: true,
      moneda: true,
      estado: true,
      ordenCompra: {
        include: {
          tipoDocumento: true
        }
      }
    }
  });

  if (!cuentaPorPagar) {
    throw new NotFoundError('Cuenta por cobrar no encontrada.');
  }

  // Validar que no esté anulada o canjeada
  if (cuentaPorPagar.estadoId === ESTADOS_CXP.ANULADO) {
    throw new ValidationError('No se puede pagar una cuenta por cobrar anulada.');
  }

  if (cuentaPorPagar.estadoId === ESTADOS_CXP.CANJEADO) {
    throw new ValidationError('No se puede pagar una cuenta por cobrar canjeada.');
  }

  // Validar que no esté completamente pagada
  if (Number(cuentaPorPagar.saldoPendiente) <= 0) {
    throw new ValidationError('La cuenta por cobrar ya está completamente pagada.');
  }

  // Advertencia de sobrepago (no bloquea la operación)
  if (Number(data.montoAplicadoDeuda) > Number(cuentaPorPagar.saldoPendiente)) {
    console.warn(
      `⚠️ SOBREPAGO DETECTADO: Monto aplicado (${data.montoAplicadoDeuda}) > Saldo pendiente (${cuentaPorPagar.saldoPendiente})`
    );
    // No lanzar error, permitir sobrepagos
  }

  // ========================================
  // LA PARTE DE LA DETRACCIÓN NO SE PAGA COMO PAGO NORMAL
  // ========================================
  // Si la compra tiene una detracción pendiente, esa parte del saldo se cancela depositándola en la cuenta de detracciones (con su
  // constancia), no pagándola al proveedor. Un pago normal que consume esa parte deja la detracción como pendiente para siempre,
  // la compra queda fuera del Registro de Compras y el IGV por acreditar (167301) nunca se reclasifica a crédito fiscal.
  // Los pagos que traen los datos de la detracción (aplicaDetraccion, esAutodetraccion o montoDetraccionIngresado) sí la cancelan.
  if (cuentaPorPagar.ordenCompraId && !data.aplicaDetraccion && !data.esAutodetraccion && !(Number(data.montoDetraccionIngresado) > 0)) {
    const detraccionPendiente = await db.detraccion.findUnique({ where: { ordenCompraId: cuentaPorPagar.ordenCompraId } });
    if (detraccionPendiente && Number(detraccionPendiente.saldoPendiente) > 0) {
      const detraccionEnMonedaDeuda =
        cuentaPorPagar.moneda?.codigoSunat === 'PEN'
          ? Number(detraccionPendiente.saldoPendiente)
          : Number(detraccionPendiente.saldoPendiente) / Number(data.tipoCambio);
      const maximoPagoNormal = Math.max(0, Number(cuentaPorPagar.saldoPendiente) - detraccionEnMonedaDeuda);
      if (Number(data.montoAplicadoDeuda) > maximoPagoNormal + 0.05) {
        const simbolo = cuentaPorPagar.moneda?.simbolo || '';
        const numeroDoc = cuentaPorPagar.ordenCompra?.numeroDocumentoFinal || cuentaPorPagar.ordenCompra?.numeroDocumento || `#${cuentaPorPagar.id}`;
        throw new ValidationError(
          `${numeroDoc} tiene una detracción pendiente de S/ ${Number(detraccionPendiente.saldoPendiente).toFixed(2)}. Esa parte no se paga como pago normal: ` +
            `pague la detracción con la opción de detracción (depósito en la cuenta de detracciones, con su constancia). ` +
            `El pago normal puede ser de ${simbolo} ${maximoPagoNormal.toFixed(2)} como máximo.`,
        );
      }
    }
  }

  // ========================================
  // LA CUENTA ES OBLIGATORIA
  // ========================================
  // Todo movimiento de caja debe pertenecer a una cuenta corriente o caja: de ella salen el saldo corrido, el asiento contable y el
  // reporte de Movimiento de Fondos. Un pago sin cuenta quedaba sin saldo ni asiento (ni siquiera el efectivo: la caja también es una
  // cuenta). El pago de solo la detracción tiene su propio flujo y no pasa por esta validación.
  if (!data.cuentaBancariaId) {
    throw new ValidationError(
      'Debe seleccionar la cuenta corriente o caja de donde sale el pago. Un pago sin cuenta no afecta ningún saldo ni genera asiento contable.'
    );
  }

  // ========================================
  // VALIDAR CUENTA CORRIENTE
  // ========================================
  if (data.cuentaBancariaId) {
    const cuentaCorriente = await db.cuentaCorriente.findUnique({
      where: { id: Number(data.cuentaBancariaId) },
      include: {
        banco: true,
        moneda: true
      }
    });

    if (!cuentaCorriente) {
      throw new NotFoundError('Cuenta corriente no encontrada.');
    }

    // Validar que la cuenta pertenezca a la misma empresa
    if (Number(cuentaCorriente.empresaId) !== Number(data.empresaId)) {
      throw new ValidationError('La cuenta corriente no pertenece a la empresa.');
    }
  }

  // ========================================
  // VALIDAR DETRACCIÓN
  // ========================================
  if (data.aplicaDetraccion) {
    if (!data.detraccion) {
      throw new ValidationError('Debe proporcionar los datos de la detracción.');
    }

    const det = data.detraccion;

    if (!det.numeroConstancia) {
      throw new ValidationError('Debe ingresar el número de constancia de detracción.');
    }

    if (!det.fechaDeposito) {
      throw new ValidationError('Debe ingresar la fecha de depósito de la detracción.');
    }

    if (!det.tasaDetraccion || Number(det.tasaDetraccion) <= 0) {
      throw new ValidationError('La tasa de detracción debe ser mayor a cero.');
    }

    if (!det.importeDetraido || Number(det.importeDetraido) <= 0) {
      throw new ValidationError('El importe detraído debe ser mayor a cero.');
    }

    if (!det.importeTotal || Number(det.importeTotal) <= 0) {
      throw new ValidationError('El importe total de la detracción debe ser mayor a cero.');
    }

    // Validar que el importe detraído no exceda el importe total
    if (Number(det.importeDetraido) > Number(det.importeTotal)) {
      throw new ValidationError('El importe detraído no puede ser mayor al importe total.');
    }
  }

  // ========================================
  // VALIDAR RETENCIÓN
  // ========================================
  if (data.aplicaRetencion) {
    if (!data.retencion) {
      throw new ValidationError('Debe proporcionar los datos de la retención.');
    }

    const ret = data.retencion;

    if (!ret.numeroDocumento) {
      throw new ValidationError('Debe ingresar el número de comprobante de retención.');
    }

    if (!ret.fechaEmision) {
      throw new ValidationError('Debe ingresar la fecha de emisión de la retención.');
    }

    if (!ret.tasaRetencion || Number(ret.tasaRetencion) <= 0) {
      throw new ValidationError('La tasa de retención debe ser mayor a cero.');
    }

    if (!ret.importeRetenido || Number(ret.importeRetenido) <= 0) {
      throw new ValidationError('El importe retenido debe ser mayor a cero.');
    }

    if (!ret.importeTotal || Number(ret.importeTotal) <= 0) {
      throw new ValidationError('El importe total de la retención debe ser mayor a cero.');
    }
  }

  // ========================================
  // VALIDAR PERCEPCIÓN
  // ========================================
  if (data.aplicaPercepcion) {
    if (!data.percepcion) {
      throw new ValidationError('Debe proporcionar los datos de la percepción.');
    }

    const per = data.percepcion;

    if (!per.numeroDocumento) {
      throw new ValidationError('Debe ingresar el número de comprobante de percepción.');
    }

    if (!per.fechaEmision) {
      throw new ValidationError('Debe ingresar la fecha de emisión de la percepción.');
    }

    if (!per.tasaPercepcion || Number(per.tasaPercepcion) <= 0) {
      throw new ValidationError('La tasa de percepción debe ser mayor a cero.');
    }

    if (!per.importePercibido || Number(per.importePercibido) <= 0) {
      throw new ValidationError('El importe percibido debe ser mayor a cero.');
    }

    if (!per.importeTotal || Number(per.importeTotal) <= 0) {
      throw new ValidationError('El importe total de la percepción debe ser mayor a cero.');
    }
  }

  return cuentaPorPagar;
}

/**
 * Generar glosa completa para movimientos y asientos de CxP
 */
function generarGlosaPagoCxP(cuentaPorPagar, data, monedaPago) {
  const formatearFecha = (fecha) => {
    const f = new Date(fecha);
    const dia = String(f.getDate()).padStart(2, '0');
    const mes = String(f.getMonth() + 1).padStart(2, '0');
    const anio = f.getFullYear();
    return `${dia}/${mes}/${anio}`;
  };

  const formatearMonto = (monto) => {
    return Number(monto).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };

  const formatearTipoCambio = (tc) => {
    return Number(tc).toFixed(4);
  };

  const numeroPreFactura = cuentaPorPagar.numeroPreFactura || '';
  const fechaEmision = formatearFecha(cuentaPorPagar.fechaEmision);
  const tipoDoc = cuentaPorPagar.proveedor?.tipoDocumento?.codigo || '';
  const numDoc = cuentaPorPagar.proveedor?.numeroDocumento || '';
  const razonSocial = cuentaPorPagar.proveedor?.razonSocial || '';
  const simboloMoneda = monedaPago.simbolo || '';
  
  // Monto a mostrar en glosa: solo el monto neto pagado (no incluye detracción)
  const montoPagado = formatearMonto(data.montoPagado);
  
  const fechaPago = formatearFecha(data.fechaPago);
  const tipoCambio = formatearTipoCambio(data.tipoCambio);

  return `Pago CxP de Dcmto: ${numeroPreFactura} ${fechaEmision} Proveedor: ${tipoDoc} ${numDoc} ${razonSocial} Monto Neto: ${simboloMoneda} ${montoPagado} ${fechaPago} T/C: ${tipoCambio}`;
}

// ════════════════════════════════════════════════════════════
// GENERACIÓN DE GLOSAS PROFESIONALES PARA ASIENTOS CONTABLES
// ════════════════════════════════════════════════════════════

/**
 * Genera glosa profesional para asientos contables siguiendo el estándar:
 * Línea 1: TIPO - PAGO CXP - FAC E001-2258 del 01/09/2026
 * Línea 2: Proveedor: RUC 20517650871 - EXACTA OPERADOR LOGISTICO S.A.C.
 * Línea 3: Pago: 17/09/2026 | S/ 3,894.00 | T/C: 3.3610 | BCP 310-9846998-0-36 | Op: 001234567
 * Línea 4: Detalle: (1) PRODUCTO 10.00 TN x S/ 350.00 = S/ 3,500.00; (2) SERVICIO...
 * 
 * @param {Object} params - Parámetros para generar la glosa
 * @param {string} params.tipoOperacion - Tipo: 'PAGO CXP', 'AUTODETRACCIÓN', 'ITF', 'COMISIÓN BANCARIA', 'DETRACCIÓN CLIENTE'
 * @param {Object} params.cuentaPorPagar - Cuenta por pagar con relaciones (proveedor, ordenCompra)
 * @param {Object} params.movimiento - Movimiento de caja con relaciones (cuentaCorriente, moneda)
 * @param {string} params.fechaPago - Fecha del pago (formato Date o string)
 * @param {number} params.tipoCambio - Tipo de cambio
 * @param {Array} params.detallesOrdenCompra - Array de detalles de la orden de compra (opcional)
 * @param {string} params.detalleConcepto - Descripción del concepto (para ITF/Comisión)
 * @returns {string} Glosa formateada profesionalmente
 */
function generarGlosaAsientoContable({
  tipoOperacion,
  cuentaPorPagar,
  movimiento,
  fechaPago,
  tipoCambio,
  detallesOrdenCompra = [],
  detalleConcepto = null
}) {
  
  // ========================================
  // HELPERS DE FORMATO
  // ========================================
  
  const formatearFecha = (fecha) => {
    if (!fecha) return '';
    const d = new Date(fecha);
    const dia = String(d.getDate()).padStart(2, '0');
    const mes = String(d.getMonth() + 1).padStart(2, '0');
    const anio = d.getFullYear();
    return `${dia}/${mes}/${anio}`;
  };

  const formatearMonto = (monto) => {
    return Number(monto).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };

  const formatearTipoCambio = (tc) => {
    return Number(tc).toFixed(4);
  };

  const abreviarRazonSocial = (razonSocial) => {
    if (!razonSocial) return '';
    return razonSocial
      .replace(/SOCIEDAD ANONIMA CERRADA/gi, 'S.A.C.')
      .replace(/SOCIEDAD ANONIMA/gi, 'S.A.')
      .replace(/EMPRESA INDIVIDUAL DE RESPONSABILIDAD LIMITADA/gi, 'E.I.R.L.')
      .replace(/SOCIEDAD COMERCIAL DE RESPONSABILIDAD LIMITADA/gi, 'S.R.L.')
      .trim();
  };

  // ========================================
  // LÍNEA 1: ENCABEZADO
  // ========================================
  
  const numeroDocumento = cuentaPorPagar.ordenCompra?.numeroDocumento || 
                          cuentaPorPagar.numeroDocumento || 
                          'S/N';
  const fechaEmisionDoc = formatearFecha(cuentaPorPagar.ordenCompra?.fechaEmision || 
                                         cuentaPorPagar.fechaEmision);
  
  const linea1 = `${tipoOperacion} - PAGO CXP - FAC ${numeroDocumento} del ${fechaEmisionDoc}`;

  // ========================================
  // LÍNEA 2: CLIENTE
  // ========================================
  
  const tipoDocProveedor = cuentaPorPagar.proveedor?.tipoDocumento?.codigo || 'RUC';
  const numDocProveedor = cuentaPorPagar.proveedor?.numeroDocumento || '';
  const razonSocialCompleta = cuentaPorPagar.proveedor?.razonSocial || '';
  const razonSocialAbreviada = abreviarRazonSocial(razonSocialCompleta);
  
  const linea2 = `Proveedor: ${tipoDocProveedor} ${numDocProveedor} - ${razonSocialAbreviada}`;

  // ========================================
  // LÍNEA 3: DATOS FINANCIEROS Y BANCARIOS
  // ========================================
  
  const fechaPagoFormateada = formatearFecha(fechaPago);
  const simboloMoneda = movimiento.moneda?.simbolo || 'S/';
  const montoFormateado = formatearMonto(movimiento.monto);
  const tcFormateado = formatearTipoCambio(tipoCambio);
  
  // Datos bancarios del movimiento
  let infoBancaria = '';
  
  // Para movimientos con cuenta destino (egresos)
  if (movimiento.cuentaCorrienteDestino) {
    const banco = movimiento.cuentaCorrienteDestino.banco?.nombre || 'BANCO';
    const numeroCuenta = movimiento.cuentaCorrienteDestino.numeroCuenta || '';
    infoBancaria = `${banco} ${numeroCuenta}`;
  }
  // Para movimientos con cuenta origen (egresos como autodetracción)
  else if (movimiento.cuentaCorrienteOrigen) {
    const banco = movimiento.cuentaCorrienteOrigen.banco?.nombre || 'BANCO';
    const numeroCuenta = movimiento.cuentaCorrienteOrigen.numeroCuenta || '';
    infoBancaria = `${banco} ${numeroCuenta}`;
  }
  
  const numeroOperacion = movimiento.numeroOperacion || 'S/N';
  
  const linea3 = `Pago: ${fechaPagoFormateada} | ${simboloMoneda} ${montoFormateado} | T/C: ${tcFormateado} | ${infoBancaria} | Op: ${numeroOperacion}`;

  // ========================================
  // LÍNEA 4: DETALLE
  // ========================================
  
  let linea4 = '';
  
  if (detalleConcepto) {
    // Para ITF, Comisión, etc. - usar descripción del concepto
    linea4 = `Detalle: ${detalleConcepto}`;
  } else if (detallesOrdenCompra && detallesOrdenCompra.length > 0) {
    // Para pagos normales - mostrar productos/servicios
    const itemsDetalle = detallesOrdenCompra.map((detalle, index) => {
      const numero = index + 1;
      const descripcion = detalle.descripcion || detalle.producto?.descripcionArmada || 'PRODUCTO/SERVICIO';
      const cantidad = formatearMonto(detalle.cantidad || 0);
      const unidad = detalle.unidadMedida?.simbolo || detalle.producto?.unidadMedida?.simbolo || '';
      const precioUnitario = formatearMonto(detalle.precioUnitario || 0);
      const subtotal = formatearMonto(detalle.subtotal || (detalle.cantidad * detalle.precioUnitario) || 0);
      
      return `(${numero}) ${descripcion} ${cantidad} ${unidad} x ${simboloMoneda} ${precioUnitario} = ${simboloMoneda} ${subtotal}`.trim();
    });
    
    linea4 = `Detalle: ${itemsDetalle.join('; ')}`;
  } else {
    // Sin detalle disponible
    linea4 = `Detalle: Pago de factura ${numeroDocumento}`;
  }

  // ========================================
  // GLOSA COMPLETA
  // ========================================
  
  return `${linea1}\n${linea2}\n${linea3}\n${linea4}`;
}


// ════════════════════════════════════════════════════════════
// GENERACIÓN DE ASIENTOS CONTABLES PARA MOVIMIENTOS DE CAJA
// ════════════════════════════════════════════════════════════

/**
 * Función helper privada: Genera un asiento contable para UN movimiento de caja específico
 * 
 * ⚠️ FUNCIÓN CRÍTICA: Esta es la ÚNICA VERDAD para generar asientos de MovimientoCaja (CxP)
 * 
 * @param {Object} params - Parámetros necesarios
 * @param {Object} params.movimiento - MovimientoCaja básico (solo id y monto)
 * @param {Object} params.pagoCuentaPorPagar - Pago relacionado
 * @param {Object} params.cuentaCxPSoles - Cuenta contable CxP Soles (421201)
 * @param {Object} params.cuentaCxPDolares - Cuenta contable CxP Dólares (421202)
 * @param {Object} params.cuentaBNDetraccion - Cuenta contable BN Detracción (104201)
 * @param {Object} params.submodulo - Submódulo del sistema
 * @param {Object} params.estadoPendiente - Estado pendiente
 * @param {Object} params.periodoContable - Período contable
 * @param {Number} params.empresaId - ID de la empresa
 * @param {Number} params.creadoPor - ID del usuario
 * @param {Array} params.detallesOrdenCompra - Detalles de la orden de compra para glosa
 * @param {Object} params.tx - Transacción Prisma
 * @returns {Promise<Object|null>} - Asiento creado o null si se omite
 */
async function generarAsientoParaMovimiento({
  movimiento,
  pagoCuentaPorPagar,
  cuentaCxPSoles,
  cuentaCxPDolares,
  cuentaBNDetraccion,
  submodulo,
  estadoPendiente,
  periodoContable,
  empresaId,
  creadoPor,
  detallesOrdenCompra,
  tx
}) {
  const TIPOS_MOVIMIENTO = await cargarTiposMovimiento(tx);

  
  // Validación inicial
  if (!movimiento || Number(movimiento.monto) <= 0) {
    return null;
  }

  // ========================================
  // 1. CARGAR MOVIMIENTO CON RELACIONES
  // ========================================
  
  const movimientoCompleto = await tx.movimientoCaja.findUnique({
    where: { id: movimiento.id },
    include: {
      cuentaCorrienteOrigen: {
        include: { 
          cuentaContable: true,
          banco: true
        }
      },
      cuentaCorrienteDestino: {
        include: { 
          cuentaContable: true,
          banco: true
        }
      },
      moneda: true,
      tipoMovimiento: true,
      cuentaPorPagar: {
        include: {
          proveedor: {
            include: {
              tipoDocumento: true
            }
          },
          moneda: true,
          ordenCompra: {
            include: {
              tipoDocumento: true
            }
          }
        }
      }
    }
  });

  if (!movimientoCompleto) {
    console.error(`❌ ERROR: Movimiento no encontrado en BD\n`);
    return null;
  }


  // ========================================
  // 2. EXTRAER DATOS DEL DOCUMENTO ORIGEN
  // ========================================
  
  const cuentaPorPagar = movimientoCompleto.cuentaPorPagar;
  const ordenCompra = cuentaPorPagar?.ordenCompra;
  const proveedorId = cuentaPorPagar?.proveedorId || movimientoCompleto.entidadComercialId;
  const tipoDocumentoOrigenId = ordenCompra?.tipoDocumentoId || null;
  const numeroDocumentoOrigen = ordenCompra?.numeroDocumento || null;
  const fechaDocumentoOrigen = ordenCompra?.fechaEmision || null;
  const fechaVenceDocumentoOrigen = ordenCompra?.fechaVencimiento || null;
  
  const esGerencial = cuentaPorPagar?.esGerencial || false;
  const tipoLibro = esGerencial ? "GERENCIAL" : "FISCAL";

  // ========================================
  // 3. DETERMINAR TIPO DE ASIENTO
  // ========================================
  
  const esEgreso = movimientoCompleto.cuentaCorrienteDestinoId && !movimientoCompleto.cuentaCorrienteOrigenId;
  const esDetraccion = Number(movimientoCompleto.tipoMovimientoId) === TIPOS_MOVIMIENTO.DETRACCION_EGRESO;
  
  // ✅ PROFESIONAL: Diferenciar ITF y Comisión por descripción (mismo tipoMovimientoId: 163)
  // Autodetracción Egreso ahora usa tipo 165 (SUNAT) igual que Autodetracción Egreso
  const tipoMovimientoEsITFoComision = Number(movimientoCompleto.tipoMovimientoId) === TIPOS_MOVIMIENTO.ITF;
  const descripcionUpper = movimientoCompleto.descripcion ? movimientoCompleto.descripcion.toUpperCase() : '';
  const esITF = tipoMovimientoEsITFoComision && descripcionUpper.startsWith('ITF');
  const esComision = tipoMovimientoEsITFoComision && 
                     (descripcionUpper.startsWith('COMISION') || descripcionUpper.startsWith('COMISIÓN'));
  const esAutodetraccionEgreso = Number(movimientoCompleto.tipoMovimientoId) === TIPOS_MOVIMIENTO.DETRACCION_SALIDA && 
                                  descripcionUpper.startsWith('AUTODETRACCIÓN EGRESO');
  
  // ✅ NUEVO: Detectar HONORARIOS por tipoDocumentoFinalId = 3 (Recibo por Honorarios)
  const tipoDocumentoFinalId = ordenCompra?.tipoDocumentoFinalId || null;
  const esHonorarios = tipoDocumentoFinalId ? Number(tipoDocumentoFinalId) === 3 : false; // ID 3 = RECIBO POR HONORARIOS
  
  // ✅ NUEVO: Detectar GASTOS SIN FACTURA por CuentaPorPagar.esGerencial = true (Compra Negra/Gerencial/No SUNAT)
  const esGerencialCxP = Boolean(cuentaPorPagar?.esGerencial);
  const esGastoSinFactura = esGerencialCxP && esEgreso && !esDetraccion && !esHonorarios;

  // ANTICIPO entregado al proveedor: no tuvo asiento de provisión; el pago registra DEBE 422101 (cuenta de anticipos del
  // producto) / HABER caja o banco por el TOTAL pagado (incluye IGV: se reclasifica al aplicar el anticipo en la factura final)
  const esAnticipoProveedor = Boolean(ordenCompra?.esAnticipo) && esEgreso && !esDetraccion && !esHonorarios;
  
  const tipoAsiento = esAnticipoProveedor ? 'ANTICIPO A PROVEEDOR' :
                      esHonorarios ? 'HONORARIOS' :
                      esGastoSinFactura ? 'GASTO SIN FACTURA' :
                      esDetraccion ? 'DETRACCIÓN' :
                      esAutodetraccionEgreso ? 'AUTODETRACCIÓN EGRESO' :
                      esITF ? 'ITF' :
                      esComision ? 'COMISIÓN' :
                      esEgreso ? 'PAGO FACTURA' : 'OTRO';
  

  // ========================================
  // 4. DETERMINAR CUENTAS CONTABLES
  // ========================================
  
  
  let cuentaDebe, cuentaHaber;
  let cuentasDebeMultiples = null; // Para gastos sin factura (múltiples líneas DEBE)

  // ✅ CRÍTICO: Evaluar casos ESPECÍFICOS primero, luego el genérico
  if (esHonorarios && esEgreso) {
    if (!movimientoCompleto.cuentaCorrienteDestino?.cuentaContable) {
      console.error(`❌ ERROR: Cuenta destino sin cuenta contable\n`);
      return null;
    }
    
    const monedaFactura = movimientoCompleto.cuentaPorPagar?.monedaId || movimientoCompleto.monedaId;
    const codigoCuentaHonorarios = Number(monedaFactura) === 1 
      ? CODIGOS_CUENTAS_CONTABLES.HONORARIOS_POR_PAGAR_SOLES 
      : CODIGOS_CUENTAS_CONTABLES.HONORARIOS_POR_PAGAR_DOLARES;
    
    const cuentaHonorarios = await tx.planCuentasContable.findFirst({
      where: { codigoCuenta: codigoCuentaHonorarios }
    });
    
    if (!cuentaHonorarios) {
      console.error(`❌ ERROR: Cuenta ${codigoCuentaHonorarios} no encontrada\n`);
      return null;
    }
    
    cuentaDebe = cuentaHonorarios.id;
    cuentaHaber = movimientoCompleto.cuentaCorrienteDestino.cuentaContable.id;

  } else if (esAnticipoProveedor) {
    if (!movimientoCompleto.cuentaCorrienteDestino?.cuentaContable) {
      return null;
    }
    cuentaHaber = movimientoCompleto.cuentaCorrienteDestino.cuentaContable.id;

    // Cuenta de anticipos: la del producto de la línea del anticipo (422101 / 422102); si no la tuviera, 422101 en soles o 422102 en dólares
    const lineaAnticipo = await tx.detalleOrdenCompra.findFirst({
      where: { ordenCompraId: ordenCompra.id },
      include: { producto: true },
      orderBy: { id: 'asc' },
    });
    // Solo se respeta la cuenta del producto si es del grupo 422; si no (p. ej. una cuenta de gasto) se usa 422101 / 422102
    const cuentaAnticipoId = await resolverCuentaAnticipoProveedor(
      tx,
      lineaAnticipo?.producto,
      Number(cuentaPorPagar?.monedaId || movimientoCompleto.monedaId) === 1
    );
    // Una sola línea al DEBE por el total pagado (la lógica de conversión por moneda es la de los gastos sin factura)
    cuentasDebeMultiples = [{ cuentaId: cuentaAnticipoId, monto: Number(movimientoCompleto.monto), origen: 'Anticipo' }];

  } else if (esGastoSinFactura && esEgreso) {
    // ═══════════════════════════════════════════════════════════
    // GASTOS SIN FACTURA: Compra Negra/Gerencial
    // Asiento con MÚLTIPLES DEBE (uno por cada cuenta diferente)
    // ═══════════════════════════════════════════════════════════
    
    if (!movimientoCompleto.cuentaCorrienteDestino?.cuentaContable) {

      return null;
    }
    
    // ✅ HABER: Banco destino (una sola línea)
    cuentaHaber = movimientoCompleto.cuentaCorrienteDestino.cuentaContable.id;
    
    // ✅ DEBE: Múltiples cuentas de gasto (agrupar por cuenta)
    if (!ordenCompra?.id) {

      return null;
    }
    
    // Cargar TODOS los detalles de la orden de compra
    const detalles = await tx.detalleOrdenCompra.findMany({
      where: { ordenCompraId: ordenCompra.id },
      include: {
        producto: true
      },
      orderBy: { id: 'asc' }
    });
    
    if (!detalles || detalles.length === 0) {

      return null;
    }
    
    
    // Agrupar por cuenta contable y sumar montos
    const cuentasAgrupadas = new Map();
    
    for (const detalle of detalles) {
      let cuentaId = null;
      let origen = '';
      
      // Prioridad 1: DetalleOrdenCompra.cuentaContableId
      if (detalle.cuentaContableId) {
        cuentaId = detalle.cuentaContableId;
        origen = 'DetalleOC';
      }
      // Prioridad 2: Producto.cuentaComprasId
      else if (detalle.producto?.cuentaComprasId) {
        cuentaId = detalle.producto.cuentaComprasId;
        origen = 'Producto.cuentaComprasId';
      }
      // Prioridad 3: Cuenta por defecto (656101)
      else {
        const cuentaDefecto = await tx.planCuentasContable.findFirst({
          where: { codigoCuenta: CODIGOS_CUENTAS_CONTABLES.GASTOS_SUMINISTROS }
        });
        if (cuentaDefecto) {
          cuentaId = cuentaDefecto.id;
          origen = 'Defecto (656101)';
        }
      }
      
      if (cuentaId) {
        const monto = Number(detalle.subtotal || 0);
        const cuentaKey = String(cuentaId); // Convertir BigInt a String para usar como clave
        
        if (cuentasAgrupadas.has(cuentaKey)) {
          cuentasAgrupadas.get(cuentaKey).monto += monto;
        } else {
          cuentasAgrupadas.set(cuentaKey, { cuentaId, monto, origen });
        }
      }
    }
    
    // Convertir a array para usar en la creación del asiento
    cuentasDebeMultiples = Array.from(cuentasAgrupadas.values());
    


  } else if (esEgreso && !esDetraccion) {
    // ═══════════════════════════════════════════════════════════
    // EGRESO NORMAL: Pago de factura estándar
    // Este es el caso GENÉRICO que se aplica cuando NO es:
    // - Honorarios
    // - Gasto sin factura
    // - Detracción
    // - ITF
    // - Comisión
    // ═══════════════════════════════════════════════════════════
    
    if (!movimientoCompleto.cuentaCorrienteDestino) {
      return null;
    }
    
    if (!movimientoCompleto.cuentaCorrienteDestino.cuentaContable) {
      return null;
    }
    
    // ✅ CRÍTICO: Usar la moneda de la FACTURA, NO del movimiento
    const monedaFactura = movimientoCompleto.cuentaPorPagar?.monedaId || movimientoCompleto.monedaId;
    
    // ✅ DEBE: Cuenta por Pagar (disminuye pasivo)
    cuentaDebe = Number(monedaFactura) === 1 
      ? cuentaCxPSoles.id 
      : cuentaCxPDolares.id;
    
    // ✅ HABER: Banco destino (disminuye activo)
    cuentaHaber = movimientoCompleto.cuentaCorrienteDestino.cuentaContable.id;
  

  } else if (esAutodetraccionEgreso) {
    // Autodetracción EGRESO - Transferencia desde cuenta empresa a BN
    
    if (!movimientoCompleto.cuentaCorrienteOrigen) {

      return null;
    }
    
    if (!movimientoCompleto.cuentaCorrienteOrigen.cuentaContable) {

      return null;
    }
    
    // Autodetracción en una COMPRA: la empresa deposita la detracción desde su banco, así que cancela la deuda con el proveedor
    // (DEBE 421201/421202) y sale del banco (HABER). La 107111 es exclusiva de las cuentas por cobrar de clientes.
    const monedaFacturaAutodetraccion = movimientoCompleto.cuentaPorPagar?.monedaId || movimientoCompleto.monedaId;
    cuentaDebe = Number(monedaFacturaAutodetraccion) === 1
      ? cuentaCxPSoles.id
      : cuentaCxPDolares.id;
    cuentaHaber = movimientoCompleto.cuentaCorrienteOrigen.cuentaContable.id;
    

  } else if (esDetraccion && descripcionUpper.startsWith('AUTODETRACCIÓN (EGRESO BN)')) {
    // Segundo movimiento de la autodetracción (ingreso a la cuenta de detracciones): su efecto contable ya está en el asiento del
    // egreso (DEBE proveedor / HABER banco); generar otro duplicaría el cargo al proveedor o pasaría por la 107111.
    return null;

  } else if (esDetraccion) {
    
    if (movimientoCompleto.cuentaCorrienteOrigenId) {
      
      if (!movimientoCompleto.cuentaCorrienteOrigen) {
        return null;
      }
      
      if (!movimientoCompleto.cuentaCorrienteOrigen.cuentaContable) {
        return null;
      }
      
      // Pago de la detracción de una COMPRA: la empresa deposita en la cuenta de detracciones del proveedor, así que cancela la deuda
      // con el proveedor (DEBE 421201/421202) y sale dinero del banco (HABER). La cuenta 107111 (cuenta de detracciones DL 940) es
      // exclusiva de las detracciones de las cuentas por cobrar de clientes: aquí no se usa.
      const monedaFacturaDetraccion = movimientoCompleto.cuentaPorPagar?.monedaId || movimientoCompleto.monedaId;
      cuentaDebe = Number(monedaFacturaDetraccion) === 1
        ? cuentaCxPSoles.id
        : cuentaCxPDolares.id;
      // ✅ HABER: Banco empresa (disminuye activo)
      cuentaHaber = movimientoCompleto.cuentaCorrienteOrigen.cuentaContable.id;
      


    } else {
      // Proveedor paga la detracción
      
      // ✅ CRÍTICO: Usar la moneda de la FACTURA, NO del movimiento
      const monedaFactura = movimientoCompleto.cuentaPorPagar?.monedaId || movimientoCompleto.monedaId;
      
      // ✅ DEBE: Cuenta por Pagar (disminuye pasivo)
      cuentaDebe = Number(monedaFactura) === 1 
        ? cuentaCxPSoles.id 
        : cuentaCxPDolares.id;
      
      // ✅ HABER: Banco de la Nación (aumenta activo)
      cuentaHaber = cuentaBNDetraccion.id;
      

    }
    
  } else if (esITF) {
    // ITF - Es un EGRESO (sale dinero del banco)
    
    const cuentaGastoITF = await tx.planCuentasContable.findFirst({
      where: {
        codigoCuenta: CODIGOS_CUENTAS_CONTABLES.ITF
      }
    });
    
    if (!cuentaGastoITF) {

      return null;
    }
    
    
    if (!cuentaGastoITF.centroCostoId) {

      return null;
    }
    
    // ✅ ITF es EGRESO: usa cuentaCorrienteOrigen (de donde sale el dinero)
    if (!movimientoCompleto.cuentaCorrienteOrigen || !movimientoCompleto.cuentaCorrienteOrigen.cuentaContable) {

      return null;
    }
    
    cuentaDebe = cuentaGastoITF.id;
    cuentaHaber = movimientoCompleto.cuentaCorrienteOrigen.cuentaContable.id;

    
  } else if (esComision) {
    // Comisión Bancaria - Es un EGRESO (sale dinero del banco)
    
    const cuentaGastoComision = await tx.planCuentasContable.findFirst({
      where: {
        codigoCuenta: CODIGOS_CUENTAS_CONTABLES.COMISIONES_BANCARIAS
      }
    });
    
    if (!cuentaGastoComision) {

      return null;
    }
    
    
    if (!cuentaGastoComision.centroCostoId) {

      return null;
    }
    
    // ✅ Comisión es EGRESO: usa cuentaCorrienteOrigen (de donde sale el dinero)
    if (!movimientoCompleto.cuentaCorrienteOrigen || !movimientoCompleto.cuentaCorrienteOrigen.cuentaContable) {
 
      return null;
    }
    
    cuentaDebe = cuentaGastoComision.id;
    cuentaHaber = movimientoCompleto.cuentaCorrienteOrigen.cuentaContable.id;

    
  } else {
    // Otros movimientos - omitir

    return null;
  }

  // ========================================
  // 5. GENERAR CORRELATIVO Y NÚMERO
  // ========================================
  
  const ultimoAsiento = await tx.asientoContable.findFirst({
    where: {
      empresaId: Number(empresaId),
      periodoContableId: Number(periodoContable.id)
    },
    orderBy: { correlativo: "desc" }
  });

  const nuevoCorrelativo = ultimoAsiento ? ultimoAsiento.correlativo + 1 : 1;
  const numeroAsiento = `ASI-${new Date().getFullYear()}-${String(nuevoCorrelativo).padStart(5, "0")}`;

  // ========================================
  // 6. GENERAR GLOSA PROFESIONAL
  // ========================================
  
  let tipoOperacion = 'PAGO CXP';
  let detalleConcepto = null;
  
  if (esAnticipoProveedor) {
    tipoOperacion = 'PAGO DE ANTICIPO A PROVEEDOR';
    detalleConcepto = 'Anticipo entregado al proveedor';
  } else if (esHonorarios) {
    tipoOperacion = 'PAGO HONORARIOS';
    detalleConcepto = 'Pago de Recibo por Honorarios';
  } else if (esGastoSinFactura) {
    tipoOperacion = 'GASTO SIN FACTURA';
    detalleConcepto = 'Compra Negra/Gerencial';
  } else if (esDetraccion) {
    if (movimientoCompleto.cuentaCorrienteOrigenId) {
      tipoOperacion = 'PAGO DE DETRACCIÓN';
    } else {
      tipoOperacion = 'DETRACCIÓN CLIENTE';
    }
  } else if (esITF) {
    tipoOperacion = 'ITF';
    detalleConcepto = 'Impuesto a las Transacciones Financieras';
  } else if (esComision) {
    tipoOperacion = 'COMISIÓN BANCARIA';
    detalleConcepto = 'Comisión por transferencia bancaria';
  }
  
  const glosa = generarGlosaAsientoContable({
    tipoOperacion,
    cuentaPorPagar,
    movimiento: movimientoCompleto,
    fechaPago: pagoCuentaPorPagar.fechaPago,
    tipoCambio: pagoCuentaPorPagar.tipoCambio,
    detallesOrdenCompra: detallesOrdenCompra,
    detalleConcepto
  });

  // ========================================
  // 7. CALCULAR MONTOS
  // ========================================
  
  // ✅ CRÍTICO: Para asientos contables, usar la moneda de la FACTURA, NO del movimiento
  // El movimiento puede estar en PEN pero la factura en USD
  const monedaFactura = movimientoCompleto.cuentaPorPagar?.monedaId || movimientoCompleto.monedaId;
  const tipoCambioAsiento = Number(movimientoCompleto.tipoCambio) || 1;
  
  let montoSoles, montoMonedaExtranjera;
  
  if (Number(monedaFactura) === 1) {
    // Factura en SOLES
    montoSoles = Number(movimientoCompleto.monto);
    montoMonedaExtranjera = null;
  } else {
    // Factura en DÓLARES
    // Si el movimiento está en soles, convertir a dólares
    if (Number(movimientoCompleto.monedaId) === 1) {
      montoSoles = Number(movimientoCompleto.monto);
      montoMonedaExtranjera = montoSoles / tipoCambioAsiento;
    } else {
      // Si el movimiento está en dólares, convertir a soles
      montoMonedaExtranjera = Number(movimientoCompleto.monto);
      montoSoles = montoMonedaExtranjera * tipoCambioAsiento;
    }
  }


  // ========================================
  // 8. VALIDAR FOREIGN KEYS
  // ========================================
  
  const empresaExists = await tx.empresa.findUnique({ where: { id: Number(empresaId) } });
  const periodoExists = await tx.periodoContable.findUnique({ where: { id: Number(periodoContable.id) } });
  const tipoLibroExists = await tx.tipoLibroContableSunat.findUnique({ where: { id: BigInt(TIPO_LIBRO.CAJA_BANCOS) } });
  const estadoExists = await tx.estadoMultiFuncion.findUnique({ where: { id: estadoPendiente.id } });
  const submoduloExists = await tx.submoduloSistema.findUnique({ where: { id: submodulo.id } });
  const monedaExists = await tx.moneda.findUnique({ where: { id: BigInt(1) } });
  const cuentaHaberExists = await tx.planCuentasContable.findUnique({ where: { id: cuentaHaber } });
  const entidadExists = await tx.entidadComercial.findUnique({ where: { id: proveedorId } });
  const tipoDocExists = tipoDocumentoOrigenId ? await tx.tipoDocumento.findUnique({ where: { id: tipoDocumentoOrigenId } }) : null;
  
  // Validar cuenta DEBE solo si no hay múltiples cuentas
  const cuentaDebeExists = cuentasDebeMultiples ? true : await tx.planCuentasContable.findUnique({ where: { id: cuentaDebe } });
  
  const faltantes = [];
  if (!empresaExists) faltantes.push(`empresaId: ${Number(empresaId)}`);
  if (!periodoExists) faltantes.push(`periodoContableId: ${Number(periodoContable.id)}`);
  if (!tipoLibroExists) faltantes.push(`tipoLibroId: ${TIPO_LIBRO.CAJA_BANCOS}`);
  if (!estadoExists) faltantes.push(`estadoId: ${estadoPendiente.id}`);
  if (!submoduloExists) faltantes.push(`submoduloOrigenId: ${submodulo.id}`);
  if (!monedaExists) faltantes.push(`monedaId: 1`);
  if (!cuentasDebeMultiples && !cuentaDebeExists) faltantes.push(`planCuentaId DEBE: ${cuentaDebe}`);
  if (!cuentaHaberExists) faltantes.push(`planCuentaId HABER: ${cuentaHaber}`);
  if (!entidadExists) faltantes.push(`entidadComercialId: ${proveedorId}`);
  if (tipoDocumentoOrigenId && !tipoDocExists) faltantes.push(`tipoDocumentoOrigenId: ${tipoDocumentoOrigenId}`);
  
  if (faltantes.length > 0) {
    throw new ValidationError(`No se puede crear el asiento para MovimientoCaja ${movimiento.id}. Faltan registros: ${faltantes.join(', ')}`);
  }

  // ========================================
  // 9. CREAR ASIENTO CONTABLE
  // ========================================
  
  // Preparar detalles del asiento
  let detallesAsiento = [];
  let numeroLinea = 1;
  
  if (cuentasDebeMultiples) {
    // ═══════════════════════════════════════════════════════════
    // CASO: GASTOS SIN FACTURA - Múltiples líneas DEBE
    // ═══════════════════════════════════════════════════════════
    
    for (const cuentaDebe of cuentasDebeMultiples) {
      let montoLineaSoles, montoLineaME;
      
      if (Number(monedaFactura) === 1) {
        // Factura en SOLES
        montoLineaSoles = Number(cuentaDebe.monto);
        montoLineaME = null;
      } else {
        // Factura en DÓLARES
        if (Number(movimientoCompleto.monedaId) === 1) {
          montoLineaSoles = Number(cuentaDebe.monto);
          montoLineaME = montoLineaSoles / tipoCambioAsiento;
        } else {
          montoLineaME = Number(cuentaDebe.monto);
          montoLineaSoles = montoLineaME * tipoCambioAsiento;
        }
      }
      
      detallesAsiento.push({
        numeroLinea: numeroLinea++,
        planCuentaId: cuentaDebe.cuentaId,
        glosa: glosa,
        debe: montoLineaSoles,
        haber: 0,
        monedaId: 1,
        tipoCambio: tipoCambioAsiento,
        debeMonedaExtranjera: montoLineaME,
        haberMonedaExtranjera: null,
        centroCostoId: null,
        entidadComercialId: proveedorId,
        tipoDocumentoOrigenId: tipoDocumentoOrigenId,
        numeroDocumentoOrigen: numeroDocumentoOrigen,
        fechaDocumentoOrigen: fechaDocumentoOrigen,
        fechaVenceDocumentoOrigen: fechaVenceDocumentoOrigen,
        submoduloOrigenLineaId: submodulo.id,
        procesoOrigenLineaId: pagoCuentaPorPagar.id,
        creadoPor: creadoPor
      });
    }
    
    // Línea HABER (banco)
    detallesAsiento.push({
      numeroLinea: numeroLinea++,
      planCuentaId: cuentaHaber,
      glosa: glosa,
      debe: 0,
      haber: montoSoles,
      monedaId: 1,
      tipoCambio: tipoCambioAsiento,
      debeMonedaExtranjera: null,
      haberMonedaExtranjera: montoMonedaExtranjera,
      centroCostoId: null,
      entidadComercialId: proveedorId,
      tipoDocumentoOrigenId: tipoDocumentoOrigenId,
      numeroDocumentoOrigen: numeroDocumentoOrigen,
      fechaDocumentoOrigen: fechaDocumentoOrigen,
      fechaVenceDocumentoOrigen: fechaVenceDocumentoOrigen,
      submoduloOrigenLineaId: submodulo.id,
      procesoOrigenLineaId: pagoCuentaPorPagar.id,
      creadoPor: creadoPor
    });
    
  } else {
    // ═══════════════════════════════════════════════════════════
    // CASO: ASIENTO SIMPLE - Una línea DEBE, una línea HABER
    // ═══════════════════════════════════════════════════════════
    detallesAsiento = [
      {
        numeroLinea: 1,
        planCuentaId: cuentaDebe,
        glosa: glosa,
        debe: montoSoles,
        haber: 0,
        monedaId: 1,
        tipoCambio: tipoCambioAsiento,
        debeMonedaExtranjera: montoMonedaExtranjera,
        haberMonedaExtranjera: null,
        centroCostoId: null,
        entidadComercialId: proveedorId,
        tipoDocumentoOrigenId: tipoDocumentoOrigenId,
        numeroDocumentoOrigen: numeroDocumentoOrigen,
        fechaDocumentoOrigen: fechaDocumentoOrigen,
        fechaVenceDocumentoOrigen: fechaVenceDocumentoOrigen,
        submoduloOrigenLineaId: submodulo.id,
        procesoOrigenLineaId: pagoCuentaPorPagar.id,
        creadoPor: creadoPor
      },
      {
        numeroLinea: 2,
        planCuentaId: cuentaHaber,
        glosa: glosa,
        debe: 0,
        haber: montoSoles,
        monedaId: 1,
        tipoCambio: tipoCambioAsiento,
        debeMonedaExtranjera: null,
        haberMonedaExtranjera: montoMonedaExtranjera,
        centroCostoId: null,
        entidadComercialId: proveedorId,
        tipoDocumentoOrigenId: tipoDocumentoOrigenId,
        numeroDocumentoOrigen: numeroDocumentoOrigen,
        fechaDocumentoOrigen: fechaDocumentoOrigen,
        fechaVenceDocumentoOrigen: fechaVenceDocumentoOrigen,
        submoduloOrigenLineaId: submodulo.id,
        procesoOrigenLineaId: pagoCuentaPorPagar.id,
        creadoPor: creadoPor
      }
    ];
  }
  
  // Crear asiento contable
  const asiento = await tx.asientoContable.create({
    data: {
      empresaId: Number(empresaId),
      periodoContableId: Number(periodoContable.id),
      numeroAsiento: numeroAsiento,
      correlativo: nuevoCorrelativo,
      fechaAsiento: movimientoCompleto.fechaOperacionMovCaja,
      glosa: glosa,
      tipoLibro: tipoLibro,
      tipoLibroId: TIPO_LIBRO.CAJA_BANCOS,
      esGerencial: esGerencial,
      esSaldoInicial: false,
      origenAsiento: "AUTOMATICO",
      submoduloOrigenId: submodulo.id,
      procesoOrigenId: movimientoCompleto.id,
      estadoId: estadoPendiente.id,
      totalDebe: montoSoles,
      totalHaber: montoSoles,
      diferencia: 0,
      estaCuadrado: true,
      monedaId: 1,
      tipoCambio: tipoCambioAsiento,
      creadoPor: creadoPor,
      detalles: {
        create: detallesAsiento
      }
    }
  });

  // Mostrar asiento creado
  for (const detalle of detallesAsiento) {
    const planCuenta = await tx.planCuentasContable.findUnique({ where: { id: detalle.planCuentaId } });
    const debe = detalle.debe > 0 ? `S/ ${detalle.debe.toFixed(2)}`.padEnd(15) : ''.padEnd(15);
    const haber = detalle.haber > 0 ? `S/ ${detalle.haber.toFixed(2)}` : '';
    const cuenta = `${planCuenta.codigoCuenta} ${planCuenta.nombreCuenta}`.substring(0, 35);
  }
  return asiento;
}

/**
 * Genera asientos contables para todos los movimientos de caja de un pago
 * Patrón: Igual a ordenCompra.guardarAsientoContable()
 * 
 * @param {Object} pagoCuentaPorPagar - Pago creado
 * @param {Array} movimientos - Array de MovimientoCaja creados
 * @param {Object} periodoContable - Período contable
 * @param {Number} empresaId - ID empresa
 * @param {Number} creadoPor - ID usuario
 * @param {Object} tx - Transacción Prisma
 * @returns {Promise<Array>} - Array de asientos creados
 */
async function generarAsientosContablesPagoCxC(
  pagoCuentaPorPagar,
  movimientos,
  periodoContable,
  empresaId,
  creadoPor,
  tx
) {
  try {
  
    // 1. Buscar submódulo "MovimientoCaja" (origen del asiento contable)
    const submodulo = await tx.submoduloSistema.findFirst({
      where: {
        nombreModeloOrigen: "MovimientoCaja",
        activo: true
      }
    });

    if (!submodulo) {
      throw new ValidationError('No se encontró el submódulo "MovimientoCaja"');
    }
    
    // 2. Buscar estado PENDIENTE para asientos contables (siguiendo patrón de ordenCompra)
    const estadoPendiente = await tx.estadoMultiFuncion.findFirst({
      where: { id: Number(ESTADO_ASIENTO_CONTABLE.PENDIENTE) }
    });

    if (!estadoPendiente) {
      throw new ValidationError('No se encontró el estado PENDIENTE para asientos contables');
    }

    // 3. Buscar cuentas contables por código (CxP - Cuentas por Pagar)

    
    const cuentaCxPSoles = await tx.planCuentasContable.findFirst({
      where: { codigoCuenta: CODIGOS_CUENTAS_CONTABLES.FACTURAS_POR_PAGAR_SOLES }
    });
    
    const cuentaCxPDolares = await tx.planCuentasContable.findFirst({
      where: { codigoCuenta: CODIGOS_CUENTAS_CONTABLES.FACTURAS_POR_PAGAR_DOLARES }
    });
    
    const cuentaBNDetraccion = await tx.planCuentasContable.findFirst({
      where: { codigoCuenta: CODIGOS_CUENTAS_CONTABLES.BN_DETRACCION }
    });


    if (!cuentaCxPSoles) {
      throw new ValidationError(`No se encontró la cuenta contable con código ${CODIGOS_CUENTAS_CONTABLES.FACTURAS_POR_PAGAR_SOLES}`);
    }
    if (!cuentaCxPDolares) {
      throw new ValidationError(`No se encontró la cuenta contable con código ${CODIGOS_CUENTAS_CONTABLES.FACTURAS_POR_PAGAR_DOLARES}`);
    }
    if (!cuentaBNDetraccion) {
      throw new ValidationError(`No se encontró la cuenta contable con código ${CODIGOS_CUENTAS_CONTABLES.BN_DETRACCION}`);
    }

    // 4. Cargar detalles de la orden de compra para las glosas
    let detallesOrdenCompra = [];
    try {
      // Obtener el ID de la ordenCompra desde el primer movimiento
      const primerMovimiento = movimientos[0];
      if (primerMovimiento) {
        const movTemp = await tx.movimientoCaja.findUnique({
          where: { id: primerMovimiento.id },
          include: {
            cuentaPorPagar: {
              include: {
                ordenCompra: true
              }
            }
          }
        });
        
        const ordenCompraId = movTemp?.cuentaPorPagar?.ordenCompraId;
        
        if (ordenCompraId) {
          detallesOrdenCompra = await tx.detalleOrdenCompra.findMany({
            where: { ordenCompraId: ordenCompraId },
            include: {
              producto: {
                include: {
                  unidadMedida: true
                }
              }
            },
            orderBy: { id: 'asc' }
          });
        }
      }
    } catch (error) {
      console.warn('⚠️ No se pudieron cargar los detalles de la factura para la glosa:', error.message);
      // Continuar sin detalles - la glosa usará descripción genérica
    }

    const asientosCreados = [];

    // 5. Por cada movimiento con monto > 0, generar asiento usando la función helper

    
    for (let i = 0; i < movimientos.length; i++) {
      const movimiento = movimientos[i];
      
      // ✅ USAR FUNCIÓN HELPER - ÚNICA VERDAD
      const asiento = await generarAsientoParaMovimiento({
        movimiento,
        pagoCuentaPorPagar,
        cuentaCxPSoles,
        cuentaCxPDolares,
        cuentaBNDetraccion,
        submodulo,
        estadoPendiente,
        periodoContable,
        empresaId,
        creadoPor,
        detallesOrdenCompra,
        tx
      });

      // Solo agregar si se creó el asiento (puede ser null si se omitió)
      if (asiento) {
        asientosCreados.push(asiento);
      } 
    }
    

    return asientosCreados;
  } catch (error) {
    console.error('❌ Error generando asientos contables:', error);
    throw error;
  }
}

// ════════════════════════════════════════════════════════════
// RECLASIFICACIÓN DEL IGV POR ACREDITAR (167301) A CRÉDITO FISCAL (40111)
// ════════════════════════════════════════════════════════════
// Una compra con detracción registra su IGV en 167301 "IGV por acreditar en compras" porque el crédito fiscal solo puede usarse cuando
// la detracción está depositada. Al terminar de depositarla (saldo de la detracción en cero) este asiento mueve el IGV a 40111:
//   - Depósito hasta el 5.º día útil (lunes a viernes) del mes siguiente al de la factura: el crédito es del mes de la factura, así que
//     el asiento va al último día de ese mes (si ese período sigue abierto; si ya está cerrado se usa la fecha del depósito y se avisa).
//   - Depósito posterior: el crédito es del mes del depósito (asiento con la fecha del depósito), hasta 12 meses después de la factura.
//     Pasado ese plazo no se reclasifica y se avisa para que el usuario y su contador decidan (por ejemplo, llevar el IGV a gasto).
// El asiento queda ligado al movimiento de caja de la detracción: la reversión por operación lo elimina junto con el pago.
// Devuelve { asiento, avisos }: los avisos se muestran al usuario; nunca debe tumbar el pago.
const sumarDiasUtilesLaV = (fechaInicio, diasUtiles) => {
  const f = new Date(fechaInicio);
  let contados = 0;
  while (contados < diasUtiles) {
    f.setDate(f.getDate() + 1);
    if (f.getDay() !== 0 && f.getDay() !== 6) contados++;
  }
  return f;
};

async function reclasificarIgvPorDetraccion({ tx, cuentaPorPagar, detraccion, movimientoDetraccion, empresaId, creadoPor }) {
  const avisos = [];
  if (!cuentaPorPagar?.ordenCompraId || !detraccion || !movimientoDetraccion || Number(detraccion.saldoPendiente) > 0) {
    return { asiento: null, avisos };
  }
  if (cuentaPorPagar.esGerencial) return { asiento: null, avisos };

  const [submoduloOC, submoduloCaja, cuentaPorAcreditar, cuentaIGV, estadoPendiente] = await Promise.all([
    tx.submoduloSistema.findFirst({ where: { nombreModeloOrigen: 'OrdenCompra', activo: true } }),
    tx.submoduloSistema.findFirst({ where: { nombreModeloOrigen: 'MovimientoCaja', activo: true } }),
    tx.planCuentasContable.findFirst({ where: { codigoCuenta: '167301' } }),
    tx.planCuentasContable.findFirst({ where: { codigoCuenta: { startsWith: '40111' }, activo: true }, orderBy: { codigoCuenta: 'desc' } }),
    tx.estadoMultiFuncion.findFirst({ where: { id: Number(ESTADO_ASIENTO_CONTABLE.PENDIENTE) } }),
  ]);
  if (!submoduloOC || !submoduloCaja || !cuentaPorAcreditar || !cuentaIGV || !estadoPendiente) {
    avisos.push(
      'La detracción quedó pagada pero el IGV NO se reclasificó a crédito fiscal: falta configuración (submódulos de Orden de Compra o Movimiento de Caja, cuentas 167301 o 40111, o el estado de asiento pendiente). Revise el plan de cuentas y los submódulos.',
    );
    return { asiento: null, avisos };
  }

  const orden = await tx.ordenCompra.findUnique({
    where: { id: cuentaPorPagar.ordenCompraId },
    select: { id: true, numeroDocumento: true, fechaDocumento: true, periodoContableId: true },
  });
  if (!orden) return { asiento: null, avisos };

  // IGV que la compra dejó en 167301 y lo que ya se reclasificó (solo se reclasifica el saldo: así el proceso no duplica)
  const lineasCompra = await tx.detalleAsientoContable.findMany({
    where: { planCuentaId: cuentaPorAcreditar.id, asientoContable: { submoduloOrigenId: submoduloOC.id, procesoOrigenId: orden.id } },
    select: { debe: true, haber: true },
  });
  const igvEnCuentaPorAcreditar = lineasCompra.reduce((s, l) => s + Number(l.debe || 0) - Number(l.haber || 0), 0);
  if (igvEnCuentaPorAcreditar <= 0) {
    // Sin esto el usuario no sabría por qué no hubo reclasificación: la compra no dejó IGV en 167301 (p. ej. su asiento se generó antes
    // de esta regla). Regenerando el asiento de la compra queda el IGV en 167301 y se puede reclasificar.
    avisos.push(
      `La detracción de ${orden.numeroDocumento} quedó pagada pero NO hay IGV en 167301 por reclasificar: el asiento de la compra no registró su IGV en esa cuenta. Regenere el asiento de la compra y luego reclasifique el IGV.`,
    );
    return { asiento: null, avisos };
  }
  const lineasYaReclasificadas = await tx.detalleAsientoContable.findMany({
    where: {
      planCuentaId: cuentaPorAcreditar.id,
      numeroDocumentoOrigen: orden.numeroDocumento,
      asientoContable: { submoduloOrigenId: submoduloCaja.id },
    },
    select: { debe: true, haber: true },
  });
  const yaReclasificado = lineasYaReclasificadas.reduce((s, l) => s + Number(l.haber || 0) - Number(l.debe || 0), 0);
  const monto = Math.round((igvEnCuentaPorAcreditar - yaReclasificado) * 100) / 100;
  if (monto <= 0) return { asiento: null, avisos };

  const periodoFactura = orden.periodoContableId
    ? await tx.periodoContable.findUnique({ where: { id: orden.periodoContableId }, include: { estado: true } })
    : null;
  const fechaFactura = new Date(orden.fechaDocumento);
  const finMesFactura = periodoFactura ? new Date(periodoFactura.fechaFin) : new Date(fechaFactura.getFullYear(), fechaFactura.getMonth() + 1, 0);
  const fechaDeposito = new Date(movimientoDetraccion.fechaOperacionMovCaja);
  const limite12Meses = new Date(fechaFactura);
  limite12Meses.setMonth(limite12Meses.getMonth() + 12);
  const etiquetaDoc = `${orden.numeroDocumento}`;

  if (fechaDeposito > limite12Meses) {
    avisos.push(
      `El IGV de ${etiquetaDoc} (S/ ${monto.toFixed(2)}) NO se reclasificó a crédito fiscal: la detracción se depositó después de 12 meses de la factura y el crédito se perdió. Consulte con su contador si ese IGV debe llevarse a gasto.`,
    );
    return { asiento: null, avisos };
  }

  const periodoAbierto = (p) => Boolean(p) && String(p.estado?.descripcion || '').toUpperCase().includes('ABIERT');
  const buscarPeriodo = (fecha) =>
    tx.periodoContable.findFirst({
      where: { empresaId: Number(empresaId), anio: fecha.getFullYear(), mes: fecha.getMonth() + 1 },
      include: { estado: true },
    });

  const plazoDeposito = sumarDiasUtilesLaV(finMesFactura, 5);
  let fechaAsiento;
  let periodoAsiento;
  if (fechaDeposito <= plazoDeposito) {
    // El crédito es del mes de la factura: el asiento va al cierre de ese mes si el período sigue abierto
    periodoAsiento = periodoFactura || (await buscarPeriodo(finMesFactura));
    fechaAsiento = finMesFactura;
    if (!periodoAbierto(periodoAsiento)) {
      avisos.push(
        `La detracción de ${etiquetaDoc} se depositó dentro del plazo, pero el período de la factura ya está cerrado: el IGV (S/ ${monto.toFixed(2)}) se reclasificó con la fecha del depósito. El IGV declarado y el saldo de 40111 de ese mes pueden diferir; revíselo con su contador.`,
      );
      periodoAsiento = await buscarPeriodo(fechaDeposito);
      fechaAsiento = fechaDeposito;
    }
  } else {
    periodoAsiento = await buscarPeriodo(fechaDeposito);
    fechaAsiento = fechaDeposito;
  }
  if (!periodoAbierto(periodoAsiento)) {
    avisos.push(
      `El IGV de ${etiquetaDoc} (S/ ${monto.toFixed(2)}) NO se reclasificó: no hay un período contable abierto para la fecha ${fechaAsiento.toISOString().slice(0, 10)}. Abra el período y regenere la reclasificación.`,
    );
    return { asiento: null, avisos };
  }

  const ultimo = await tx.asientoContable.findFirst({
    where: { empresaId: Number(empresaId), periodoContableId: Number(periodoAsiento.id) },
    orderBy: { correlativo: 'desc' },
  });
  const correlativo = ultimo ? ultimo.correlativo + 1 : 1;
  const glosa = `Reclasificación IGV por acreditar a crédito fiscal - detracción depositada - ${etiquetaDoc}`;
  const linea = (numeroLinea, planCuentaId, debe, haber) => ({
    numeroLinea,
    planCuentaId,
    glosa,
    debe,
    haber,
    monedaId: 1,
    entidadComercialId: cuentaPorPagar.proveedorId,
    numeroDocumentoOrigen: orden.numeroDocumento,
    fechaDocumentoOrigen: orden.fechaDocumento,
    submoduloOrigenLineaId: submoduloCaja.id,
    creadoPor,
  });

  const asiento = await tx.asientoContable.create({
    data: {
      empresaId: Number(empresaId),
      periodoContableId: Number(periodoAsiento.id),
      numeroAsiento: `ASI-${fechaAsiento.getFullYear()}-${String(correlativo).padStart(5, '0')}`,
      correlativo,
      fechaAsiento,
      glosa,
      tipoLibro: 'FISCAL',
      tipoLibroId: TIPO_LIBRO.CAJA_BANCOS,
      esGerencial: false,
      esSaldoInicial: false,
      origenAsiento: 'AUTOMATICO',
      submoduloOrigenId: submoduloCaja.id,
      procesoOrigenId: movimientoDetraccion.id,
      estadoId: estadoPendiente.id,
      totalDebe: monto,
      totalHaber: monto,
      diferencia: 0,
      estaCuadrado: true,
      monedaId: 1,
      creadoPor,
      detalles: { create: [linea(1, cuentaIGV.id, monto, 0), linea(2, cuentaPorAcreditar.id, 0, monto)] },
    },
  });
  return { asiento, avisos };
}

// ════════════════════════════════════════════════════════════
// FUNCIÓN HELPER: ACTUALIZAR SALDO DE CUENTA CORRIENTE
// ════════════════════════════════════════════════════════════
/**
 * ✅ UNA SOLA VERDAD: Actualizar saldo de cuenta corriente CON CONVERSIÓN DE MONEDA
 * @param {Object} params - Parámetros
 * @param {Object} params.tx - Transacción Prisma
 * @param {Number} params.cuentaCorrienteId - ID de la cuenta
 * @param {Number} params.empresaId - ID de la empresa
 * @param {Date} params.fecha - Fecha del movimiento
 * @param {Number} params.ingresos - Monto de ingresos EN LA MONEDA DEL MOVIMIENTO
 * @param {Number} params.egresos - Monto de egresos EN LA MONEDA DEL MOVIMIENTO
 * @param {Number} params.monedaMovimientoId - ID de la moneda del movimiento
 * @param {Number} params.tipoCambio - Tipo de cambio (si aplica conversión)
 * @param {Number} params.movimientoCajaId - ID del movimiento de caja
 * @param {Number} params.centroCostoId - ID del centro de costo (opcional)
 * @returns {Promise<Object>} - Saldo creado
 */
async function actualizarSaldoCuentaCorriente({
  tx,
  cuentaCorrienteId,
  empresaId,
  fecha,
  ingresos = 0,
  egresos = 0,
  monedaMovimientoId,
  tipoCambio = 1,
  movimientoCajaId,
  centroCostoId = null,
  saldoAnteriorManual = null  // ✅ NUEVO: Permite pasar el saldo anterior manualmente
}) {
  // 1. Obtener cuenta corriente con su moneda
  const cuentaCorriente = await tx.cuentaCorriente.findUnique({
    where: { id: Number(cuentaCorrienteId) },
    select: { monedaId: true }
  });

  if (!cuentaCorriente) {
    throw new Error(`Cuenta corriente ${cuentaCorrienteId} no encontrada`);
  }

  // 2. Convertir montos a la moneda de la cuenta corriente
  let ingresosEnMonedaCuenta = Number(ingresos);
  let egresosEnMonedaCuenta = Number(egresos);

  const monedaCuentaId = Number(cuentaCorriente.monedaId);
  const monedaMovId = Number(monedaMovimientoId);

  // Solo convertir si las monedas son diferentes
  if (monedaCuentaId !== monedaMovId) {
    const tc = Number(tipoCambio);
    
    // Asumiendo: ID 1 = PEN (Soles), ID 2 = USD (Dólares)
    if (monedaMovId === 1 && monedaCuentaId === 2) {
      // Movimiento en Soles, Cuenta en Dólares: dividir entre TC
      ingresosEnMonedaCuenta = ingresosEnMonedaCuenta / tc;
      egresosEnMonedaCuenta = egresosEnMonedaCuenta / tc;
    } else if (monedaMovId === 2 && monedaCuentaId === 1) {
      // Movimiento en Dólares, Cuenta en Soles: multiplicar por TC
      ingresosEnMonedaCuenta = ingresosEnMonedaCuenta * tc;
      egresosEnMonedaCuenta = egresosEnMonedaCuenta * tc;
    }
    // Para otras monedas, se podría extender la lógica aquí
  }

  // 3. Obtener saldo anterior
  let saldoAnterior;
  
  if (saldoAnteriorManual !== null) {
    // ✅ Usar saldo manual si se proporciona (para movimientos secuenciales)
    saldoAnterior = Number(saldoAnteriorManual);
  } else {
    // Buscar último saldo en la BD
    const ultimoSaldo = await tx.saldoCuentaCorriente.findFirst({
      where: { cuentaCorrienteId: Number(cuentaCorrienteId) },
      orderBy: [{ fecha: 'desc' }, { id: 'desc' }]
    });
    saldoAnterior = ultimoSaldo ? Number(ultimoSaldo.saldoActual) : 0;
  }

  // 4. Calcular nuevo saldo EN LA MONEDA DE LA CUENTA
  const nuevoSaldoActual = saldoAnterior + ingresosEnMonedaCuenta - egresosEnMonedaCuenta;

  // 5. Crear registro de saldo
  return await tx.saldoCuentaCorriente.create({
    data: {
      cuentaCorrienteId: Number(cuentaCorrienteId),
      empresaId: Number(empresaId),
      fecha,
      saldoAnterior,
      ingresos: ingresosEnMonedaCuenta,
      egresos: egresosEnMonedaCuenta,
      saldoActual: nuevoSaldoActual,
      movimientoCajaId: Number(movimientoCajaId),
      centroCostoId: centroCostoId ? Number(centroCostoId) : null,
      conciliado: false
    }
  });
}

// ════════════════════════════════════════════════════════════
// FUNCIÓN PRINCIPAL: PROCESAR PAGO ESPECIALIZADO
// ════════════════════════════════════════════════════════════

/**
 * Procesar pago especializado de cuenta por cobrar
 * Crea todos los registros necesarios en una transacción atómica
 */
const procesarPagoEspecializado = async (data) => {
  try {
    const resultado = await prisma.$transaction(async (tx) => {
      const TIPOS_MOVIMIENTO = await cargarTiposMovimiento(tx, true);
      // Cancelación de solo la detracción (el neto es independiente): flujo propio, sin pago del neto
      if (esPagoSoloDetraccion(data)) {
        return await ejecutarPagoSoloDetraccion(tx, data);
      }

      // ════════════════════════════════════════════════════════════
      // VALIDACIONES DENTRO DE LA TRANSACCIÓN
      // ════════════════════════════════════════════════════════════
      // Validar datos (dentro de la transacción para lectura consistente)
      const cuentaPorPagar = await validarDatosPagoEspecializado(data, tx);

      // Cargar moneda de pago para glosa
      const monedaPago = await tx.moneda.findUnique({
        where: { id: Number(data.monedaPagoId) }
      });

      if (!monedaPago) {
        throw new NotFoundError('Moneda de pago no encontrada.');
      }

      // ✅ Cargar cuenta corriente con su moneda (para ITF y Comisión)
      let cuentaCorriente = null;
      let monedaCuentaCorriente = null;
      if (data.cuentaBancariaId) {
        cuentaCorriente = await tx.cuentaCorriente.findUnique({
          where: { id: Number(data.cuentaBancariaId) },
          include: { moneda: true }
        });
        monedaCuentaCorriente = cuentaCorriente?.moneda;
      }

      // Generar glosa completa
      const glosa = generarGlosaPagoCxP(cuentaPorPagar, data, monedaPago);

      // ════════════════════════════════════════════════════════════
      // PASO 1: GENERAR CORRELATIVO DE OPERACIÓN
      // ════════════════════════════════════════════════════════════
      const correlativo = await correlativoService.generarCorrelativo(data.empresaId, tx);

      // ════════════════════════════════════════════════════════════
      // PASO 2: CALCULAR DATOS CONTABLES (UNA SOLA VEZ)
      // ════════════════════════════════════════════════════════════
      const fechaContable = new Date(data.fechaPago);

      const periodoContable = await periodoContableService.obtenerPeriodoPorFecha(
        Number(data.empresaId),
        fechaContable
      );

      // ════════════════════════════════════════════════════════════
      // PASO 3: CREAR PAGO CUENTA POR COBRAR (FUENTE DE VERDAD)
      // ════════════════════════════════════════════════════════════
      const pagoCuentaPorPagar = await tx.pagoCuentaPorPagar.create({
        data: {
          cuentaPorPagarId: Number(data.cuentaPorPagarId),
          empresaId: Number(data.empresaId),
          fechaPago: new Date(data.fechaPago),
          montoPagado: Number(data.montoPagado),
          monedaPagoId: Number(data.monedaPagoId),
          tipoCambio: Number(data.tipoCambio),
          montoAplicadoDeuda: Number(data.montoAplicadoDeuda),
          monedaDeudaId: Number(data.monedaDeudaId),
          tieneRetencion: data.aplicaRetencion || false,
          montoRetencion: data.aplicaRetencion ? Number(data.retencion.importeRetenido) : 0,
          porcentajeRetencion: data.aplicaRetencion ? Number(data.retencion.tasaRetencion) : null,
          numeroComprobanteRetencion: data.aplicaRetencion ? data.retencion.numeroDocumento : null,
          fechaRetencion: data.aplicaRetencion ? new Date(data.retencion.fechaEmision) : null,
          tienePercepcion: data.aplicaPercepcion || false,
          montoPercepcion: data.aplicaPercepcion ? Number(data.percepcion.importePercibido) : 0,
          porcentajePercepcion: data.aplicaPercepcion ? Number(data.percepcion.tasaPercepcion) : null,
          numeroComprobantePercepcion: data.aplicaPercepcion ? data.percepcion.numeroDocumento : null,
          fechaPercepcion: data.aplicaPercepcion ? new Date(data.percepcion.fechaEmision) : null,
          // ✅ CAMPOS DE DETRACCIÓN AGREGADOS
          tieneDetraccion: data.aplicaDetraccion || false,
          montoDetraccion: data.aplicaDetraccion && data.detraccion ? Number(data.detraccion.montoDetraccion) : 0,
          porcentajeDetraccion: data.aplicaDetraccion && data.detraccion ? Number(data.detraccion.tasaDetraccion) : null,
          numeroConstanciaDetraccion: data.aplicaDetraccion && data.detraccion ? data.detraccion.numeroConstancia : null,
          fechaDetraccion: data.aplicaDetraccion && data.detraccion && data.detraccion.fechaDeposito ? new Date(data.detraccion.fechaDeposito) : null,
          medioPagoId: Number(data.medioPagoId),
          numeroOperacion: data.numeroOperacion || null,
          bancoId: data.bancoId ? Number(data.bancoId) : null,
          cuentaBancariaId: data.cuentaBancariaId ? Number(data.cuentaBancariaId) : null,
          movimientoCajaId: null,  // Se actualizará después
          observaciones: data.observaciones || null,
          fechaContable: fechaContable,                    // ← CALCULADO
          periodoContableId: Number(periodoContable.id),   // ← CALCULADO
          refOperacionEspecializadaMovCaja: correlativo,
          detraccionId: null,  // ✅ Se actualizará después si aplica
          creadoPor: data.creadoPor || null
        }
      });

      // ════════════════════════════════════════════════════════════
      // PASO 3: CREAR MOVIMIENTO DE CAJA - EGRESO
      // ════════════════════════════════════════════════════════════
      const movimientoEgreso = await tx.movimientoCaja.create({
        data: {
          refOperacionEspecializadaMovCaja: correlativo,
          tipoMovimientoId: Number(data.tipoMovimientoEgresoId),
          empresaId: Number(data.empresaId),
          entidadComercialId: Number(cuentaPorPagar.proveedorId),
          monto: Number(data.montoPagado),
          monedaId: Number(data.monedaPagoId),
          medioPagoId: Number(data.medioPagoId),
          cuentaCorrienteDestinoId: data.cuentaBancariaId ? Number(data.cuentaBancariaId) : null,
          fechaOperacionMovCaja: new Date(data.fechaPago),
          descripcion: glosa,
          numeroOperacionPagoBanco: data.numeroOperacion || null,
          fechaOperacionPagoBanco: data.fechaPago ? new Date(data.fechaPago) : null,
          urlComprobanteOperacionMovCaja: cuentaPorPagar.ordenCompra?.urlOrdenCompraPdf || null,  // ✅ URL del PDF de la Orden de Compra
          estadoId: ESTADOS_MOVIMIENTO_CAJA.VALIDADO,
          esGerencial: cuentaPorPagar.esGerencial || false,
          tipoCambio: Number(data.tipoCambio),
          usuarioId: Number(data.usuarioId),
          moduloOrigenMotivoOperacionId: 116,
          origenMotivoOperacionId: pagoCuentaPorPagar.id,
          cuentaPorPagarId: cuentaPorPagar.id
        }
      });

      // ✅ Copiar comprobante de orden de compra al movimiento de egreso
      const urlComprobanteEgreso = await copiarComprobanteOrdenCompraAMovimiento(
        cuentaPorPagar.ordenCompra?.urlDocumentoRef,
        movimientoEgreso.id
      );
      
      if (urlComprobanteEgreso) {
        await tx.movimientoCaja.update({
          where: { id: movimientoEgreso.id },
          data: { urlComprobanteOperacionMovCaja: urlComprobanteEgreso }
        });
      }

      // ✅ Variables para rastrear saldos en cascada (PAGO PRINCIPAL)
      let saldoDespuesEgreso = null;
      let saldoDespuesITF = null;

      // ✅ Actualizar saldo de cuenta corriente (EGRESO)
      if (data.cuentaBancariaId) {
        const registroSaldo = await actualizarSaldoCuentaCorriente({
          tx,
          cuentaCorrienteId: data.cuentaBancariaId,
          empresaId: data.empresaId,
          fecha: pagoCuentaPorPagar.fechaContable,
          ingresos: 0,
          egresos: data.montoPagado,
          monedaMovimientoId: data.monedaPagoId,
          tipoCambio: data.tipoCambio,
          movimientoCajaId: movimientoEgreso.id
        });
        saldoDespuesEgreso = registroSaldo.saldoActual;
      }

      // ════════════════════════════════════════════════════════════
      // PASO 4: CREAR MOVIMIENTO DE CAJA - ITF (si aplica)
      // ════════════════════════════════════════════════════════════
      let movimientoITF = null;
      if (data.montoITF && Number(data.montoITF) > 0) {
        // ✅ CORRECCIÓN: ITF usa la moneda de la cuenta corriente, NO la moneda de pago
        const monedaITF = monedaCuentaCorriente?.id || data.monedaPagoId;
        
        movimientoITF = await tx.movimientoCaja.create({
          data: {
            refOperacionEspecializadaMovCaja: correlativo,
            tipoMovimientoId: TIPOS_MOVIMIENTO.ITF,
            empresaId: Number(data.empresaId),
            entidadComercialId: Number(cuentaPorPagar.proveedorId),
            cuentaPorPagarId: cuentaPorPagar.id,  // ✅ CRÍTICO: Asociar a la CxC para glosa
            monto: Number(data.montoITF),
            monedaId: Number(monedaITF),  // ✅ CORREGIDO: Moneda de la cuenta corriente
            medioPagoId: Number(data.medioPagoId),
            cuentaCorrienteOrigenId: data.cuentaBancariaId ? Number(data.cuentaBancariaId) : null,
            fechaOperacionMovCaja: new Date(data.fechaPago),
            descripcion: `ITF - ${glosa}`,
            estadoId: ESTADOS_MOVIMIENTO_CAJA.VALIDADO,
            esGerencial: cuentaPorPagar.esGerencial || false,
            tipoCambio: Number(data.tipoCambio),
            usuarioId: Number(data.usuarioId),
            moduloOrigenMotivoOperacionId: 116,  // ✅ PAGOS_CXP (todos los movimientos del pago)
            origenMotivoOperacionId: pagoCuentaPorPagar.id
          }
        });

        // ✅ Copiar comprobante de orden de compra al movimiento de ITF
        const urlComprobanteITF = await copiarComprobanteOrdenCompraAMovimiento(
          cuentaPorPagar.ordenCompra?.urlDocumentoRef,
          movimientoITF.id
        );
        
        if (urlComprobanteITF) {
          await tx.movimientoCaja.update({
            where: { id: movimientoITF.id },
            data: { urlComprobanteOperacionMovCaja: urlComprobanteITF }
          });
        }

        // ✅ Actualizar saldo de cuenta corriente (EGRESO por ITF)
        if (data.cuentaBancariaId) {
          const registroSaldo = await actualizarSaldoCuentaCorriente({
            tx,
            cuentaCorrienteId: data.cuentaBancariaId,
            empresaId: data.empresaId,
            fecha: pagoCuentaPorPagar.fechaContable,
            ingresos: 0,
            egresos: data.montoITF,
            monedaMovimientoId: monedaITF,  // ✅ CORREGIDO: Moneda de la cuenta corriente
            tipoCambio: data.tipoCambio,
            movimientoCajaId: movimientoITF.id,
            saldoAnteriorManual: saldoDespuesEgreso  // ✅ Usar saldo del movimiento anterior
          });
          saldoDespuesITF = registroSaldo.saldoActual;
        }
      }

      // ════════════════════════════════════════════════════════════
      // PASO 5: CREAR MOVIMIENTO DE CAJA - COMISIÓN (si aplica)
      // ════════════════════════════════════════════════════════════
      let movimientoComision = null;
      if (data.montoComision && Number(data.montoComision) > 0) {
        // ✅ CORRECCIÓN: Comisión usa la moneda de la cuenta corriente, NO la moneda de pago
        const monedaComision = monedaCuentaCorriente?.id || data.monedaPagoId;
        
        movimientoComision = await tx.movimientoCaja.create({
          data: {
            refOperacionEspecializadaMovCaja: correlativo,
            tipoMovimientoId: TIPOS_MOVIMIENTO.COMISION_BANCARIA,
            empresaId: Number(data.empresaId),
            entidadComercialId: Number(cuentaPorPagar.proveedorId),
            cuentaPorPagarId: cuentaPorPagar.id,  // ✅ CRÍTICO: Asociar a la CxC para glosa
            monto: Number(data.montoComision),
            monedaId: Number(monedaComision),  // ✅ CORREGIDO: Moneda de la cuenta corriente
            medioPagoId: Number(data.medioPagoId),
            cuentaCorrienteOrigenId: data.cuentaBancariaId ? Number(data.cuentaBancariaId) : null,
            fechaOperacionMovCaja: new Date(data.fechaPago),
            descripcion: `Comisión Bancaria - ${glosa}`,
            estadoId: ESTADOS_MOVIMIENTO_CAJA.VALIDADO,
            esGerencial: cuentaPorPagar.esGerencial || false,
            tipoCambio: Number(data.tipoCambio),
            usuarioId: Number(data.usuarioId),
            moduloOrigenMotivoOperacionId: 116,  // ✅ PAGOS_CXP (todos los movimientos del pago)
            origenMotivoOperacionId: pagoCuentaPorPagar.id
          }
        });

        // ✅ Copiar comprobante de orden de compra al movimiento de Comisión
        const urlComprobanteComision = await copiarComprobanteOrdenCompraAMovimiento(
          cuentaPorPagar.ordenCompra?.urlDocumentoRef,
          movimientoComision.id
        );
        
        if (urlComprobanteComision) {
          await tx.movimientoCaja.update({
            where: { id: movimientoComision.id },
            data: { urlComprobanteOperacionMovCaja: urlComprobanteComision }
          });
        }

        // ✅ Actualizar saldo de cuenta corriente (EGRESO por Comisión)
        if (data.cuentaBancariaId) {
          await actualizarSaldoCuentaCorriente({
            tx,
            cuentaCorrienteId: data.cuentaBancariaId,
            empresaId: data.empresaId,
            fecha: pagoCuentaPorPagar.fechaContable,
            ingresos: 0,
            egresos: data.montoComision,
            monedaMovimientoId: monedaComision,  // ✅ CORREGIDO: Moneda de la cuenta corriente
            tipoCambio: data.tipoCambio,
            movimientoCajaId: movimientoComision.id,
            saldoAnteriorManual: saldoDespuesITF || saldoDespuesEgreso  // ✅ Usar saldo del ITF o del egreso si no hay ITF
          });
        }
      }

      // ════════════════════════════════════════════════════════════
      // PASO 5.0: BUSCAR/ACTUALIZAR DETRACCIÓN PRIMERO (para obtener el ID)
      // ════════════════════════════════════════════════════════════
      let detraccionActualizada = null;
      
      if (cuentaPorPagar.ordenCompraId && data.montoDetraccionIngresado && Number(data.montoDetraccionIngresado) > 0) {
        // Buscar la detracción por ordenCompraId
        const detraccionActual = await tx.detraccion.findUnique({
          where: { ordenCompraId: cuentaPorPagar.ordenCompraId }
        });

        if (detraccionActual) {


          const nuevoImportePagado = Number(detraccionActual.importePagado) + Number(data.montoDetraccionIngresado);
          const nuevoSaldoPendiente = Number(detraccionActual.importeRequerido) - nuevoImportePagado;

 

          // Determinar nuevo estado
          let nuevoEstadoDetraccion = ESTADOS_DETRACCION.PENDIENTE;
          if (nuevoSaldoPendiente <= 0) {
            nuevoEstadoDetraccion = ESTADOS_DETRACCION.VALIDADO; // PAGADO
          } else if (nuevoImportePagado > 0) {
            nuevoEstadoDetraccion = 126; // PARCIAL (ajustar según tu catálogo)
          }


          detraccionActualizada = await tx.detraccion.update({
            where: { id: detraccionActual.id },
            data: {
              importePagado: nuevoImportePagado,
              saldoPendiente: nuevoSaldoPendiente,
              estadoPagoId: nuevoEstadoDetraccion,
              numeroDocumento: data.numeroOperacionBN || data.numeroConstanciaDetraccion || detraccionActual.numeroDocumento,
              fechaEmision: data.fechaPago ? new Date(data.fechaPago) : detraccionActual.fechaEmision
            }
          });
        } else {
          console.warn('⚠️ No se encontró detracción para OrdenCompra ID:', cuentaPorPagar.ordenCompraId);
        }
      }

      // ════════════════════════════════════════════════════════════
      // PASO 5.1: MOVIMIENTO DETRACCIÓN - EGRESO DE MI CUENTA (solo si NO es autodetracción)
      // ════════════════════════════════════════════════════════════
      let movimientoDetraccionEgreso = null;
      let movimientoITFDetraccion = null;
      let movimientoComisionDetraccion = null;
      
      if (!data.esAutodetraccion && detraccionActualizada && data.detraccion) {
        const det = data.detraccion;
        
        // ✅ USAR CAMPOS ESPECÍFICOS DE DETRACCIÓN
        const cuentaBancariaDetraccion = det.cuentaBancariaDetraccionId ? Number(det.cuentaBancariaDetraccionId) : null;
        // La detracción se paga siempre con DEPOSITO EN CUENTA, sin importar el medio del neto
        const medioPagoDetraccion = MEDIO_PAGO_DEPOSITO_EN_CUENTA;
        
        // ✅ CORRECCIÓN: Obtener moneda de la cuenta corriente de detracción
        let monedaDetraccion = Number(data.monedaPagoId);
        if (cuentaBancariaDetraccion) {
          const cuentaCorrienteDetraccion = await tx.cuentaCorriente.findUnique({
            where: { id: cuentaBancariaDetraccion },
            include: { moneda: true }
          });
          monedaDetraccion = cuentaCorrienteDetraccion?.moneda?.id || monedaDetraccion;
        }
        
        const tipoMovimientoDetraccion = det.tipoMovimientoDetraccionId ? Number(det.tipoMovimientoDetraccionId) : TIPOS_MOVIMIENTO.DETRACCION_EGRESO;
        const fechaDepositoDetraccion = det.fechaDeposito ? new Date(det.fechaDeposito) : new Date(data.fechaPago);
        const tipoCambioDetraccion = det.tipoCambioDetraccion ? Number(det.tipoCambioDetraccion) : Number(data.tipoCambio);
        
        movimientoDetraccionEgreso = await tx.movimientoCaja.create({
          data: {
            refOperacionEspecializadaMovCaja: correlativo,
            tipoMovimientoId: tipoMovimientoDetraccion,
            empresaId: Number(data.empresaId),
            entidadComercialId: Number(cuentaPorPagar.proveedorId),
            monto: Number(det.montoDetraccion),
            monedaId: monedaDetraccion,
            medioPagoId: medioPagoDetraccion,
            cuentaCorrienteOrigenId: cuentaBancariaDetraccion,
            fechaOperacionMovCaja: fechaDepositoDetraccion,
            descripcion: `Detracción - ${glosa}`,
            numeroOperacionPagoBancoImpuesto: det.numeroConstancia || det.numeroOperacionDetraccion || null,
            fechaOperacionPagoBancoImpuesto: fechaDepositoDetraccion,
            estadoId: ESTADOS_MOVIMIENTO_CAJA.VALIDADO,
            esGerencial: cuentaPorPagar.esGerencial || false,
            tipoCambio: tipoCambioDetraccion,
            usuarioId: Number(data.usuarioId),
            moduloOrigenMotivoOperacionId: 116,
            origenMotivoOperacionId: pagoCuentaPorPagar.id,
            cuentaPorPagarId: cuentaPorPagar.id,
            detraccionId: detraccionActualizada.id
          }
        });

        // ✅ Variables para rastrear saldos en cascada (DETRACCIÓN)
        let saldoDespuesDetraccion = null;
        let saldoDespuesITFDetraccion = null;

        // ✅ Actualizar saldo de la cuenta bancaria de detracción (EGRESO)
        if (cuentaBancariaDetraccion) {
          const registroSaldo = await actualizarSaldoCuentaCorriente({
            tx,
            cuentaCorrienteId: cuentaBancariaDetraccion,
            empresaId: data.empresaId,
            fecha: pagoCuentaPorPagar.fechaContable,
            ingresos: 0,
            egresos: det.montoDetraccion,
            monedaMovimientoId: monedaDetraccion,
            tipoCambio: tipoCambioDetraccion,
            movimientoCajaId: movimientoDetraccionEgreso.id
          });
          saldoDespuesDetraccion = registroSaldo.saldoActual;
        }
        
        // ✅ CREAR MOVIMIENTO ITF DE DETRACCIÓN (si aplica)
        if (det.itfDetraccion && Number(det.itfDetraccion) > 0) {
          movimientoITFDetraccion = await tx.movimientoCaja.create({
            data: {
              refOperacionEspecializadaMovCaja: correlativo,
              tipoMovimientoId: TIPOS_MOVIMIENTO.ITF,
              empresaId: Number(data.empresaId),
              entidadComercialId: Number(cuentaPorPagar.proveedorId),
              monto: Number(det.itfDetraccion),
              monedaId: monedaDetraccion,
              medioPagoId: medioPagoDetraccion,
              cuentaCorrienteOrigenId: cuentaBancariaDetraccion,
              fechaOperacionMovCaja: fechaDepositoDetraccion,
              descripcion: `ITF Detracción - ${glosa}`,
              estadoId: ESTADOS_MOVIMIENTO_CAJA.VALIDADO,
              esGerencial: cuentaPorPagar.esGerencial || false,
              tipoCambio: tipoCambioDetraccion,
              usuarioId: Number(data.usuarioId),
              moduloOrigenMotivoOperacionId: 116,
              origenMotivoOperacionId: pagoCuentaPorPagar.id,
              cuentaPorPagarId: cuentaPorPagar.id
            }
          });

          // Actualizar saldo (EGRESO por ITF)
          if (cuentaBancariaDetraccion) {
            const registroSaldo = await actualizarSaldoCuentaCorriente({
              tx,
              cuentaCorrienteId: cuentaBancariaDetraccion,
              empresaId: data.empresaId,
              fecha: pagoCuentaPorPagar.fechaContable,
              ingresos: 0,
              egresos: det.itfDetraccion,
              monedaMovimientoId: monedaDetraccion,
              tipoCambio: tipoCambioDetraccion,
              movimientoCajaId: movimientoITFDetraccion.id,
              saldoAnteriorManual: saldoDespuesDetraccion  // ✅ Usar saldo después de detracción
            });
            saldoDespuesITFDetraccion = registroSaldo.saldoActual;
          }
        }
        
        // ✅ CREAR MOVIMIENTO COMISIÓN DE DETRACCIÓN (si aplica)
        if (det.comisionDetraccion && Number(det.comisionDetraccion) > 0) {
          movimientoComisionDetraccion = await tx.movimientoCaja.create({
            data: {
              refOperacionEspecializadaMovCaja: correlativo,
              tipoMovimientoId: TIPOS_MOVIMIENTO.COMISION_BANCARIA,
              empresaId: Number(data.empresaId),
              entidadComercialId: Number(cuentaPorPagar.proveedorId),
              monto: Number(det.comisionDetraccion),
              monedaId: monedaDetraccion,
              medioPagoId: medioPagoDetraccion,
              cuentaCorrienteOrigenId: cuentaBancariaDetraccion,
              fechaOperacionMovCaja: fechaDepositoDetraccion,
              descripcion: `Comisión Bancaria Detracción - ${glosa}`,
              estadoId: ESTADOS_MOVIMIENTO_CAJA.VALIDADO,
              esGerencial: cuentaPorPagar.esGerencial || false,
              tipoCambio: tipoCambioDetraccion,
              usuarioId: Number(data.usuarioId),
              moduloOrigenMotivoOperacionId: 116,
              origenMotivoOperacionId: pagoCuentaPorPagar.id,
              cuentaPorPagarId: cuentaPorPagar.id
            }
          });

          // Actualizar saldo (EGRESO por Comisión)
          if (cuentaBancariaDetraccion) {
            await actualizarSaldoCuentaCorriente({
              tx,
              cuentaCorrienteId: cuentaBancariaDetraccion,
              empresaId: data.empresaId,
              fecha: pagoCuentaPorPagar.fechaContable,
              ingresos: 0,
              egresos: det.comisionDetraccion,
              monedaMovimientoId: monedaDetraccion,
              tipoCambio: tipoCambioDetraccion,
              movimientoCajaId: movimientoComisionDetraccion.id,
              saldoAnteriorManual: saldoDespuesITFDetraccion || saldoDespuesDetraccion  // ✅ Usar saldo del ITF o detracción
            });
          }
        }
      }

      // ════════════════════════════════════════════════════════════
      // PASO 5.2: AUTODETRACCIÓN - DOS MOVIMIENTOS SEPARADOS (si aplica)
      // ════════════════════════════════════════════════════════════
      // ✅ PROFESIONAL: 1 MovimientoCaja = 1 AsientoContable
      // Una transferencia necesita 2 movimientos (egreso + ingreso)
      let movimientoAutodetraccionEgreso = null;
      let movimientoAutodetraccionIngreso = null;

      if (data.esAutodetraccion && detraccionActualizada) {
        const cuentaOrigenAutodet = data.cuentaBancariaOrigenAutodetraccion 
          ? Number(data.cuentaBancariaOrigenAutodetraccion)
          : (data.cuentaBancariaId ? Number(data.cuentaBancariaId) : null);

        // ✅ MOVIMIENTO 1: EGRESO de la cuenta empresa
        if (cuentaOrigenAutodet) {
          movimientoAutodetraccionEgreso = await tx.movimientoCaja.create({
            data: {
              refOperacionEspecializadaMovCaja: correlativo,
              tipoMovimientoId: TIPOS_MOVIMIENTO.DETRACCION_SALIDA,  // ✅ Tipo 165 (SUNAT - igual que egreso)
              empresaId: Number(data.empresaId),
              entidadComercialId: Number(cuentaPorPagar.proveedorId),
              monto: Number(data.montoDetraccionIngresado),
              monedaId: Number(data.monedaPagoId),
              medioPagoId: Number(data.medioPagoId),
              cuentaCorrienteOrigenId: cuentaOrigenAutodet,
              cuentaCorrienteDestinoId: null,
              fechaOperacionMovCaja: new Date(data.fechaPago),
              descripcion: `Autodetracción Egreso - ${glosa}`,  // ✅ Descripción clara para diferenciarlo
              numeroOperacionPagoBancoImpuesto: data.numeroConstanciaDetraccion || data.numeroOperacionBN || null,
              fechaOperacionPagoBancoImpuesto: data.fechaPago ? new Date(data.fechaPago) : null,
              estadoId: ESTADOS_MOVIMIENTO_CAJA.VALIDADO,
              esGerencial: cuentaPorPagar.esGerencial || false,
              tipoCambio: Number(data.tipoCambio),
              usuarioId: Number(data.usuarioId),
              moduloOrigenMotivoOperacionId: 116,
              origenMotivoOperacionId: pagoCuentaPorPagar.id,
              cuentaPorPagarId: cuentaPorPagar.id,
              detraccionId: detraccionActualizada.id
            }
          });

          // Actualizar saldo cuenta ORIGEN (EGRESO)

          await actualizarSaldoCuentaCorriente({
            tx,
            cuentaCorrienteId: cuentaOrigenAutodet,
            empresaId: data.empresaId,
            fecha: pagoCuentaPorPagar.fechaContable,
            ingresos: 0,
            egresos: data.montoDetraccionIngresado,
            monedaMovimientoId: 1, // Autodetracción siempre en soles
            tipoCambio: Number(data.tipoCambio), // TC de la operación (el saldo convierte solo si la cuenta no está en soles)
            movimientoCajaId: movimientoAutodetraccionEgreso.id
          });
        }

        // ✅ MOVIMIENTO 2: EGRESO a Banco Nación
        if (cuentaBN) {
          // Va en su propia variable: antes pisaba la del egreso y el asiento del egreso (el que cancela la deuda) nunca se generaba
          movimientoAutodetraccionIngreso = await tx.movimientoCaja.create({
            data: {
              refOperacionEspecializadaMovCaja: correlativo,
              tipoMovimientoId: TIPOS_MOVIMIENTO.DETRACCION_EGRESO,
              empresaId: Number(data.empresaId),
              entidadComercialId: Number(cuentaPorPagar.proveedorId),
              monto: Number(data.montoDetraccionIngresado),
              monedaId: Number(data.monedaPagoId),
              medioPagoId: Number(data.medioPagoId),
              cuentaCorrienteOrigenId: null,
              cuentaCorrienteDestinoId: cuentaBN,
              fechaOperacionMovCaja: new Date(data.fechaPago),
              descripcion: `Autodetracción (Egreso BN) - ${glosa}`,
              numeroOperacionPagoBancoImpuesto: data.numeroConstanciaDetraccion || data.numeroOperacionBN || null,
              fechaOperacionPagoBancoImpuesto: data.fechaPago ? new Date(data.fechaPago) : null,
              estadoId: ESTADOS_MOVIMIENTO_CAJA.VALIDADO,
              esGerencial: cuentaPorPagar.esGerencial || false,
              tipoCambio: Number(data.tipoCambio),
              usuarioId: Number(data.usuarioId),
              moduloOrigenMotivoOperacionId: 116,
              origenMotivoOperacionId: pagoCuentaPorPagar.id,
              cuentaPorPagarId: cuentaPorPagar.id,
              detraccionId: detraccionActualizada.id
            }
          });

          // Actualizar saldo cuenta DESTINO (INGRESO BN)
          await actualizarSaldoCuentaCorriente({
            tx,
            cuentaCorrienteId: cuentaBN,
            empresaId: data.empresaId,
            fecha: pagoCuentaPorPagar.fechaContable,
            ingresos: data.montoDetraccionIngresado,
            egresos: 0,
            monedaMovimientoId: 1, // Autodetracción siempre en soles
            tipoCambio: Number(data.tipoCambio), // TC de la operación (el saldo convierte solo si la cuenta no está en soles)
            movimientoCajaId: movimientoAutodetraccionIngreso.id
          });
        }
      }

      // ════════════════════════════════════════════════════════════
      // PASO 6: CREAR DETRACCIÓN (si aplica) - LEGACY - DESHABILITADO
      // ════════════════════════════════════════════════════════════
      // NOTA: Este código legacy ya no se usa porque las detracciones
      // se generan automáticamente al crear la PreFactura/CxC.
      // El PASO 5.0 actualiza la detracción existente en lugar de crear una nueva.
      // Código legacy comentado - no crear nuevas detracciones aquí

      // ════════════════════════════════════════════════════════════
      // PASO 7 y 8: RETENCIÓN Y PERCEPCIÓN (patrón de la detracción)
      // El documento ya existe (se genera con la Orden de Compra): se actualiza su importe pagado,
      // saldo, estado y datos del comprobante, igual que la detracción. No se crean documentos nuevos.
      // ════════════════════════════════════════════════════════════
      const { retencion, percepcion } = await registrarRetencionPercepcionDelPago({
        tx,
        data,
        origen: 'COMPRA',
        documentoId: cuentaPorPagar.ordenCompraId,
        monedaDeudaId: cuentaPorPagar.monedaId
      });

      // ════════════════════════════════════════════════════════════
      // PASO 9: ACTUALIZAR PAGO CON REFERENCIAS
      // ════════════════════════════════════════════════════════════
      const pagoCuentaPorPagarActualizado = await tx.pagoCuentaPorPagar.update({
        where: { id: pagoCuentaPorPagar.id },
        data: {
          movimientoCajaId: movimientoEgreso.id,
          detraccionId: detraccionActualizada ? detraccionActualizada.id : null  // ✅ Vincula con Detraccion
        },
        include: {
          cuentaPorPagar: {
            include: {
              proveedor: true,
              empresa: true,
              moneda: true
            }
          },
          empresa: true,
          monedaPago: true,
          monedaDeuda: true,
          medioPago: true,
          banco: true,
          cuentaBancaria: {
            include: {
              banco: true,
              moneda: true
            }
          },
          periodoContable: true,
          movimientoCaja: true,
          detraccion: true
        }
      });


      // ════════════════════════════════════════════════════════════
      // PASO 10: GENERAR ASIENTOS CONTABLES PARA TODOS LOS MOVIMIENTOS
      // ════════════════════════════════════════════════════════════
      
      const movimientosParaAsientos = [
        movimientoEgreso,
        movimientoITF,
        movimientoComision,
        movimientoDetraccionEgreso,
        movimientoITFDetraccion,          // ✅ ITF de detracción
        movimientoComisionDetraccion,     // ✅ Comisión de detracción
        movimientoAutodetraccionEgreso,   // ✅ Egreso de cuenta empresa
        movimientoAutodetraccionIngreso   // ✅ Ingreso a Banco Nación
      ].filter(m => m !== null && Number(m.monto) > 0);



      let asientosGenerados = [];
      if (movimientosParaAsientos.length > 0) {
        try {
          asientosGenerados = await generarAsientosContablesPagoCxC(
            pagoCuentaPorPagar,
            movimientosParaAsientos,
            periodoContable,
            data.empresaId,
            data.creadoPor,
            tx
          );
 
          // ✅ ACTUALIZAR CAMPO asientosGenerados EN CADA MOVIMIENTO
          if (asientosGenerados && asientosGenerados.length > 0) {
            
            for (const movimiento of movimientosParaAsientos) {
              await tx.movimientoCaja.update({
                where: { id: movimiento.id },
                data: { asientosGenerados: true }
              });
            }
          }
          
        } catch (error) {
          
          // No fallar la transacción por error en asientos
        }
      } 

      // ════════════════════════════════════════════════════════════
      // PASO 11: ACTUALIZAR SALDO DE CUENTA POR COBRAR
      // ════════════════════════════════════════════════════════════

      // Reclasificación del IGV por acreditar (167301 -> 40111) cuando la detracción queda totalmente depositada.
      // No tumba el pago: si algo impide reclasificar, el usuario recibe un aviso específico.
      let avisosIgvDetraccion = [];
      try {
        const reclasificacion = await reclasificarIgvPorDetraccion({
          tx,
          cuentaPorPagar,
          detraccion: detraccionActualizada,
          movimientoDetraccion: movimientoDetraccionEgreso || movimientoAutodetraccionIngreso,
          empresaId: data.empresaId,
          creadoPor: data.creadoPor,
        });
        avisosIgvDetraccion = reclasificacion.avisos;
      } catch (errorReclasificacion) {
        avisosIgvDetraccion = [`No se pudo reclasificar el IGV por acreditar a crédito fiscal: ${errorReclasificacion.message}`];
      }

      const pagosRealizados = await tx.pagoCuentaPorPagar.findMany({
        where: { cuentaPorPagarId: Number(data.cuentaPorPagarId) }
      });

      const totalPagado = pagosRealizados.reduce(
        (sum, pago) => sum + Number(pago.montoAplicadoDeuda || 0),
        0
      );

      const saldoPendiente = Number(cuentaPorPagar.montoTotal) - totalPagado;

      let nuevoEstado = ESTADOS_CXP.PENDIENTE;
      if (saldoPendiente <= 0) {
        nuevoEstado = ESTADOS_CXP.PAGADO;
      } else if (totalPagado > 0 && saldoPendiente > 0) {
        nuevoEstado = ESTADOS_CXP.PAGO_PARCIAL;
      } else if (new Date(cuentaPorPagar.fechaVencimiento) < new Date() && saldoPendiente > 0) {
        nuevoEstado = ESTADOS_CXP.VENCIDO;
      }

      await tx.cuentaPorPagar.update({
        where: { id: Number(data.cuentaPorPagarId) },
        data: {
          montoPagado: totalPagado,
          saldoPendiente: saldoPendiente,
          estadoId: nuevoEstado
        }
      });

      // ════════════════════════════════════════════════════════════
      // PASO 12: PREPARAR RESPUESTA
      // ════════════════════════════════════════════════════════════
      // ✅ ENFOQUE ESTÁNDAR: Obtener TODOS los saldos de TODOS los movimientos en UNA consulta
      const saldosCuentaCorriente = [];
      
      // Recopilar IDs de todos los movimientos creados
      const todosLosMovimientos = [
        movimientoEgreso,
        movimientoITF,
        movimientoComision,
        movimientoDetraccionEgreso,
        movimientoITFDetraccion,          // ✅ AGREGADO
        movimientoComisionDetraccion,     // ✅ AGREGADO
        movimientoAutodetraccionEgreso,   // ✅ Egreso de cuenta empresa
        movimientoAutodetraccionIngreso   // ✅ CORREGIDO: Ingreso a Banco Nación
      ].filter(Boolean);

      if (todosLosMovimientos.length > 0) {
        // ✅ UNA SOLA CONSULTA para obtener TODOS los saldos
        const todosSaldos = await tx.saldoCuentaCorriente.findMany({
          where: {
            movimientoCajaId: {
              in: todosLosMovimientos.map(m => m.id)
            }
          },
          orderBy: { fecha: 'asc' }
        });


        // Mapear cada saldo a su tipo de movimiento
        todosSaldos.forEach((saldo) => {
          let tipo = 'Desconocido';
          
          if (saldo.movimientoCajaId === movimientoEgreso.id) {
            tipo = 'Egreso';
          } else if (movimientoITF && saldo.movimientoCajaId === movimientoITF.id) {
            tipo = 'ITF';
          } else if (movimientoComision && saldo.movimientoCajaId === movimientoComision.id) {
            tipo = 'Comisión';
          } else if (movimientoDetraccionEgreso && saldo.movimientoCajaId === movimientoDetraccionEgreso.id) {
            tipo = 'Detracción';
          } else if (movimientoITFDetraccion && saldo.movimientoCajaId === movimientoITFDetraccion.id) {
            tipo = 'ITF Detracción';
          } else if (movimientoComisionDetraccion && saldo.movimientoCajaId === movimientoComisionDetraccion.id) {
            tipo = 'Comisión Detracción';
          } else if (movimientoAutodetraccionEgreso && saldo.movimientoCajaId === movimientoAutodetraccionEgreso.id) {
            tipo = 'Autodetracción (Egreso)';
          } else if (movimientoAutodetraccionIngreso && saldo.movimientoCajaId === movimientoAutodetraccionIngreso.id) {
            tipo = 'Autodetracción (Ingreso)';
          }

          saldosCuentaCorriente.push({
            tipo,
            saldoAnterior: Number(saldo.saldoAnterior),
            ingresos: Number(saldo.ingresos),
            egresos: Number(saldo.egresos),
            saldoActual: Number(saldo.saldoActual)
          });
        });
      }

      return {
        success: true,
        correlativo: correlativo,
        pagoCuentaPorPagar: pagoCuentaPorPagarActualizado,
        movimientos: {
          egreso: movimientoEgreso,
          itf: movimientoITF,
          comision: movimientoComision,
          detraccionEgreso: movimientoDetraccionEgreso,
          itfDetraccion: movimientoITFDetraccion,                  // ✅ AGREGADO
          comisionDetraccion: movimientoComisionDetraccion,        // ✅ AGREGADO
          autodetraccionEgreso: movimientoAutodetraccionEgreso,    // ✅ Egreso cuenta empresa
          autodetraccionIngreso: movimientoAutodetraccionIngreso   // ✅ CORREGIDO: Ingreso Banco Nación
        },
        conceptosSunat: {
          detraccion: detraccionActualizada, // ← Usar la detracción actualizada en lugar de la legacy
          retencion: retencion,
          percepcion: percepcion
        },
        asientosContables: asientosGenerados || [],
        avisosIgvDetraccion,
        saldosCuentaCorriente: saldosCuentaCorriente,  // ← AGREGADO
        resumen: {
          // ✅ CALCULADO DINÁMICAMENTE DESDE MOVIMIENTOS CREADOS
          montoBruto: Number(movimientoEgreso.monto),
          montoITF: movimientoITF ? Number(movimientoITF.monto) : 0,
          montoComision: movimientoComision ? Number(movimientoComision.monto) : 0,
          montoDetraccion: movimientoAutodetraccionEgreso ? Number(movimientoAutodetraccionEgreso.monto) : 0,
          totalDebitado: Number(movimientoEgreso.monto) +
            (movimientoITF ? Number(movimientoITF.monto) : 0) +
            (movimientoComision ? Number(movimientoComision.monto) : 0),
          montoAplicadoDeuda: Number(data.montoAplicadoDeuda),
          saldoPendiente: saldoPendiente
        }
      };
    });

    // ════════════════════════════════════════════════════════════
    // RECARGAR MOVIMIENTOS CON RELACIONES COMPLETAS
    // (Después de la transacción para evitar problemas de aislamiento)
    // ════════════════════════════════════════════════════════════
    const includeMovimiento = {
      tipoMovimiento: true,
      moneda: true,
      medioPago: true,
      estadoMovimientoCaja: true,
      cuentaCorrienteOrigen: {
        include: {
          banco: true,
          moneda: true,
          tipoCuentaCorriente: true  // ✅ AGREGADO
        }
      },
      cuentaCorrienteDestino: {
        include: {
          banco: true,
          moneda: true,
          tipoCuentaCorriente: true  // ✅ AGREGADO
        }
      }
    };

    // Recargar movimientos con relaciones


    if (resultado.movimientos.egreso) {
      const movimientoRecargado = await prisma.movimientoCaja.findUnique({
        where: { id: resultado.movimientos.egreso.id },
        include: includeMovimiento
      });
 
      resultado.movimientos.egreso = movimientoRecargado;

    }

    if (resultado.movimientos.itf) {
      resultado.movimientos.itf = await prisma.movimientoCaja.findUnique({
        where: { id: resultado.movimientos.itf.id },
        include: includeMovimiento
      });
    }

    if (resultado.movimientos.comision) {
      resultado.movimientos.comision = await prisma.movimientoCaja.findUnique({
        where: { id: resultado.movimientos.comision.id },
        include: includeMovimiento
      });
    }

    if (resultado.movimientos.detraccionEgreso) {
      resultado.movimientos.detraccionEgreso = await prisma.movimientoCaja.findUnique({
        where: { id: resultado.movimientos.detraccionEgreso.id },
        include: includeMovimiento
      });
    }

    if (resultado.movimientos.itfDetraccion) {
      resultado.movimientos.itfDetraccion = await prisma.movimientoCaja.findUnique({
        where: { id: resultado.movimientos.itfDetraccion.id },
        include: includeMovimiento
      });
    }

    if (resultado.movimientos.comisionDetraccion) {
      resultado.movimientos.comisionDetraccion = await prisma.movimientoCaja.findUnique({
        where: { id: resultado.movimientos.comisionDetraccion.id },
        include: includeMovimiento
      });
    }

    if (resultado.movimientos.autodetraccionEgreso) {
      resultado.movimientos.autodetraccionEgreso = await prisma.movimientoCaja.findUnique({
        where: { id: resultado.movimientos.autodetraccionEgreso.id },
        include: includeMovimiento
      });
    }

    if (resultado.movimientos.autodetraccionIngreso) {
      resultado.movimientos.autodetraccionIngreso = await prisma.movimientoCaja.findUnique({
        where: { id: resultado.movimientos.autodetraccionIngreso.id },
        include: includeMovimiento
      });
    }

    // ════════════════════════════════════════════════════════════
    // GENERAR VOUCHERS CONTABLES PARA CADA MOVIMIENTO
    // ════════════════════════════════════════════════════════════

    
    // Esperar un momento para que Prisma actualice las relaciones inversas
    await new Promise(resolve => setTimeout(resolve, 500));
    
    const movimientosConAsientos = [
      resultado.movimientos.egreso,
      resultado.movimientos.itf,
      resultado.movimientos.comision,
      resultado.movimientos.detraccionEgreso,
      resultado.movimientos.itfDetraccion,           // ✅ AGREGADO
      resultado.movimientos.comisionDetraccion,      // ✅ AGREGADO
      resultado.movimientos.autodetraccionEgreso,    // ✅ Egreso cuenta empresa
      resultado.movimientos.autodetraccionIngreso    // ✅ CORREGIDO: Ingreso Banco Nación
    ].filter(m => m !== null && m !== undefined);

 

    // Generar vouchers contables en paralelo
    const vouchersPromises = movimientosConAsientos.map(async (movimiento) => {
      try {
        const urlVoucher = await generarYGuardarVoucherContable(movimiento.id);
        return {
          movimientoId: movimiento.id,
          urlVoucher,
          success: urlVoucher !== null
        };
      } catch (error) {
        console.error(`❌ Error generando voucher para movimiento ${movimiento.id}:`, error);
        return {
          movimientoId: movimiento.id,
          urlVoucher: null,
          success: false,
          error: error.message
        };
      }
    });

    const vouchersResultados = await Promise.all(vouchersPromises);

    
    const exitosos = vouchersResultados.filter(v => v.success).length;
    const fallidos = vouchersResultados.filter(v => !v.success).length;
    

    // ════════════════════════════════════════════════════════════
    // RESUMEN FINAL DEL PROCESO
    // ════════════════════════════════════════════════════════════
     
    return resultado;

  } catch (err) {
    // console.error('❌ Error en procesarPagoEspecializado:', err);

    if (err instanceof ValidationError || err instanceof NotFoundError) {
      throw err;
    }

    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos al procesar pago', err.message);
    }

    throw err;
  }
};

// ════════════════════════════════════════════════════════════
// FUNCIONES: PAGO DE SOLO LA DETRACCIÓN
// ════════════════════════════════════════════════════════════

/**
 * La detracción se paga siempre con DEPOSITO EN CUENTA (id 2) y, por defecto, en soles (id 1).
 * Pago de solo la detracción: el neto ya se pagó (o se paga aparte), son operaciones independientes.
 */
const MEDIO_PAGO_DEPOSITO_EN_CUENTA = 2;
const MONEDA_PEN = 1;

const esPagoSoloDetraccion = (data) =>
  !(Number(data.montoPagado) > 0) &&
  Number(data.montoDetraccionIngresado) > 0 &&
  !data.esAutodetraccion;

/**
 * Registra únicamente el pago de la detracción de una cuenta por pagar:
 * pago (montoPagado 0), egreso de la cuenta elegida, ITF/comisión de la detracción (si hay),
 * actualización de la detracción, asientos y recálculo de la cuenta por pagar.
 */
const ejecutarPagoSoloDetraccion = async (tx, data) => {
  const TIPOS_MOVIMIENTO = await cargarTiposMovimiento(tx, true);
  const redondear2 = (valor) => Math.round(Number(valor) * 100) / 100;
  const det = data.detraccion || {};

  data = {
    ...data,
    medioPagoId: MEDIO_PAGO_DEPOSITO_EN_CUENTA,
    monedaPagoId: data.monedaPagoId || MONEDA_PEN
  };

  // ── Validaciones de entrada ──
  const camposRequeridos = ['cuentaPorPagarId', 'empresaId', 'fechaPago', 'tipoCambio', 'usuarioId'];
  const camposFaltantes = camposRequeridos.filter((campo) => !data[campo]);
  if (camposFaltantes.length > 0) {
    throw new ValidationError(`Faltan campos obligatorios: ${camposFaltantes.join(', ')}`);
  }
  if (Number(data.tipoCambio) <= 0) {
    throw new ValidationError('El tipo de cambio debe ser mayor a cero.');
  }
  if (!det.cuentaBancariaDetraccionId) {
    throw new ValidationError('Debe seleccionar la cuenta bancaria desde la que se paga la detracción.');
  }
  const numeroConstancia = det.numeroConstancia || data.numeroConstanciaDetraccion;
  if (!numeroConstancia) {
    throw new ValidationError('Debe ingresar el número de constancia de detracción.');
  }
  if (data.aplicaRetencion || data.aplicaPercepcion) {
    throw new ValidationError('El pago de solo la detracción no admite retención ni percepción.');
  }

  // ── Cuenta por pagar y detracción ──
  const cuentaPorPagar = await tx.cuentaPorPagar.findUnique({
    where: { id: Number(data.cuentaPorPagarId) },
    include: {
      proveedor: { include: { tipoDocumento: true } },
      empresa: true,
      moneda: true,
      estado: true,
      ordenCompra: { include: { tipoDocumento: true } }
    }
  });
  if (!cuentaPorPagar) {
    throw new NotFoundError('Cuenta por pagar no encontrada.');
  }
  if (Number(cuentaPorPagar.empresaId) !== Number(data.empresaId)) {
    throw new ValidationError('La cuenta por pagar no pertenece a la empresa indicada.');
  }
  if (cuentaPorPagar.estadoId === ESTADOS_CXP.ANULADO) {
    throw new ValidationError('No se puede pagar una cuenta por pagar anulada.');
  }
  if (cuentaPorPagar.estadoId === ESTADOS_CXP.CANJEADO) {
    throw new ValidationError('No se puede pagar una cuenta por pagar canjeada.');
  }
  if (Number(cuentaPorPagar.saldoPendiente) <= 0) {
    throw new ValidationError('La cuenta por pagar ya está completamente pagada.');
  }
  if (!cuentaPorPagar.ordenCompraId) {
    throw new ValidationError('El documento no tiene detracción asociada.');
  }

  const detraccionActual = await tx.detraccion.findUnique({
    where: { ordenCompraId: cuentaPorPagar.ordenCompraId }
  });
  if (!detraccionActual) {
    throw new ValidationError('No se encontró la detracción del documento.');
  }
  if (Number(detraccionActual.saldoPendiente) <= 0) {
    throw new ValidationError('La detracción de este documento ya está cancelada.');
  }

  const montoDetraccion = redondear2(data.montoDetraccionIngresado);
  if (montoDetraccion > redondear2(detraccionActual.saldoPendiente)) {
    throw new ValidationError(
      `El monto de la detracción (${montoDetraccion}) supera su saldo pendiente (${redondear2(detraccionActual.saldoPendiente)}).`
    );
  }

  // ── Cuenta bancaria de la detracción (origen del egreso) y su moneda ──
  const cuentaBancariaDetraccion = Number(det.cuentaBancariaDetraccionId);
  const cuentaCorrienteDetraccion = await tx.cuentaCorriente.findUnique({
    where: { id: cuentaBancariaDetraccion },
    include: { moneda: true }
  });
  if (!cuentaCorrienteDetraccion) {
    throw new NotFoundError('Cuenta corriente de la detracción no encontrada.');
  }
  if (Number(cuentaCorrienteDetraccion.empresaId) !== Number(data.empresaId)) {
    throw new ValidationError('La cuenta corriente de la detracción no pertenece a la empresa.');
  }
  const monedaDetraccion = Number(cuentaCorrienteDetraccion.monedaId);
  const tipoCambioDetraccion = det.tipoCambioDetraccion ? Number(det.tipoCambioDetraccion) : Number(data.tipoCambio);
  if (!(tipoCambioDetraccion > 0)) {
    throw new ValidationError('El tipo de cambio de la detracción debe ser mayor a cero.');
  }

  // ── Monto aplicado a la deuda (en la moneda de la cuenta por pagar) ──
  const codigoDeuda = cuentaPorPagar.moneda?.codigoSunat;
  const codigoDetraccion = cuentaCorrienteDetraccion.moneda?.codigoSunat;
  let montoAplicadoDeuda = montoDetraccion;
  if (codigoDeuda !== codigoDetraccion) {
    if (codigoDetraccion === 'PEN' && codigoDeuda === 'USD') {
      montoAplicadoDeuda = redondear2(montoDetraccion / tipoCambioDetraccion);
    } else if (codigoDetraccion === 'USD' && codigoDeuda === 'PEN') {
      montoAplicadoDeuda = redondear2(montoDetraccion * tipoCambioDetraccion);
    } else {
      throw new ValidationError('La moneda de la cuenta de la detracción no es compatible con la moneda del documento.');
    }
  }
  if (montoAplicadoDeuda > redondear2(cuentaPorPagar.saldoPendiente)) {
    throw new ValidationError(
      `El monto de la detracción (${montoAplicadoDeuda}) supera el saldo pendiente del documento (${redondear2(cuentaPorPagar.saldoPendiente)}).`
    );
  }

  const monedaPago = await tx.moneda.findUnique({ where: { id: Number(data.monedaPagoId) } });
  if (!monedaPago) {
    throw new NotFoundError('Moneda de pago no encontrada.');
  }

  // ── Glosa ──
  const formatearFecha = (fecha) => {
    const f = new Date(fecha);
    return `${String(f.getDate()).padStart(2, '0')}/${String(f.getMonth() + 1).padStart(2, '0')}/${f.getFullYear()}`;
  };
  const proveedor = cuentaPorPagar.proveedor;
  const glosa =
    `Cancelación de Detracción de Dcmto: ${cuentaPorPagar.numeroPreFactura || ''} ${formatearFecha(cuentaPorPagar.fechaEmision)} ` +
    `Proveedor: ${proveedor?.tipoDocumento?.codigo || ''} ${proveedor?.numeroDocumento || ''} ${proveedor?.razonSocial || ''} ` +
    `Detracción: ${cuentaCorrienteDetraccion.moneda?.simbolo || monedaPago.simbolo || ''} ${montoDetraccion.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ` +
    `${formatearFecha(data.fechaPago)} T/C: ${tipoCambioDetraccion.toFixed(4)}`;

  // ── Correlativo y período contable ──
  const correlativo = await correlativoService.generarCorrelativo(data.empresaId, tx);
  const fechaContable = new Date(data.fechaPago);
  const periodoContable = await periodoContableService.obtenerPeriodoPorFecha(
    Number(data.empresaId),
    fechaContable
  );
  const fechaDepositoDetraccion = det.fechaDeposito ? new Date(det.fechaDeposito) : new Date(data.fechaPago);
  const numeroOperacionDetraccion = det.numeroOperacionDetraccion || data.numeroOperacionBN || numeroConstancia;

  // ── Pago de la cuenta por pagar (el monto de la detracción se aplica a la deuda) ──
  const pagoCuentaPorPagar = await tx.pagoCuentaPorPagar.create({
    data: {
      cuentaPorPagarId: Number(data.cuentaPorPagarId),
      empresaId: Number(data.empresaId),
      fechaPago: new Date(data.fechaPago),
      montoPagado: 0,
      monedaPagoId: monedaDetraccion,
      tipoCambio: tipoCambioDetraccion,
      montoAplicadoDeuda: montoAplicadoDeuda,
      monedaDeudaId: Number(cuentaPorPagar.monedaId),
      tieneDetraccion: true,
      montoDetraccion: montoDetraccion,
      porcentajeDetraccion: det.tasaDetraccion ? Number(det.tasaDetraccion) : null,
      numeroConstanciaDetraccion: numeroConstancia,
      fechaDetraccion: fechaDepositoDetraccion,
      tieneRetencion: false,
      montoRetencion: 0,
      tienePercepcion: false,
      montoPercepcion: 0,
      medioPagoId: MEDIO_PAGO_DEPOSITO_EN_CUENTA,
      numeroOperacion: numeroOperacionDetraccion,
      bancoId: null,
      cuentaBancariaId: null,
      movimientoCajaId: null,
      observaciones: data.observaciones || null,
      fechaContable: fechaContable,
      periodoContableId: Number(periodoContable.id),
      refOperacionEspecializadaMovCaja: correlativo,
      detraccionId: null,
      creadoPor: data.creadoPor || null
    }
  });

  // ── Detracción: importe pagado, saldo y estado ──
  const nuevoImportePagado = redondear2(Number(detraccionActual.importePagado) + montoDetraccion);
  const nuevoSaldoDetraccion = redondear2(Number(detraccionActual.importeRequerido) - nuevoImportePagado);
  let nuevoEstadoDetraccion = ESTADOS_DETRACCION.PENDIENTE;
  if (nuevoSaldoDetraccion <= 0) {
    nuevoEstadoDetraccion = ESTADOS_DETRACCION.VALIDADO; // PAGADO
  } else if (nuevoImportePagado > 0) {
    nuevoEstadoDetraccion = 126; // PARCIAL (igual que el flujo normal)
  }
  const detraccionActualizada = await tx.detraccion.update({
    where: { id: detraccionActual.id },
    data: {
      importePagado: nuevoImportePagado,
      saldoPendiente: nuevoSaldoDetraccion,
      estadoPagoId: nuevoEstadoDetraccion,
      numeroDocumento: numeroOperacionDetraccion || detraccionActual.numeroDocumento,
      fechaEmision: new Date(data.fechaPago)
    }
  });

  // ── Movimiento de egreso de la detracción (siempre DEPOSITO EN CUENTA) ──
  const tipoMovimientoDetraccion = det.tipoMovimientoDetraccionId
    ? Number(det.tipoMovimientoDetraccionId)
    : TIPOS_MOVIMIENTO.DETRACCION_EGRESO;
  const datosBaseMovimiento = {
    refOperacionEspecializadaMovCaja: correlativo,
    empresaId: Number(data.empresaId),
    entidadComercialId: Number(cuentaPorPagar.proveedorId),
    monedaId: monedaDetraccion,
    medioPagoId: MEDIO_PAGO_DEPOSITO_EN_CUENTA,
    cuentaCorrienteOrigenId: cuentaBancariaDetraccion,
    fechaOperacionMovCaja: fechaDepositoDetraccion,
    estadoId: ESTADOS_MOVIMIENTO_CAJA.VALIDADO,
    esGerencial: cuentaPorPagar.esGerencial || false,
    tipoCambio: tipoCambioDetraccion,
    usuarioId: Number(data.usuarioId),
    moduloOrigenMotivoOperacionId: 116,
    origenMotivoOperacionId: pagoCuentaPorPagar.id,
    cuentaPorPagarId: cuentaPorPagar.id
  };

  const movimientoDetraccionEgreso = await tx.movimientoCaja.create({
    data: {
      ...datosBaseMovimiento,
      tipoMovimientoId: tipoMovimientoDetraccion,
      monto: montoDetraccion,
      descripcion: `Detracción - ${glosa}`,
      numeroOperacionPagoBancoImpuesto: numeroConstancia || det.numeroOperacionDetraccion || null,
      fechaOperacionPagoBancoImpuesto: fechaDepositoDetraccion,
      detraccionId: detraccionActualizada.id
    }
  });

  const registroSaldoDetraccion = await actualizarSaldoCuentaCorriente({
    tx,
    cuentaCorrienteId: cuentaBancariaDetraccion,
    empresaId: data.empresaId,
    fecha: pagoCuentaPorPagar.fechaContable,
    ingresos: 0,
    egresos: montoDetraccion,
    monedaMovimientoId: monedaDetraccion,
    tipoCambio: tipoCambioDetraccion,
    movimientoCajaId: movimientoDetraccionEgreso.id
  });
  let saldoAnterior = registroSaldoDetraccion.saldoActual;

  // ── ITF y comisión de la detracción (opcionales) ──
  let movimientoITFDetraccion = null;
  if (det.itfDetraccion && Number(det.itfDetraccion) > 0) {
    movimientoITFDetraccion = await tx.movimientoCaja.create({
      data: {
        ...datosBaseMovimiento,
        tipoMovimientoId: TIPOS_MOVIMIENTO.ITF,
        monto: Number(det.itfDetraccion),
        descripcion: `ITF Detracción - ${glosa}`
      }
    });
    const registro = await actualizarSaldoCuentaCorriente({
      tx,
      cuentaCorrienteId: cuentaBancariaDetraccion,
      empresaId: data.empresaId,
      fecha: pagoCuentaPorPagar.fechaContable,
      ingresos: 0,
      egresos: det.itfDetraccion,
      monedaMovimientoId: monedaDetraccion,
      tipoCambio: tipoCambioDetraccion,
      movimientoCajaId: movimientoITFDetraccion.id,
      saldoAnteriorManual: saldoAnterior
    });
    saldoAnterior = registro.saldoActual;
  }

  let movimientoComisionDetraccion = null;
  if (det.comisionDetraccion && Number(det.comisionDetraccion) > 0) {
    movimientoComisionDetraccion = await tx.movimientoCaja.create({
      data: {
        ...datosBaseMovimiento,
        tipoMovimientoId: TIPOS_MOVIMIENTO.COMISION_BANCARIA,
        monto: Number(det.comisionDetraccion),
        descripcion: `Comisión Bancaria Detracción - ${glosa}`
      }
    });
    await actualizarSaldoCuentaCorriente({
      tx,
      cuentaCorrienteId: cuentaBancariaDetraccion,
      empresaId: data.empresaId,
      fecha: pagoCuentaPorPagar.fechaContable,
      ingresos: 0,
      egresos: det.comisionDetraccion,
      monedaMovimientoId: monedaDetraccion,
      tipoCambio: tipoCambioDetraccion,
      movimientoCajaId: movimientoComisionDetraccion.id,
      saldoAnteriorManual: saldoAnterior
    });
  }

  // ── Vincular el pago con su movimiento y su detracción ──
  const pagoCuentaPorPagarActualizado = await tx.pagoCuentaPorPagar.update({
    where: { id: pagoCuentaPorPagar.id },
    data: {
      movimientoCajaId: movimientoDetraccionEgreso.id,
      detraccionId: detraccionActualizada.id
    },
    include: {
      cuentaPorPagar: { include: { proveedor: true, empresa: true, moneda: true } },
      empresa: true,
      monedaPago: true,
      monedaDeuda: true,
      medioPago: true,
      banco: true,
      cuentaBancaria: { include: { banco: true, moneda: true } },
      periodoContable: true,
      movimientoCaja: true,
      detraccion: true
    }
  });

  // ── Asientos contables (mismo tratamiento que la detracción del flujo normal) ──
  const movimientosParaAsientos = [
    movimientoDetraccionEgreso,
    movimientoITFDetraccion,
    movimientoComisionDetraccion
  ].filter((m) => m !== null && Number(m.monto) > 0);

  let asientosGenerados = [];
  try {
    asientosGenerados = await generarAsientosContablesPagoCxC(
      pagoCuentaPorPagar,
      movimientosParaAsientos,
      periodoContable,
      data.empresaId,
      data.creadoPor,
      tx
    );
    if (asientosGenerados && asientosGenerados.length > 0) {
      for (const movimiento of movimientosParaAsientos) {
        await tx.movimientoCaja.update({
          where: { id: movimiento.id },
          data: { asientosGenerados: true }
        });
      }
    }
  } catch (error) {
    // Igual que el flujo normal: un fallo del asiento no revierte la operación
  }

  // ── Reclasificación del IGV por acreditar (167301 -> 40111) cuando este pago termina de depositar la detracción ──
  // Es el caso principal: el neto se pagó antes y la detracción se paga después. Igual que en el flujo normal, no tumba el pago:
  // si algo impide reclasificar, el usuario recibe un aviso específico.
  let avisosIgvDetraccion = [];
  try {
    const reclasificacion = await reclasificarIgvPorDetraccion({
      tx,
      cuentaPorPagar,
      detraccion: detraccionActualizada,
      movimientoDetraccion: movimientoDetraccionEgreso,
      empresaId: data.empresaId,
      creadoPor: data.creadoPor
    });
    avisosIgvDetraccion = reclasificacion.avisos;
  } catch (errorReclasificacion) {
    avisosIgvDetraccion = [`No se pudo reclasificar el IGV por acreditar a crédito fiscal: ${errorReclasificacion.message}`];
  }

  // ── Recalcular la cuenta por pagar ──
  const pagosRealizados = await tx.pagoCuentaPorPagar.findMany({
    where: { cuentaPorPagarId: Number(data.cuentaPorPagarId) }
  });
  const totalPagado = redondear2(
    pagosRealizados.reduce((suma, pago) => suma + Number(pago.montoAplicadoDeuda || 0), 0)
  );
  const saldoPendiente = redondear2(Number(cuentaPorPagar.montoTotal) - totalPagado);

  let nuevoEstado = ESTADOS_CXP.PENDIENTE;
  if (saldoPendiente <= 0) {
    nuevoEstado = ESTADOS_CXP.PAGADO;
  } else if (totalPagado > 0) {
    nuevoEstado = ESTADOS_CXP.PAGO_PARCIAL;
  } else if (new Date(cuentaPorPagar.fechaVencimiento) < new Date()) {
    nuevoEstado = ESTADOS_CXP.VENCIDO;
  }
  await tx.cuentaPorPagar.update({
    where: { id: Number(data.cuentaPorPagarId) },
    data: { montoPagado: totalPagado, saldoPendiente, estadoId: nuevoEstado }
  });

  // ── Respuesta (misma estructura que el flujo normal) ──
  const saldos = await tx.saldoCuentaCorriente.findMany({
    where: {
      movimientoCajaId: {
        in: [movimientoDetraccionEgreso, movimientoITFDetraccion, movimientoComisionDetraccion]
          .filter(Boolean)
          .map((m) => m.id)
      }
    },
    orderBy: { fecha: 'asc' }
  });
  const saldosCuentaCorriente = saldos.map((saldo) => {
    let tipo = 'Detracción';
    if (movimientoITFDetraccion && saldo.movimientoCajaId === movimientoITFDetraccion.id) {
      tipo = 'ITF Detracción';
    } else if (movimientoComisionDetraccion && saldo.movimientoCajaId === movimientoComisionDetraccion.id) {
      tipo = 'Comisión Detracción';
    }
    return {
      tipo,
      saldoAnterior: Number(saldo.saldoAnterior),
      ingresos: Number(saldo.ingresos),
      egresos: Number(saldo.egresos),
      saldoActual: Number(saldo.saldoActual)
    };
  });

  return {
    success: true,
    correlativo: correlativo,
    pagoCuentaPorPagar: pagoCuentaPorPagarActualizado,
    movimientos: {
      egreso: null,
      itf: null,
      comision: null,
      detraccionEgreso: movimientoDetraccionEgreso,
      itfDetraccion: movimientoITFDetraccion,
      comisionDetraccion: movimientoComisionDetraccion,
      autodetraccionEgreso: null,
      autodetraccionIngreso: null
    },
    conceptosSunat: {
      detraccion: detraccionActualizada,
      retencion: null,
      percepcion: null
    },
    asientosContables: asientosGenerados || [],
    avisosIgvDetraccion,
    saldosCuentaCorriente,
    resumen: {
      montoBruto: 0,
      montoITF: movimientoITFDetraccion ? Number(movimientoITFDetraccion.monto) : 0,
      montoComision: movimientoComisionDetraccion ? Number(movimientoComisionDetraccion.monto) : 0,
      montoDetraccion: montoDetraccion,
      totalDebitado: 0,
      montoAplicadoDeuda: montoAplicadoDeuda,
      saldoPendiente: saldoPendiente
    }
  };
};

// ════════════════════════════════════════════════════════════
// FUNCIONES AUXILIARES: CONSULTA Y OBTENCIÓN DE DATOS
// ════════════════════════════════════════════════════════════

/**
 * Obtener detalle completo de un pago especializado
 */
const obtenerDetallePago = async (pagoId) => {
  try {
    const pago = await prisma.pagoCuentaPorPagar.findUnique({
      where: { id: Number(pagoId) },
      include: {
        cuentaPorPagar: {
          include: {
            proveedor: true,
            empresa: true,
            moneda: true,
            estado: true,
            ordenCompra: {
              include: {
                tipoDocumento: true
              }
            }
          }
        },
        empresa: true,
        monedaPago: true,
        monedaDeuda: true,
        medioPago: true,
        banco: true,
        cuentaBancaria: {
          include: {
            banco: true,
            moneda: true
          }
        },
        periodoContable: true,
        movimientoCaja: true,
        detraccion: {
          include: {
            tipoDetraccion: true,
            moneda: true,
            estado: true,
            detalles: {
              include: {
                ordenCompraOrigen: true
              }
            }
          }
        }
      }
    });

    if (!pago) {
      throw new NotFoundError('Pago no encontrado.');
    }

    // Obtener todos los movimientos de la operación
    let movimientos = [];
    if (pago.refOperacionEspecializadaMovCaja) {
      movimientos = await prisma.movimientoCaja.findMany({
        where: {
          refOperacionEspecializadaMovCaja: pago.refOperacionEspecializadaMovCaja
        },
        include: {
          tipoMovimiento: true,
          moneda: true,
          medioPago: true,
          estado: true
        },
        orderBy: {
          id: 'asc'
        }
      });
    }

    // Obtener retención si existe
    let retencion = null;
    if (pago.tieneRetencion && pago.numeroComprobanteRetencion) {
      retencion = await prisma.retencion.findFirst({
        where: {
          numeroDocumento: pago.numeroComprobanteRetencion,
          empresaId: pago.empresaId
        },
        include: {
          tipoRetencion: true,
          moneda: true,
          estadoPago: true
        }
      });
    }

    // Obtener percepción si existe
    let percepcion = null;
    if (pago.tienePercepcion && pago.numeroComprobantePercepcion) {
      percepcion = await prisma.percepcion.findFirst({
        where: {
          numeroDocumento: pago.numeroComprobantePercepcion,
          empresaId: pago.empresaId
        },
        include: {
          tipoPercepcion: true,
          moneda: true,
          estadoPago: true
        }
      });
    }

    return {
      pago,
      movimientos,
      conceptosSunat: {
        detraccion: pago.detraccion,
        retencion,
        percepcion
      }
    };
  } catch (err) {
    if (err instanceof NotFoundError) throw err;

    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos al obtener detalle de pago', err.message);
    }

    throw err;
  }
};

/**
 * Obtener todos los pagos de una operación por correlativo
 */
const obtenerPagosPorCorrelativo = async (empresaId, correlativo) => {
  try {
    const pagos = await prisma.pagoCuentaPorPagar.findMany({
      where: {
        empresaId: Number(empresaId),
        refOperacionEspecializadaMovCaja: Number(correlativo)
      },
      include: {
        cuentaPorPagar: {
          include: {
            proveedor: true,
            moneda: true
          }
        },
        monedaPago: true,
        monedaDeuda: true,
        medioPago: true,
        movimientoCaja: true,
        detraccion: true
      },
      orderBy: {
        id: 'asc'
      }
    });

    // Obtener movimientos de la operación
    const movimientos = await prisma.movimientoCaja.findMany({
      where: {
        refOperacionEspecializadaMovCaja: Number(correlativo),
        empresaId: Number(empresaId)
      },
      include: {
        tipoMovimiento: true,
        moneda: true,
        medioPago: true,
        estado: true,
        cuentaCorrienteOrigen: {  // ✅ AGREGADO para ITF, Comisión, Autodetracción Salida
          include: {
            banco: true,
            moneda: true
          }
        },
        cuentaCorrienteDestino: {  // ✅ AGREGADO para Egreso, Autodetracción Egreso
          include: {
            banco: true,
            moneda: true
          }
        }
      },
      orderBy: {
        id: 'asc'
      }
    });

    return {
      correlativo: Number(correlativo),
      empresaId: Number(empresaId),
      pagos,
      movimientos,
      totalPagos: pagos.length,
      totalMovimientos: movimientos.length
    };
  } catch (err) {
    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos al obtener pagos por correlativo', err.message);
    }

    throw err;
  }
};

/**
 * Listar pagos especializados por empresa
 */
const listarPagosEspecializados = async (empresaId, filtros = {}) => {
  try {
    const where = {
      empresaId: Number(empresaId),
      refOperacionEspecializadaMovCaja: {
        not: null
      }
    };

    // Aplicar filtros opcionales
    if (filtros.fechaDesde) {
      where.fechaPago = {
        ...where.fechaPago,
        gte: new Date(filtros.fechaDesde)
      };
    }

    if (filtros.fechaHasta) {
      where.fechaPago = {
        ...where.fechaPago,
        lte: new Date(filtros.fechaHasta)
      };
    }

    if (filtros.proveedorId) {
      where.cuentaPorPagar = {
        proveedorId: Number(filtros.proveedorId)
      };
    }

    if (filtros.monedaId) {
      where.monedaPagoId = Number(filtros.monedaId);
    }

    const pagos = await prisma.pagoCuentaPorPagar.findMany({
      where,
      include: {
        cuentaPorPagar: {
          include: {
            proveedor: true,
            moneda: true
          }
        },
        empresa: true,
        monedaPago: true,
        monedaDeuda: true,
        medioPago: true,
        movimientoCaja: true,
        detraccion: true
      },
      orderBy: {
        fechaPago: 'desc'
      }
    });

    return pagos;
  } catch (err) {
    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos al listar pagos especializados', err.message);
    }

    throw err;
  }
};

/**
 * Obtener resumen de operación por correlativo
 */
const obtenerResumenOperacion = async (empresaId, correlativo) => {
  try {
    const TIPOS_MOVIMIENTO = await cargarTiposMovimiento();
    const operacion = await obtenerPagosPorCorrelativo(empresaId, correlativo);

    // Calcular totales
    const totalMontoPagado = operacion.pagos.reduce(
      (sum, pago) => sum + Number(pago.montoPagado || 0),
      0
    );

    const totalMontoAplicado = operacion.pagos.reduce(
      (sum, pago) => sum + Number(pago.montoAplicadoDeuda || 0),
      0
    );

    const totalDetraccion = operacion.pagos.reduce(
      (sum, pago) => sum + Number(pago.detraccion?.importeDetraido || 0),
      0
    );

    const totalRetencion = operacion.pagos.reduce(
      (sum, pago) => sum + Number(pago.montoRetencion || 0),
      0
    );

    const totalPercepcion = operacion.pagos.reduce(
      (sum, pago) => sum + Number(pago.montoPercepcion || 0),
      0
    );

    // Separar movimientos por tipo
    const movimientoEgreso = operacion.movimientos.find(
      m => m.origenMovimiento === 'PAGO_CXP_ESPECIALIZADO' &&
        m.tipoMovimientoId !== TIPOS_MOVIMIENTO.ITF &&
        m.tipoMovimientoId !== TIPOS_MOVIMIENTO.COMISION_BANCARIA
    );

    const movimientoITF = operacion.movimientos.find(
      m => m.tipoMovimientoId === TIPOS_MOVIMIENTO.ITF
    );

    const movimientoComision = operacion.movimientos.find(
      m => m.tipoMovimientoId === TIPOS_MOVIMIENTO.COMISION_BANCARIA
    );

    return {
      correlativo: operacion.correlativo,
      empresaId: operacion.empresaId,
      totalPagos: operacion.totalPagos,
      totalMovimientos: operacion.totalMovimientos,
      resumen: {
        montoBruto: totalMontoPagado,
        montoITF: movimientoITF ? Number(movimientoITF.monto) : 0,
        montoComision: movimientoComision ? Number(movimientoComision.monto) : 0,
        montoDetraccion: totalDetraccion,
        montoRetencion: totalRetencion,
        montoPercepcion: totalPercepcion,
        totalDebitado: totalMontoPagado +
          (movimientoITF ? Number(movimientoITF.monto) : 0) +
          (movimientoComision ? Number(movimientoComision.monto) : 0),
        deudaCancelada: totalMontoAplicado
      },
      pagos: operacion.pagos,
      movimientos: {
        egreso: movimientoEgreso,
        itf: movimientoITF,
        comision: movimientoComision
      }
    };
  } catch (err) {
    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos al obtener resumen de operación', err.message);
    }

    throw err;
  }
};

// ════════════════════════════════════════════════════════════
// FUNCIONES AUXILIARES: GENERACIÓN DE VOUCHERS CONTABLES
// ════════════════════════════════════════════════════════════

/**
 * Generar y guardar voucher contable para un movimiento
 * @param {Object} movimiento - MovimientoCaja con asientos contables
 * @returns {Promise<string>} - URL del PDF generado
 */
const generarYGuardarVoucherContable = async (movimientoId) => {

  
  try {
    // 0. Verificar que el movimiento tenga asientos contables
    const movimientoConAsientos = await prisma.movimientoCaja.findUnique({
      where: { id: Number(movimientoId) },
      include: {
        asientosContables: true
      }
    });
    
    if (!movimientoConAsientos) {
      throw new Error(`Movimiento ${movimientoId} no encontrado`);
    }
    
    
    
    // 1. Generar PDF del voucher contable
    const pdfBuffer = await generarVoucherContableMovimientoCaja(movimientoId);

    // 2. Definir directorio y nombre del archivo (✅ RUTA ESTÁNDAR)
    const uploadDir = path.join(__dirname, '../../../uploads/pdf-system/movimiento-caja-voucher-contable');
    const fileName = `MOVIMIENTO-CAJA-VOUCHER-CONTABLE-${movimientoId}.pdf`;
    const filePath = path.join(uploadDir, fileName);
    

    await fs.mkdir(uploadDir, { recursive: true });

    // 3. Guardar archivo

    await fs.writeFile(filePath, pdfBuffer);

    // 4. Construir URL relativa (✅ RUTA ESTÁNDAR)
    const urlRelativa = `/uploads/pdf-system/movimiento-caja-voucher-contable/${fileName}`;

    // 5. Actualizar MovimientoCaja con la URL
    await prisma.movimientoCaja.update({
      where: { id: Number(movimientoId) },
      data: { urlDocumentoMovCaja: urlRelativa }
    });

    return urlRelativa;
  } catch (error) {

    // No fallar el proceso completo si falla la generación del PDF
    return null;
  }
};

// ════════════════════════════════════════════════════════════
// EXPORTAR FUNCIONES
// ════════════════════════════════════════════════════════════

/**
 * Actualizar URL del voucher consolidado en MovimientoCaja
 */
const actualizarUrlVoucherConsolidado = async (movimientoEgresoId, urlPdf) => {
  try {
    await prisma.movimientoCaja.update({
      where: { id: Number(movimientoEgresoId) },
      data: { urlComprobanteOperacionMovCaja: urlPdf }
    });
    return { success: true };
  } catch (error) {
    // console.error('Error al actualizar URL voucher consolidado:', error);
    throw new DatabaseError('Error al actualizar URL del voucher consolidado');
  }
};

/**
 * Actualizar URL del voucher individual en MovimientoCaja
 */
const actualizarUrlVoucherIndividual = async (movimientoId, urlPdf) => {
  try {
    await prisma.movimientoCaja.update({
      where: { id: Number(movimientoId) },
      data: { urlOperacionIndividualOperacionCaja: urlPdf }
    });
    return { success: true };
  } catch (error) {
    // console.error('Error al actualizar URL voucher individual:', error);
    throw new DatabaseError('Error al actualizar URL del voucher individual');
  }
};

/**
 * Actualizar URL del voucher consolidado en PagoCuentaPorPagar
 */
const actualizarUrlVoucherConsolidadoPago = async (pagoId, urlPdf) => {
  try {
    await prisma.pagoCuentaPorPagar.update({
      where: { id: Number(pagoId) },
      data: { urlVoucherOperacionConsolidado: urlPdf }
    });
    return { success: true };
  } catch (error) {
    // console.error('Error al actualizar URL voucher consolidado en pago:', error);
    throw new DatabaseError('Error al actualizar URL del voucher consolidado en el pago');
  }
};

/**
 * Actualizar URL del voucher contable en MovimientoCaja
 */
const actualizarUrlVoucherContable = async (movimientoId, urlPdf) => {
  try {
    await prisma.movimientoCaja.update({
      where: { id: Number(movimientoId) },
      data: { urlDocumentoMovCaja: urlPdf }
    });
    return { success: true };
  } catch (error) {
    // console.error('Error al actualizar URL voucher contable:', error);
    throw new DatabaseError('Error al actualizar URL del voucher contable');
  }
};

/**
 * Actualizar URL del comprobante de impuesto en PagoCuentaPorPagar
 */
const actualizarUrlComprobanteImpuesto = async (pagoId, urlPdf) => {
  try {
    await prisma.pagoCuentaPorPagar.update({
      where: { id: Number(pagoId) },
      data: { urlPagoImpuesto: urlPdf }
    });
    return { success: true };
  } catch (error) {
    // console.error('Error al actualizar URL comprobante impuesto:', error);
    throw new DatabaseError('Error al actualizar URL del comprobante de impuesto');
  }
};

export default {
  procesarPagoEspecializado,
  obtenerDetallePago,
  obtenerPagosPorCorrelativo,
  listarPagosEspecializados,
  obtenerResumenOperacion,
  actualizarUrlVoucherConsolidado,
  actualizarUrlVoucherIndividual,
  actualizarUrlVoucherConsolidadoPago,
  actualizarUrlComprobanteImpuesto,
  actualizarUrlVoucherContable
};