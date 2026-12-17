import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, ConflictError, DatabaseError } from "../../utils/errors.js";
import { obtenerTipoCambioEfectivo } from "../../utils/tipoCambio.util.js";
import { ESTADO_DEUDA_TRIBUTARIA_PENDIENTE } from "../../utils/planilla.constants.js";
import {
  CUENTA_DEUDA_IGV,
  CUENTA_DEUDA_RENTA,
  TASAS_IGV,
  CODIGOS_SUNAT_COMPROBANTES,
  ESTADOS_PREFACTURA_FACTURADA,
  ESTADO_DEUDA_TRIBUTARIA_ANULADA,
  CONCEPTO_LIQUIDACION as C,
} from "../../utils/liquidacionImpuesto.constants.js";
import ordenCompraService from "../Compras/ordenCompra.service.js";

/**
 * ═══════════════════════════════════════════════════════════
 * LIQUIDACIÓN MENSUAL DE IMPUESTOS (IGV y pago a cuenta de Renta de tercera categoría)
 * ═══════════════════════════════════════════════════════════
 * Una liquidación por empresa y periodo contable. Ciclo: BORRADOR (calculable y editable) → APROBADA (congelada; crea las deudas tributarias de IGV y
 * Renta que se pagan en Tesorería) → de nuevo BORRADOR si se reabre (solo sin pagos y sin una liquidación posterior aprobada).
 *
 * FUENTES (las mismas de los registros que se declaran a SUNAT, para que la liquidación cuadre con ellos):
 *   Ventas  = PreFacturas facturadas fiscales del periodo (Registro de Ventas). Notas de crédito restan.
 *   Compras = Registro de Compras del periodo: compras que cumplen la regla de la detracción más las de meses anteriores cuyo IGV se usa ahora.
 *   Retenciones de IGV que le hicieron los clientes (créditos) = Retencion de ventas aún no aplicadas.
 *
 * FÓRMULAS (ver su Excel "Liquidación de impuestos"):
 *   IGV resultante = IGV ventas - IGV compras;  tributo = resultante - crédito del mes anterior;  a pagar = tributo - retenciones aplicadas
 *   RENTA = (B.I. de ventas gravadas + ventas no gravadas, netas de notas de crédito) x % de la empresa - retenciones - pagos anticipados - saldo a favor anterior
 *
 * REDONDEO (Resolución de Superintendencia 025-2000/SUNAT, art. 2): la deuda tributaria se expresa en soles enteros; se mira el primer decimal
 * (menor que 5 se suprime, 5 o más sube al entero siguiente). Solo se redondea el tributo; los importes intermedios conservan sus céntimos.
 */

