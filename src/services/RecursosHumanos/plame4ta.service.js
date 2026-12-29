import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';
import { TIPO_DOC_ID } from '../../utils/tiposDocumento.constants.js';
import { ESTADO_ORDEN_COMPRA, ESTADO_CUENTA_POR_PAGAR } from '../../utils/estados.constants.js';

/**
 * PLAME - Prestadores de servicios con rentas de 4ta categoría (Anexo 3: estructuras 7 y 20).
 * Se declaran TODOS los recibos por honorarios fiscales emitidos en el mes, tengan o no retención y estén o no pagados en el ERP: el recibo por honorarios se
 * cancela al emitirse y el pago no siempre pasa por la cuenta por pagar, así que la fecha de pago que declara PLAME es la de emisión (igual que el reporte R12 de
 * PLAME contra el que se concilia). Los importes van SIEMPRE en soles (PLAME no admite dólares). Se generan dos archivos: .ps4 (prestadores) y .4ta (comprobantes), solo con los recibos marcados.
 */

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith('P')) {
    throw new DatabaseError(`Error de base de datos al ${contexto}`, err.message);
  }
  throw err;
};

// Tabla 23: tipo de comprobante emitido. R = Recibo por honorarios
const TIPO_COMPROBANTE_RECIBO = 'R';
const INDICADOR_PENSION_SIN_RETENCION = '3';

const rangoMes = (anio, mes) => {
  anio = Number(anio);
  mes = Number(mes);
  if (!Number.isInteger(anio) || !Number.isInteger(mes) || mes < 1 || mes > 12) {
    throw new ValidationError('Indique un año y un mes válidos para el archivo de PLAME.');
  }
  return { anio, mes, inicio: new Date(Date.UTC(anio, mes - 1, 1)), fin: new Date(Date.UTC(anio, mes, 1)) };
};

// Las fechas se guardan a medianoche local de Perú (05:00 UTC): el día calendario se lee en UTC
const diaMesAnio = (fecha) =>
  `${String(fecha.getUTCDate()).padStart(2, '0')}/${String(fecha.getUTCMonth() + 1).padStart(2, '0')}/${fecha.getUTCFullYear()}`;
const importe = (valor) => (Math.round((Number(valor) + Number.EPSILON) * 100) / 100).toFixed(2);

/** Recibos por honorarios pagados en el mes (con sus datos para la grilla de selección). */
const listarRecibos = async ({ empresaId, anio, mes, soloConRetencion }) => {
  try {
    empresaId = Number(empresaId);
    if (!empresaId) throw new ValidationError('Seleccione la empresa del archivo de PLAME de 4ta categoría.');
    const { inicio, fin } = rangoMes(anio, mes);
    const enMes = { gte: inicio, lt: fin };

    const cuentas = await prisma.cuentaPorPagar.findMany({
      where: {
        empresaId,
        esGerencial: false,
        estadoId: { not: ESTADO_CUENTA_POR_PAGAR.ANULADO },
        // La fecha de emisión del comprobante define el mes: la de facturación y, si no la tiene, la del documento
        ordenCompra: {
          tipoDocumentoFinalId: Number(TIPO_DOC_ID.RECIBO_HONORARIOS),
          estadoId: { not: ESTADO_ORDEN_COMPRA.ANULADO },
          OR: [{ fechaFacturacion: enMes }, { fechaFacturacion: null, fechaDocumento: enMes }],
        },
      },
      include: {
        ordenCompra: {
          select: {
            id: true, numSerieDocFinal: true, numCorreDocFinal: true, numeroDocumentoFinal: true, fechaFacturacion: true,
            fechaDocumento: true, subtotal: true, aplicaImpuestoRenta: true, porcentajeImpuestoRenta: true, montoImpuestoRenta: true, tipoCambio: true,
            moneda: { select: { codigoSunat: true, simbolo: true } },
          },
        },
        proveedor: { select: { id: true, razonSocial: true, numeroDocumento: true } },
      },
      orderBy: { id: 'asc' },
    });

    const filas = cuentas.map((c) => {
      const oc = c.ordenCompra;
      // PLAME solo admite soles: un recibo en dólares se convierte con el tipo de cambio de la operación y la retención se calcula sobre ese importe en soles
      // (así coincide con lo que SUNAT calcula sobre el comprobante), no se convierte la retención en dólares.
      const esSoles = !oc.moneda || oc.moneda.codigoSunat === 'PEN';
      const tipoCambio = Number(oc.tipoCambio || 0);
      if (!esSoles && !(tipoCambio > 0)) {
        throw new ValidationError(`El recibo ${oc.numeroDocumentoFinal || oc.id} está en ${oc.moneda.codigoSunat} y no tiene tipo de cambio: PLAME exige el importe en soles.`);
      }
      const redondear = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;
      const montoSoles = esSoles ? redondear(oc.subtotal) : redondear(Number(oc.subtotal) * tipoCambio);
      const montoRetencion = !oc.aplicaImpuestoRenta || !(Number(oc.montoImpuestoRenta) > 0)
        ? 0
        : esSoles
          ? Number(oc.montoImpuestoRenta)
          : redondear(montoSoles * (Number(oc.porcentajeImpuestoRenta || 8) / 100));
      return {
        cuentaPorPagarId: c.id,
        ordenCompraId: oc.id,
        proveedorId: c.proveedor.id,
        proveedor: c.proveedor.razonSocial,
        documentoProveedor: c.proveedor.numeroDocumento,
        serie: oc.numSerieDocFinal,
        numero: oc.numCorreDocFinal,
        comprobante: oc.numeroDocumentoFinal,
        fechaEmision: oc.fechaFacturacion || oc.fechaDocumento,
        fechaPago: oc.fechaFacturacion || oc.fechaDocumento,
        montoTotal: montoSoles,
        monedaOriginal: esSoles ? null : oc.moneda.simbolo,
        montoOriginal: esSoles ? null : Number(oc.subtotal),
        tipoCambio: esSoles ? null : tipoCambio,
        conRetencion: montoRetencion > 0,
        montoRetencion,
      };
    });
    return soloConRetencion === 'false' || soloConRetencion === false ? filas : filas.filter((f) => f.conRetencion);
  } catch (err) {
    manejarError(err, 'listar los recibos por honorarios pagados');
  }
};