const manejarError = (err, accion) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${accion}`, err.message);
  throw err;
};

const num = (v) => Number(v ?? 0);
const r2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
/** Redondeo SUNAT a soles enteros (Res. 025-2000/SUNAT): primer decimal < 5 se suprime, >= 5 sube al entero siguiente */
export const redondeoSunat = (v) => (v < 0 ? -Math.round(r2(-v)) : Math.round(r2(v)));

const claveYYYYMM = (periodo) => `${periodo.anio}${String(periodo.mes).padStart(2, "0")}`;
const textoDocumento = (doc) => `${doc.numSerieDocFinal || ""}-${doc.numCorreDocFinal || ""}`;

/** Tasa de IGV del documento (la declarada o, si falta, la que resulta de sus importes), llevada a la tasa reconocida más cercana */
const tasaDelDocumento = (porcentaje, base, igv) => {
  const declarada = num(porcentaje);
  const efectiva = base ? Math.abs(igv / base) * 100 : 0;
  const candidata = declarada > 0 ? declarada : efectiva;
  return TASAS_IGV.reduce((mejor, t) => (Math.abs(t - candidata) < Math.abs(mejor - candidata) ? t : mejor), TASAS_IGV[0]);
};

const ORDEN_CONCEPTO = { [C.VENTAS_GRAVADAS]: 10, [C.VENTAS_NO_GRAVADAS]: 20, [C.COMPRAS_GRAVADAS]: 30, [C.COMPRAS_NO_GRAVADAS]: 40 };

// ════════════════════════════════════════════════════════════
// LECTURA DE VENTAS Y COMPRAS
// ════════════════════════════════════════════════════════════
/** Ventas del Registro de Ventas del periodo, en soles, clasificadas como gravadas (por tasa) o no gravadas (exportación, exonerado e inafecto). */
async function cargarVentas(empresaId, periodoContableId) {
  const docs = await prisma.preFactura.findMany({
    where: {
      empresaId, periodoContableId, facturado: true, esGerencial: false,
      estadoId: { in: ESTADOS_PREFACTURA_FACTURADA },
      tipoDocumento: { codigo: { not: { startsWith: "SI" } } },
    },
    include: {
      cliente: { select: { razonSocial: true } },
      tipoDocumentoFinal: true,
      moneda: true,
      tipoOperacionSunat: true,
      tipoAfectacionIGV: true,
      dcmtoAfectoNCND: { select: { tipoCambio: true } },
    },
    orderBy: [{ fechaFacturacion: "asc" }, { numCorreDocFinal: "asc" }],
  });
  const lineas = [];
  let omitidos = 0;
  for (const pf of docs) {
    const codigo = pf.tipoDocumentoFinal?.codigoSunat;
    if (!CODIGOS_SUNAT_COMPROBANTES.includes(codigo)) continue;
    // Igual que el Registro de Ventas: sin fecha de facturación o contable no se anota
    if (!pf.fechaFacturacion || !pf.fechaContable) { omitidos++; continue; }
    const { tc } = obtenerTipoCambioEfectivo(pf);
    // La nota de crédito resta: sus importes van en negativo, igual que en el Registro de Ventas
    const conSigno = (valor) => (codigo === "07" ? -Math.abs(valor) : valor);
    const sub = conSigno(num(pf.subtotal) * tc);
    const igv = conSigno(num(pf.totalIGV) * tc);
    const tot = conSigno(num(pf.total) * tc);
    const afectacion = pf.tipoAfectacionIGV?.codigo || "";
    const esExportacion = String(pf.tipoOperacionSunat?.codigo || "").startsWith("02");
    const esGravado = ["10", "11", "12", "13", "14", "15", "16", "17"].includes(afectacion);
    const esExonerado = ["20", "21"].includes(afectacion);
    const esInafecto = ["30", "31", "32", "33", "34", "35", "36"].includes(afectacion);
    const doc = { id: pf.id, tipo: codigo, numero: textoDocumento(pf), fecha: pf.fechaFacturacion, tercero: pf.cliente?.razonSocial || "" };
    if (esExportacion) lineas.push({ concepto: C.VENTAS_NO_GRAVADAS, tasaIgv: null, base: tot, igv: 0, doc: { ...doc, naturaleza: "EXPORTACION" } });
    else if (esGravado) lineas.push({ concepto: C.VENTAS_GRAVADAS, tasaIgv: tasaDelDocumento(pf.porcentajeIgv, sub, igv), base: sub, igv, doc: { ...doc, naturaleza: "GRAVADA" } });
    else if (esExonerado || esInafecto) lineas.push({ concepto: C.VENTAS_NO_GRAVADAS, tasaIgv: null, base: sub, igv: 0, doc: { ...doc, naturaleza: esExonerado ? "EXONERADA" : "INAFECTA" } });
    else omitidos++;
  }
  return { lineas, omitidos };
}

/** Compras del Registro de Compras del periodo (con la regla de detracción ya aplicada), en soles, gravadas por tasa y no gravadas. */
async function cargarCompras(empresaId, periodoContableId) {
  const elegibles = await ordenCompraService.obtenerElegiblesRegistroCompras(empresaId, periodoContableId);
  const posteriores = new Set(elegibles.idsCreditoPosterior.map(Number));
  const ids = [...new Set([...elegibles.idsElegibles, ...elegibles.idsCreditoPosterior].map(Number))];
  const ordenes = ids.length
    ? await prisma.ordenCompra.findMany({
        where: { id: { in: ids.map(BigInt) }, tipoDocumento: { codigo: { not: { startsWith: "SI" } } } },
        include: {
          proveedor: { select: { razonSocial: true } },
          tipoDocumentoFinal: true,
          moneda: true,
          dcmtoAfectoNCND: { select: { tipoCambio: true } },
          detalles: { include: { tipoAfectacionIGV: true } },
        },
        orderBy: [{ fechaFacturacion: "asc" }, { numCorreDocFinal: "asc" }],
      })
    : [];
  const lineas = [];
  let omitidos = 0;
  for (const oc of ordenes) {
    const codigo = oc.tipoDocumentoFinal?.codigoSunat;
    if (!CODIGOS_SUNAT_COMPROBANTES.includes(codigo)) continue;
    if (!oc.fechaFacturacion || (!posteriores.has(Number(oc.id)) && !oc.fechaContable)) { omitidos++; continue; }
    const { tc } = obtenerTipoCambioEfectivo(oc);
    let gravado = 0, exonerado = 0, inafecto = 0;
    if (Array.isArray(oc.detalles) && oc.detalles.length > 0) {
      for (const d of oc.detalles) {
        const sub = num(d.subtotal) * tc;
        const categoria = d.tipoAfectacionIGV?.categoria;
        if (categoria === "INAFECTO") inafecto += sub;
        else if (categoria === "EXONERADO" || oc.esExoneradoAlIGV) exonerado += sub;
        else gravado += sub;
      }
    } else if (oc.esExoneradoAlIGV) exonerado = num(oc.subtotal) * tc;
    else gravado = num(oc.subtotal) * tc;
    let igv = num(oc.totalIGV) * tc;
    if (codigo === "07") { gravado = -Math.abs(gravado); exonerado = -Math.abs(exonerado); inafecto = -Math.abs(inafecto); igv = -Math.abs(igv); }
    const doc = { id: oc.id, tipo: codigo, numero: textoDocumento(oc), fecha: oc.fechaFacturacion, tercero: oc.proveedor?.razonSocial || "" };
    if (gravado !== 0 || igv !== 0) lineas.push({ concepto: C.COMPRAS_GRAVADAS, tasaIgv: tasaDelDocumento(oc.porcentajeIGV, gravado, igv), base: gravado, igv, doc: { ...doc, naturaleza: "GRAVADA" } });
    if (exonerado + inafecto !== 0) lineas.push({ concepto: C.COMPRAS_NO_GRAVADAS, tasaIgv: null, base: exonerado + inafecto, igv: 0, doc: { ...doc, naturaleza: exonerado !== 0 ? "EXONERADA" : "INAFECTA" } });
  }
  return { lineas, omitidos };
}

/** Retenciones de IGV que le hicieron los clientes y siguen sin aplicarse (más las que ya aplicó esta misma liquidación, si se está recalculando). */
async function cargarRetencionesIgv(empresaId, periodo) {
  const [pen, filas] = await Promise.all([
    prisma.moneda.findFirst({ where: { codigoSunat: "PEN" }, select: { id: true } }),
    prisma.retencion.findMany({
      where: {
        empresaId, origenOperacionComprasVentas: false, fechaEmision: { not: null, lte: periodo.fechaFin },
        OR: [{ aplicadaCredito: false }, { periodoAplicacion: claveYYYYMM(periodo) }],
      },
      include: { preFactura: { select: { tipoCambio: true } } },
      orderBy: [{ fechaEmision: "asc" }, { id: "asc" }],
    }),
  ]);
  return filas
    .map((r) => {
      const tc = pen && String(r.monedaId) !== String(pen.id) ? num(r.preFactura?.tipoCambio) || 1 : 1;
      return { id: r.id, monto: r2(num(r.importeRequerido) * tc), fechaEmision: r.fechaEmision, numero: r.numeroDocumento || "", esDelPeriodo: new Date(r.fechaEmision) >= new Date(periodo.fechaInicio) };
    })
    .filter((r) => r.monto > 0);
}

async function porcentajeRentaVigente(empresaId, periodo) {
  const fila = await prisma.porcentajeRentaEmpresa.findFirst({
    where: { empresaId, activo: true, vigenteDesde: { lte: periodo.fechaFin }, OR: [{ vigenteHasta: null }, { vigenteHasta: { gte: periodo.fechaFin } }] },
    orderBy: { vigenteDesde: "desc" },
  });
  if (!fila) throw new ValidationError(`La empresa no tiene un porcentaje de Renta vigente para ${periodo.nombrePeriodo}: regístrelo en "Porcentaje de Renta" antes de calcular.`);
  return num(fila.porcentaje);
}

/** Liquidación aprobada más reciente anterior al periodo (de ella se arrastran los saldos a favor) y aviso si el mes inmediato anterior no está aprobado. */
async function liquidacionPrevia(empresaId, periodo) {
  const previa = await prisma.liquidacionImpuesto.findFirst({
    where: { empresaId, estado: "APROBADA", periodoContable: { OR: [{ anio: { lt: periodo.anio } }, { anio: periodo.anio, mes: { lt: periodo.mes } }] } },
    orderBy: [{ periodoContable: { anio: "desc" } }, { periodoContable: { mes: "desc" } }],
    include: { periodoContable: { select: { anio: true, mes: true, nombrePeriodo: true } } },
  });
  const anio = periodo.mes === 1 ? periodo.anio - 1 : periodo.anio;
  const mes = periodo.mes === 1 ? 12 : periodo.mes - 1;
  const inmediata = await prisma.liquidacionImpuesto.findFirst({ where: { empresaId, periodoContable: { anio, mes } }, select: { estado: true } });
  const aviso = inmediata && inmediata.estado !== "APROBADA" ? `La liquidación del mes anterior (${String(mes).padStart(2, "0")}/${anio}) no está aprobada: sus saldos a favor todavía no se arrastran.` : null;
  return { previa, aviso };
}

// ════════════════════════════════════════════════════════════
// CÁLCULO
// ════════════════════════════════════════════════════════════
async function calcularCifras(empresaId, periodo, manuales = {}) {
  const [ventas, compras, retenciones, porcentajeRenta, { previa, aviso }] = await Promise.all([
    cargarVentas(empresaId, periodo.id),
    cargarCompras(empresaId, periodo.id),
    cargarRetencionesIgv(empresaId, periodo),
    porcentajeRentaVigente(empresaId, periodo),
    liquidacionPrevia(empresaId, periodo),
  ]);

  // Filas de la tabla (una por concepto y tasa); las filas base siempre existen aunque estén en cero
  const filas = new Map();
  const fila = (concepto, tasaIgv) => {
    const clave = `${concepto}|${tasaIgv ?? ""}`;
    if (!filas.has(clave)) filas.set(clave, { concepto, tasaIgv, baseImponible: 0, igv: 0, total: 0, cantidadDocumentos: 0, orden: ORDEN_CONCEPTO[concepto] + (tasaIgv === 10.5 ? 1 : 0) });
    return filas.get(clave);
  };
  fila(C.VENTAS_GRAVADAS, 18); fila(C.VENTAS_NO_GRAVADAS, null); fila(C.COMPRAS_GRAVADAS, 18); fila(C.COMPRAS_NO_GRAVADAS, null);
  const documentos = [];
  for (const l of [...ventas.lineas, ...compras.lineas]) {
    const f = fila(l.concepto, l.tasaIgv);
    f.baseImponible = r2(f.baseImponible + l.base);
    f.igv = r2(f.igv + l.igv);
    f.cantidadDocumentos += 1;
    documentos.push({ concepto: l.concepto, tasaIgv: l.tasaIgv, baseImponible: r2(l.base), igv: r2(l.igv), total: r2(l.base + l.igv), ...l.doc });
  }
  const detalles = [...filas.values()].map((f) => ({ ...f, total: r2(f.baseImponible + f.igv) })).sort((a, b) => a.orden - b.orden);
  const suma = (concepto, campo) => r2(detalles.filter((d) => d.concepto === concepto).reduce((a, d) => a + d[campo], 0));

  // ── IGV ──
  const igvVentas = suma(C.VENTAS_GRAVADAS, "igv");
  const igvCompras = suma(C.COMPRAS_GRAVADAS, "igv");
  const igvResultante = r2(igvVentas - igvCompras);
  const creditoMesAnterior = previa ? num(previa.saldoFavorIgv) : r2(manuales.creditoMesAnterior);
  const tributoIgv = r2(igvResultante - creditoMesAnterior);
  const retencionesPeriodo = r2(retenciones.filter((r) => r.esDelPeriodo).reduce((a, r) => a + r.monto, 0));
  const retencionesAnteriores = r2(retenciones.filter((r) => !r.esDelPeriodo).reduce((a, r) => a + r.monto, 0));
  // Las retenciones se aplican completas (cada comprobante es indivisible), de la más antigua a la más nueva, mientras no superen el tributo
  const retencionesAAplicar = [];
  let retencionesAplicadas = 0;
  if (tributoIgv > 0) {
    for (const r of retenciones) {
      if (r2(retencionesAplicadas + r.monto) > tributoIgv + 0.001) break;
      retencionesAplicadas = r2(retencionesAplicadas + r.monto);
      retencionesAAplicar.push(r.id);
    }
  }
  const igvAPagar = tributoIgv > 0 ? Math.max(0, redondeoSunat(tributoIgv - retencionesAplicadas)) : 0;
  const saldoFavorIgv = tributoIgv < 0 ? redondeoSunat(-tributoIgv) : 0;
  const saldoRetencionesIgv = r2(retencionesPeriodo + retencionesAnteriores - retencionesAplicadas);

  // ── RENTA ──
  const baseRenta = r2(suma(C.VENTAS_GRAVADAS, "baseImponible") + suma(C.VENTAS_NO_GRAVADAS, "baseImponible"));
  const rentaCalculada = baseRenta > 0 ? r2((baseRenta * porcentajeRenta) / 100) : 0;
  const retencionesRenta = r2(manuales.retencionesRenta);
  const pagosAnticipadosRenta = r2(manuales.pagosAnticipadosRenta);
  const saldoFavorRentaAnterior = previa ? num(previa.saldoFavorRenta) : r2(manuales.saldoFavorRentaAnterior);
  const diferenciaRenta = r2(rentaCalculada - retencionesRenta - pagosAnticipadosRenta - saldoFavorRentaAnterior);
  const rentaAPagar = diferenciaRenta > 0 ? redondeoSunat(diferenciaRenta) : 0;
  const saldoFavorRenta = diferenciaRenta < 0 ? redondeoSunat(-diferenciaRenta) : 0;

  const advertencias = [];
  if (aviso) advertencias.push(aviso);
  const omitidos = ventas.omitidos + compras.omitidos;
  if (omitidos > 0) advertencias.push(`${omitidos} documento(s) del periodo no entraron por no tener fecha de facturación o contable, o una afectación de IGV reconocible: revíselos en los registros.`);
  if (elegiblesVacios(compras)) advertencias.push("El periodo no tiene compras en el Registro de Compras: verifique que se hayan cargado y que cumplan la regla de la detracción.");

  return {
    detalles, documentos, advertencias, retencionesAAplicar,
    cifras: {
      igvVentas, igvCompras, igvResultante, creditoMesAnterior, retencionesPeriodo, retencionesAnteriores, retencionesAplicadas, saldoRetencionesIgv, igvAPagar, saldoFavorIgv,
      baseRenta, porcentajeRenta, rentaCalculada, retencionesRenta, pagosAnticipadosRenta, saldoFavorRentaAnterior, rentaAPagar, saldoFavorRenta,
      totalAPagar: igvAPagar + rentaAPagar,
    },
    hayPrevia: Boolean(previa),
  };
}
const elegiblesVacios = (compras) => compras.lineas.length === 0;

const obtenerPeriodo = async (empresaId, periodoContableId) => {
  const periodo = await prisma.periodoContable.findFirst({ where: { id: BigInt(periodoContableId), empresaId: BigInt(empresaId) } });
  if (!periodo) throw new NotFoundError("El periodo contable no existe para esa empresa.");
  return periodo;
};

const incluirLiquidacion = {
  empresa: { select: { id: true, razonSocial: true, ruc: true } },
  periodoContable: { select: { id: true, anio: true, mes: true, nombrePeriodo: true, fechaInicio: true, fechaFin: true } },
  detalles: { orderBy: { orden: "asc" } },
  deudaIgv: { select: { id: true, montoOriginal: true, saldoPendiente: true, estadoId: true, fechaVencimiento: true } },
  deudaRenta: { select: { id: true, montoOriginal: true, saldoPendiente: true, estadoId: true, fechaVencimiento: true } },
};

const camposManuales = (l) => ({
  creditoMesAnterior: num(l.creditoMesAnterior),
  retencionesRenta: num(l.retencionesRenta),
  pagosAnticipadosRenta: num(l.pagosAnticipadosRenta),
  saldoFavorRentaAnterior: num(l.saldoFavorRentaAnterior),
});

// ════════════════════════════════════════════════════════════
// OPERACIONES
// ════════════════════════════════════════════════════════════
/** Calcula (o recalcula) el BORRADOR del periodo. Los importes escritos por la contadora se conservan. */
export async function calcular({ empresaId, periodoContableId, usuarioId }) {
  try {
    if (!empresaId || !periodoContableId) throw new ValidationError("Seleccione la empresa y el periodo a liquidar.");
    const periodo = await obtenerPeriodo(empresaId, periodoContableId);
    const existente = await prisma.liquidacionImpuesto.findUnique({ where: { empresaId_periodoContableId: { empresaId: BigInt(empresaId), periodoContableId: BigInt(periodoContableId) } } });
    if (existente && existente.estado === "APROBADA") {
      throw new ConflictError("La liquidación de este periodo ya está aprobada. Para recalcularla, reábrala indicando el motivo.");
    }
    const resultado = await calcularCifras(BigInt(empresaId), periodo, existente ? camposManuales(existente) : {});
    const datos = { ...resultado.cifras, estado: "BORRADOR" };
    const id = await prisma.$transaction(async (tx) => {
      const liquidacion = existente
        ? await tx.liquidacionImpuesto.update({ where: { id: existente.id }, data: { ...datos, actualizadoPor: usuarioId ? BigInt(usuarioId) : null } })
        : await tx.liquidacionImpuesto.create({ data: { ...datos, empresaId: BigInt(empresaId), periodoContableId: BigInt(periodoContableId), creadoPor: usuarioId ? BigInt(usuarioId) : null } });
      await tx.liquidacionImpuestoDet.deleteMany({ where: { liquidacionId: liquidacion.id } });
      await tx.liquidacionImpuestoDet.createMany({ data: resultado.detalles.map((d) => ({ ...d, liquidacionId: liquidacion.id })) });
      return liquidacion.id;
    });
    return { ...(await obtener(id)), advertencias: resultado.advertencias };
  } catch (err) {
    manejarError(err, "calcular la liquidación de impuestos");
  }
}

export async function obtener(id) {
  const liquidacion = await prisma.liquidacionImpuesto.findUnique({ where: { id: BigInt(id) }, include: incluirLiquidacion });
  if (!liquidacion) throw new NotFoundError("La liquidación de impuestos no existe.");
  // Con una liquidación anterior aprobada, el crédito del IGV y el saldo a favor de Renta se arrastran solos; si no la hay (primer mes en el ERP) los escribe la contadora
  const { previa } = await liquidacionPrevia(liquidacion.empresaId, liquidacion.periodoContable);
  return { ...liquidacion, arrastreAutomatico: Boolean(previa) };
}

/** Liquidaciones de una empresa (opcionalmente de un año), de la más reciente a la más antigua. */
export async function listar({ empresaId, anio }) {
  try {
    if (!empresaId) throw new ValidationError("Seleccione la empresa.");
    return await prisma.liquidacionImpuesto.findMany({
      where: { empresaId: BigInt(empresaId), ...(anio ? { periodoContable: { anio: Number(anio) } } : {}) },
      include: { periodoContable: { select: { id: true, anio: true, mes: true, nombrePeriodo: true } } },
      orderBy: [{ periodoContable: { anio: "desc" } }, { periodoContable: { mes: "desc" } }],
    });
  } catch (err) {
    manejarError(err, "listar las liquidaciones de impuestos");
  }
}

/** Importes que escribe la contadora: retenciones y pagos anticipados de Renta, observaciones y, solo en la primera liquidación, los saldos iniciales. */
export async function actualizarManuales(id, data, usuarioId) {
  try {
    const liquidacion = await obtener(id);
    if (liquidacion.estado !== "BORRADOR") throw new ConflictError("Solo se puede editar una liquidación en BORRADOR: reábrala si ya fue aprobada.");
    const cambios = {};
    for (const campo of ["retencionesRenta", "pagosAnticipadosRenta", "saldoFavorRentaAnterior", "creditoMesAnterior"]) {
      if (data[campo] === undefined) continue;
      const valor = num(data[campo]);
      if (!Number.isFinite(valor) || valor < 0) throw new ValidationError(`El importe "${campo}" no puede ser negativo.`);
      cambios[campo] = r2(valor);
    }
    if (data.observaciones !== undefined) cambios.observaciones = data.observaciones ? String(data.observaciones).trim() : null;
    await prisma.liquidacionImpuesto.update({ where: { id: liquidacion.id }, data: { ...cambios, actualizadoPor: usuarioId ? BigInt(usuarioId) : null } });
    return await calcular({ empresaId: liquidacion.empresaId, periodoContableId: liquidacion.periodoContableId, usuarioId });
  } catch (err) {
    manejarError(err, "guardar los importes de la liquidación");
  }
}

/** Documentos (ventas, compras o retenciones) que forman un concepto, para el detalle de cada línea. Se leen de los registros en este momento. */
export async function documentos(id, concepto) {
  try {
    const liquidacion = await obtener(id);
    const resultado = await calcularCifras(liquidacion.empresaId, liquidacion.periodoContable, camposManuales(liquidacion));
    return concepto ? resultado.documentos.filter((d) => d.concepto === concepto) : resultado.documentos;
  } catch (err) {
    manejarError(err, "consultar los documentos de la liquidación");
  }
}

const buscarTipoDeuda = async (codigoCuenta, nombreImpuesto) => {
  const tipo = await prisma.tipoDeudaTributaria.findFirst({ where: { activo: true, cuentaContable: { codigoCuenta } }, orderBy: { id: "asc" } });
  if (!tipo) throw new ValidationError(`No existe un tipo de deuda tributaria activo con la cuenta ${codigoCuenta} (${nombreImpuesto}): créelo o asígnele esa cuenta en Maestros > Tipos de Deuda Tributaria.`);
  return tipo;
};

/** Aprobar: congela la liquidación, usa el IGV de las compras del periodo, aplica las retenciones y crea las deudas tributarias (sin asiento: solo deuda). */
export async function aprobar(id, usuarioId) {
  try {
    const liquidacion = await obtener(id);
    if (liquidacion.estado !== "BORRADOR") throw new ConflictError("La liquidación no está en BORRADOR: ya fue aprobada o anulada.");
    const periodo = liquidacion.periodoContable;
    const periodoCompleto = await obtenerPeriodo(liquidacion.empresaId, liquidacion.periodoContableId);

    // Los registros pudieron cambiar desde el último cálculo: se exige recalcular y revisar antes de congelar
    const nuevo = await calcularCifras(liquidacion.empresaId, periodoCompleto, camposManuales(liquidacion));
    const claves = ["igvVentas", "igvCompras", "baseRenta", "igvAPagar", "saldoFavorIgv", "rentaAPagar", "saldoFavorRenta", "retencionesAplicadas"];
    const cambios = claves.filter((c) => Math.abs(num(nuevo.cifras[c]) - num(liquidacion[c])) > 0.005);
    if (cambios.length > 0) throw new ValidationError("Los registros de ventas, compras o retenciones cambiaron desde el último cálculo: pulse Recalcular, revise las cifras y apruebe de nuevo.");

    // Todo lo necesario para crear las deudas se valida ANTES de tocar nada
    const generaIgv = liquidacion.igvAPagar > 0;
    const generaRenta = liquidacion.rentaAPagar > 0;
    const [tipoIgv, tipoRenta, vencimiento, moneda, modulo] = await Promise.all([
      generaIgv ? buscarTipoDeuda(CUENTA_DEUDA_IGV, "IGV") : null,
      generaRenta ? buscarTipoDeuda(CUENTA_DEUDA_RENTA, "pago a cuenta de Renta") : null,
      generaIgv || generaRenta ? prisma.cronogramaVencimiento.findUnique({ where: { empresaId_anio_mes: { empresaId: liquidacion.empresaId, anio: periodo.anio, mes: periodo.mes } } }) : null,
      prisma.moneda.findFirst({ where: { codigoSunat: "PEN" } }),
      prisma.moduloSistema.findFirst({ where: { nombre: "CONTABILIDAD" }, select: { id: true } }),
    ]);
    if ((generaIgv || generaRenta) && !vencimiento) {
      throw new ValidationError(`No hay fecha de vencimiento cargada para ${String(periodo.mes).padStart(2, "0")}/${periodo.anio} en el cronograma tributario de la empresa: regístrela en Empresas > Vencimientos tributarios.`);
    }
    if (!moneda) throw new ValidationError("No existe la moneda PEN (soles) en el catálogo de monedas.");

    // El IGV de las compras del periodo queda usado aquí (no podrá usarse en otro periodo); es idempotente
    await ordenCompraService.declararPeriodoRegistroCompras(liquidacion.empresaId, liquidacion.periodoContableId);

    const ahora = new Date();
    const periodoTexto = `${periodo.anio}-${String(periodo.mes).padStart(2, "0")}`;
    await prisma.$transaction(async (tx) => {
      const crearDeuda = async (tipo, monto, etiqueta) =>
        tx.deudaTributaria.create({
          data: {
            empresaId: liquidacion.empresaId, tipoDeudaId: tipo.id, moduloOrigenId: modulo?.id ?? null, origenId: liquidacion.id, periodo: periodoTexto,
            fechaGeneracion: ahora, fechaVencimiento: vencimiento.fechaVencimiento, montoPagadoAnterior: 0, montoOriginal: monto, montoPagado: 0, saldoPendiente: monto,
            monedaId: moneda.id, estadoId: ESTADO_DEUDA_TRIBUTARIA_PENDIENTE, esSaldoInicial: false, fechaContable: ahora, periodoContableId: liquidacion.periodoContableId,
            observaciones: `LIQUIDACION DE IMPUESTOS ${periodo.nombrePeriodo.toUpperCase()} - ${etiqueta}`, creadoPor: usuarioId ? BigInt(usuarioId) : null,
          },
        });
      const deudaIgv = generaIgv ? await crearDeuda(tipoIgv, liquidacion.igvAPagar, "IGV") : null;
      const deudaRenta = generaRenta ? await crearDeuda(tipoRenta, liquidacion.rentaAPagar, "PAGO A CUENTA DE RENTA") : null;
      if (nuevo.retencionesAAplicar.length > 0) {
        await tx.retencion.updateMany({
          where: { id: { in: nuevo.retencionesAAplicar } },
          data: { aplicadaCredito: true, fechaAplicacion: ahora, periodoAplicacion: claveYYYYMM(periodo) },
        });
      }
      await tx.liquidacionImpuesto.update({
        where: { id: liquidacion.id },
        data: { estado: "APROBADA", deudaIgvId: deudaIgv?.id ?? null, deudaRentaId: deudaRenta?.id ?? null, aprobadaPor: usuarioId ? BigInt(usuarioId) : null, aprobadaEn: ahora, actualizadoPor: usuarioId ? BigInt(usuarioId) : null },
      });
    });
    return await obtener(id);
  } catch (err) {
    manejarError(err, "aprobar la liquidación de impuestos");
  }
}

/** Reabrir: solo si las deudas no tienen pagos y no hay una liquidación posterior aprobada. Las deudas se anulan y las retenciones quedan libres. */
export async function reabrir(id, motivo, usuarioId) {
  try {
    if (!String(motivo || "").trim()) throw new ValidationError("Indique el motivo de la reapertura.");
    const liquidacion = await obtener(id);
    if (liquidacion.estado !== "APROBADA") throw new ConflictError("Solo se puede reabrir una liquidación aprobada.");
    const periodo = liquidacion.periodoContable;
    const posterior = await prisma.liquidacionImpuesto.findFirst({
      where: { empresaId: liquidacion.empresaId, estado: "APROBADA", periodoContable: { OR: [{ anio: { gt: periodo.anio } }, { anio: periodo.anio, mes: { gt: periodo.mes } }] } },
      include: { periodoContable: { select: { nombrePeriodo: true } } },
    });
    if (posterior) throw new ConflictError(`Ya existe la liquidación aprobada de ${posterior.periodoContable.nombrePeriodo}, que arrastra los saldos de esta: reabra primero la más reciente.`);
    for (const [deuda, nombre] of [[liquidacion.deudaIgv, "IGV"], [liquidacion.deudaRenta, "Renta"]]) {
      if (deuda && (num(deuda.saldoPendiente) !== num(deuda.montoOriginal) || num(deuda.estadoId) !== ESTADO_DEUDA_TRIBUTARIA_PENDIENTE)) {
        throw new ConflictError(`La deuda de ${nombre} ya tiene pagos o cambió de estado: revierta primero esos pagos en Tesorería para reabrir la liquidación.`);
      }
      if (deuda) {
        const pagos = await prisma.pagoDeudaTributaria.count({ where: { deudaTributariaId: deuda.id } });
        if (pagos > 0) throw new ConflictError(`La deuda de ${nombre} ya tiene pagos registrados: revierta primero esos pagos en Tesorería para reabrir la liquidación.`);
      }
    }
    await prisma.$transaction(async (tx) => {
      for (const deuda of [liquidacion.deudaIgv, liquidacion.deudaRenta].filter(Boolean)) {
        // Anulada = estado ANULADO y saldo 0: una deuda anulada nunca debe aparecer como pagable en Tesorería. El montoOriginal se conserva para auditoría.
        await tx.deudaTributaria.update({
          where: { id: deuda.id },
          data: {
            estadoId: ESTADO_DEUDA_TRIBUTARIA_ANULADA,
            saldoPendiente: 0,
            observaciones: `${deuda.observaciones || ""} | ANULADA POR REAPERTURA DE LA LIQUIDACION: ${String(motivo).trim().toUpperCase()}`.slice(0, 2000),
            actualizadoPor: usuarioId ? BigInt(usuarioId) : null,
          },
        });
      }
      // Las retenciones que aplicó esta liquidación (misma fecha de aplicación que su aprobación) vuelven a estar disponibles
      await tx.retencion.updateMany({
        where: { empresaId: liquidacion.empresaId, origenOperacionComprasVentas: false, aplicadaCredito: true, periodoAplicacion: claveYYYYMM(periodo), fechaAplicacion: liquidacion.aprobadaEn },
        data: { aplicadaCredito: false, fechaAplicacion: null, periodoAplicacion: null },
      });
      await tx.liquidacionImpuesto.update({
        where: { id: liquidacion.id },
        data: {
          estado: "BORRADOR", deudaIgvId: null, deudaRentaId: null, aprobadaPor: null, aprobadaEn: null,
          reabiertaPor: usuarioId ? BigInt(usuarioId) : null, reabiertaEn: new Date(), motivoReapertura: String(motivo).trim(), actualizadoPor: usuarioId ? BigInt(usuarioId) : null,
        },
      });
    });
    return await obtener(id);
  } catch (err) {
    manejarError(err, "reabrir la liquidación de impuestos");
  }
}

/** Elimina un BORRADOR (una liquidación aprobada no se elimina: se reabre). */
export async function eliminar(id) {
  try {
    const liquidacion = await obtener(id);
    if (liquidacion.estado !== "BORRADOR") throw new ConflictError("Solo se puede eliminar una liquidación en BORRADOR.");
    await prisma.liquidacionImpuesto.delete({ where: { id: liquidacion.id } });
    return { id: liquidacion.id };
  } catch (err) {
    manejarError(err, "eliminar la liquidación de impuestos");
  }
}

// ════════════════════════════════════════════════════════════
// PORCENTAJE DE RENTA POR EMPRESA (con vigencia)
// ════════════════════════════════════════════════════════════
export async function listarPorcentajesRenta(empresaId) {
  if (!empresaId) throw new ValidationError("Seleccione la empresa.");
  return prisma.porcentajeRentaEmpresa.findMany({ where: { empresaId: BigInt(empresaId) }, orderBy: { vigenteDesde: "desc" } });
}

/** Registra un porcentaje nuevo; el que estaba vigente sin fecha de término queda vigente hasta el día anterior. SUNAT: porcentajes con 2 decimales (Res. 025-2000). */
export async function crearPorcentajeRenta({ empresaId, porcentaje, vigenteDesde, observaciones, usuarioId }) {
  try {
    if (!empresaId) throw new ValidationError("Seleccione la empresa.");
    const valor = Number(porcentaje);
    if (!Number.isFinite(valor) || valor <= 0 || valor > 100) throw new ValidationError("El porcentaje de Renta debe ser mayor a 0 y no mayor a 100.");
    if (Math.abs(valor * 100 - Math.round(valor * 100)) > 1e-6) throw new ValidationError("El porcentaje de Renta se expresa con 2 decimales (por ejemplo 1.82).");
    const desde = new Date(vigenteDesde);
    if (!vigenteDesde || Number.isNaN(desde.getTime())) throw new ValidationError("Indique desde qué fecha rige el porcentaje.");
    return await prisma.$transaction(async (tx) => {
      const abiertos = await tx.porcentajeRentaEmpresa.findMany({ where: { empresaId: BigInt(empresaId), activo: true, OR: [{ vigenteHasta: null }, { vigenteHasta: { gte: desde } }] } });
      if (abiertos.some((p) => new Date(p.vigenteDesde) >= desde)) {
        throw new ConflictError("Ya existe un porcentaje que rige desde esa fecha o una posterior: elija una fecha mayor a la del último porcentaje registrado.");
      }
      const finAnterior = new Date(desde.getTime() - 24 * 60 * 60 * 1000);
      for (const p of abiertos) await tx.porcentajeRentaEmpresa.update({ where: { id: p.id }, data: { vigenteHasta: finAnterior, actualizadoPor: usuarioId ? BigInt(usuarioId) : null } });
      return tx.porcentajeRentaEmpresa.create({
        data: { empresaId: BigInt(empresaId), porcentaje: valor, vigenteDesde: desde, observaciones: observaciones ? String(observaciones).trim() : null, creadoPor: usuarioId ? BigInt(usuarioId) : null },
      });
    });
  } catch (err) {
    manejarError(err, "registrar el porcentaje de Renta");
  }
}

export default { calcular, obtener, listar, actualizarManuales, documentos, aprobar, reabrir, eliminar, listarPorcentajesRenta, crearPorcentajeRenta, redondeoSunat };