/** Líneas de los archivos .ps4 y .4ta de los recibos marcados. */
const generarArchivos = async ({ empresaId, anio, mes, cuentaPorPagarIds }) => {
  try {
    empresaId = Number(empresaId);
    const ids = String(cuentaPorPagarIds || '')
      .split(',')
      .map((v) => Number(v))
      .filter(Boolean);
    if (ids.length === 0) throw new ValidationError('Marque al menos un recibo por honorarios para generar los archivos.');
    const { anio: anioNum, mes: mesNum } = rangoMes(anio, mes);

    const disponibles = await listarRecibos({ empresaId, anio, mes, soloConRetencion: false });
    const elegidos = disponibles.filter((r) => ids.includes(Number(r.cuentaPorPagarId)));
    if (elegidos.length !== ids.length) {
      throw new ValidationError('Algún recibo marcado no corresponde a esta empresa o no fue emitido en el mes elegido. Actualice la lista.');
    }

    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { ruc: true } });
    if (!empresa?.ruc) throw new ValidationError('La empresa no tiene RUC registrado; el nombre de los archivos de PLAME lo necesita.');

    // Apellidos y nombres del prestador: salen de Personal, enlazado a su entidad comercial
    const personal = await prisma.personal.findMany({
      where: { enlaceEntidadComercialId: { in: [...new Set(elegidos.map((r) => r.proveedorId))] } },
      select: { enlaceEntidadComercialId: true, nombres: true, apellidoPaterno: true, apellidoMaterno: true, apellidos: true },
    });
    const personalPorProveedor = new Map(personal.map((p) => [Number(p.enlaceEntidadComercialId), p]));

    const prestadores = new Map();
    const lineas4ta = [];
    // Avisos que no impiden el archivo pero el usuario debe revisar (p. ej. nombres del prestador deducidos de su razón social)
    const avisos = [];
    // Problemas que impiden el archivo: se reúnen todos para corregirlos de una vez, en vez de descubrirlos de uno en uno
    const problemas = [];
    for (const r of elegidos) {
      const etiqueta = `${r.proveedor} (${r.comprobante || 'sin comprobante'})`;
      if (!/^\d{11}$/.test(String(r.documentoProveedor || ''))) {
        problemas.push(`${etiqueta}: el documento del prestador es "${r.documentoProveedor || 'vacío'}" y PLAME exige el RUC de 11 dígitos (tipo 06) de los prestadores domiciliados. Registre su RUC en su ficha de entidad comercial.`);
        continue;
      }
      const p = personalPorProveedor.get(Number(r.proveedorId));
      let paterno;
      let materno;
      let nombres;
      if (p) {
        const [primerApellido = '', ...restoApellidos] = String(p.apellidos || '').trim().split(/\s+/);
        paterno = p.apellidoPaterno || primerApellido;
        materno = p.apellidoMaterno ?? restoApellidos.join(' ');
        nombres = p.nombres;
      } else if (!prestadores.has(r.documentoProveedor)) {
        // Sin ficha en Personal: la razón social de un RUC 10 viene de SUNAT como "APELLIDO PATERNO APELLIDO MATERNO NOMBRES". El .4ta no usa estos
        // nombres (solo el .ps4 de prestadores nuevos), así que se deducen de ahí y se avisa para que se verifiquen
        const partes = String(r.proveedor || '').trim().split(/\s+/).filter(Boolean);
        paterno = partes[0] || '';
        materno = partes.length >= 3 ? partes[1] : '';
        nombres = partes.length >= 3 ? partes.slice(2).join(' ') : partes.slice(1).join(' ');
        avisos.push(`${r.proveedor} (RUC ${r.documentoProveedor}): no está en Personal; sus apellidos y nombres del .ps4 se dedujeron de su razón social (paterno, materno, nombres). Verifíquelos antes de importar.`);
      }
      if (!paterno || !nombres) {
        problemas.push(`${etiqueta}: faltan los apellidos o nombres del prestador; regístrelo en Personal enlazado a su entidad comercial.`);
        continue;
      }

      if (!r.serie || !r.numero || String(r.serie).length > 4 || String(r.numero).length > 8) {
        problemas.push(`${etiqueta}: el comprobante debe tener serie de hasta 4 caracteres y número de hasta 8.`);
        continue;
      }
      const emision = new Date(r.fechaEmision);
      const pago = new Date(r.fechaPago);
      if (pago < emision) {
        problemas.push(`${etiqueta}: la fecha de pago es anterior a la de emisión y PLAME no lo admite.`);
        continue;
      }

      // Estructura 7: tipo|documento|paterno|materno|nombres|domiciliado|convenio|   (domiciliado 1 = sí; convenio 0 = ninguno)
      prestadores.set(r.documentoProveedor, `06|${r.documentoProveedor}|${paterno}|${materno}|${nombres}|1|0|`);
      // Estructura 20: tipo|documento|comprobante|serie|número|monto|emisión|pago|retención 4ta|pensión|aporte|
      lineas4ta.push(
        `06|${r.documentoProveedor}|${TIPO_COMPROBANTE_RECIBO}|${r.serie}|${r.numero}|${importe(r.montoTotal)}|${diaMesAnio(emision)}|${diaMesAnio(pago)}|${r.conRetencion ? 1 : 0}|${INDICADOR_PENSION_SIN_RETENCION}||`,
      );
    }

    if (problemas.length > 0) {
      throw new ValidationError(`No se generaron los archivos. Corrija estos recibos o desmárquelos: ${problemas.join(' | ')}`);
    }

    const nombreBase = `0601${anioNum}${String(mesNum).padStart(2, '0')}${empresa.ruc}`;
    return { nombreBase, ps4: [...prestadores.values()], cuarta: lineas4ta, avisos };
  } catch (err) {
    manejarError(err, 'preparar los archivos de PLAME de 4ta categoría');
  }
};

export default { listarRecibos, generarArchivos };
