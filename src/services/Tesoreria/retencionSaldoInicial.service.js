import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, ConflictError, DatabaseError } from "../../utils/errors.js";
import { ESTADO_RETENCION, ESTADO_ASIENTO_CONTABLE, ESTADO_PERIODO_CONTABLE } from "../../utils/estados.constants.js";
import { TIPO_LIBRO } from "../../utils/tiposLibroContable.js";
import periodoContableService from "../Contabilidad/periodoContable.service.js";

/**
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * SALDO INICIAL DE RETENCIONES DEL IGV
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * Facturas de periodos anteriores al sistema que ya se pagaron al proveedor por el NETO y cuya retención sigue pendiente de pagar a SUNAT. Al cierre solo vive la
 * deuda con SUNAT (cuenta 401141); el proveedor no se vuelve a registrar (no hay compra, ni IGV, ni deuda 421201).
 *
 * Cada saldo inicial crea:
 *   1. Una Retencion (esSaldoInicial = true, SIN orden de compra) con el comprobante de origen (tipo, N° y fecha de la factura del proveedor), el total de la factura y la
 *      retención pendiente en soles. Entra al flujo normal: asignar comprobante de retención (N°, fecha y PDF) y pagar a SUNAT en bloque desde Tesorería.
 *   2. Su asiento de apertura PENDIENTE: DEBE 591101 (utilidades acumuladas) / HABER 401141, igual que los demás saldos iniciales. Es el único asiento: el pago a SUNAT
 *      en bloque ya hace DEBE 401141 / HABER banco.
 *
 * Todo ocurre en una sola transacción: si una fila falla no se guarda ninguna. La retención de compra está siempre en soles.
 */

const CUENTA_RETENCION_IGV = "401141";
const CUENTA_UTILIDADES_ACUMULADAS = "591101";
const MAX_FILAS = 200;

const manejarError = (err, accion) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${accion}`, err.message);
  throw err;
};

const num = (v) => Number(v ?? 0);
const r2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

/** Submódulo origen de los asientos de retención: por el modelo (como los demás) y, si aún no lo tiene cargado, por la ruta de Comprobantes de Retención. */
const buscarSubmodulo = async (db) => {
  const submodulo = await db.submoduloSistema.findFirst({ where: { activo: true, OR: [{ nombreModeloOrigen: "Retencion" }, { ruta: "retencion" }] }, select: { id: true } });
  if (!submodulo) throw new ValidationError('No se encontró el submódulo "Comprobantes de Retención" (ruta retencion) en el sistema.');
  return submodulo;
};

const cuentaPorCodigo = async (db, codigo, detalle) => {
  const cuenta = await db.planCuentasContable.findFirst({ where: { codigoCuenta: codigo, activo: true }, select: { id: true } });
  if (!cuenta) throw new ValidationError(`No se encontró la cuenta ${codigo} (${detalle}) activa. Configure el plan de cuentas antes de registrar saldos iniciales de retenciones.`);
  return cuenta;
};

const etiquetaDocumento = (r) => `${r.numeroDocumentoOrigen || `retención ${r.id}`}`;

/**
 * Asiento de apertura de UNA retención de saldo inicial: DEBE 591101 / HABER 401141 por la retención pendiente (PENDIENTE de aprobación).
 * Mismo formato que los demás asientos con documento de origen: la línea lleva el proveedor y el comprobante (tipo, N° y fecha) de la factura.
 */
const crearAsientoSaldoInicial = async (tx, retencion, { fechaContable, periodoContable, submodulo, cuentaDebe, cuentaHaber, usuarioId }) => {
  const importe = r2(retencion.importeRequerido);
  const ultimo = await tx.asientoContable.findFirst({
    where: { empresaId: retencion.empresaId, periodoContableId: periodoContable.id },
    orderBy: { correlativo: "desc" },
    select: { correlativo: true },
  });
  const correlativo = ultimo ? ultimo.correlativo + 1 : 1;
  const glosa = `SALDO INICIAL RETENCION IGV SEGUN ${etiquetaDocumento(retencion)}`;
  const lineaBase = {
    glosa,
    monedaId: 1, // siempre soles
    tipoCambio: 1,
    entidadComercialId: retencion.entidadComercialId,
    tipoDocumentoOrigenId: retencion.tipoDocumentoOrigenId || null,
    numeroDocumentoOrigen: retencion.numeroDocumentoOrigen || null,
    fechaDocumentoOrigen: retencion.fechaDocumentoOrigen || null,
    submoduloOrigenLineaId: submodulo.id,
    procesoOrigenLineaId: retencion.id,
    creadoPor: usuarioId ? BigInt(usuarioId) : null,
  };
  return tx.asientoContable.create({
    data: {
      empresaId: retencion.empresaId,
      periodoContableId: periodoContable.id,
      numeroAsiento: `ASI-${new Date().getFullYear()}-${String(correlativo).padStart(5, "0")}`,
      correlativo,
      fechaAsiento: fechaContable,
      glosa,
      tipoLibro: "FISCAL",
      tipoLibroId: TIPO_LIBRO.DIARIO, // todos los saldos iniciales van al Diario
      origenAsiento: "AUTOMATICO",
      submoduloOrigenId: submodulo.id,
      procesoOrigenId: retencion.id,
      retencionId: retencion.id,
      estadoId: ESTADO_ASIENTO_CONTABLE.PENDIENTE,
      totalDebe: importe,
      totalHaber: importe,
      diferencia: 0,
      estaCuadrado: true,
      monedaId: 1,
      tipoCambio: 1,
      esGerencial: false,
      esSaldoInicial: true,
      creadoPor: usuarioId ? BigInt(usuarioId) : null,
      detalles: {
        create: [
          { ...lineaBase, numeroLinea: 1, planCuentaId: cuentaDebe.id, debe: importe, haber: 0 },
          { ...lineaBase, numeroLinea: 2, planCuentaId: cuentaHaber.id, debe: 0, haber: importe },
        ],
      },
    },
    select: { id: true, numeroAsiento: true, fechaAsiento: true },
  });
};

/** Periodo contable ABIERTO de la fecha del asiento. */
const periodoAbierto = async (empresaId, fecha) => {
  const periodo = await periodoContableService.obtenerPeriodoPorFecha(BigInt(empresaId), fecha);
  if (Number(periodo.estadoId) !== ESTADO_PERIODO_CONTABLE.ABIERTO) {
    throw new ValidationError(`El período contable ${periodo.nombrePeriodo} no está abierto: elija una fecha contable dentro de un período abierto.`);
  }
  return periodo;
};

/**
 * Registra uno o varios saldos iniciales de retención con su asiento. filas: [{ entidadComercialId, tipoDocumentoOrigenId, numeroDocumentoOrigen,
 * fechaDocumentoOrigen, importeTotal, importeRetenido, tasaRetencion? }]. Devuelve cada retención creada con su asiento.
 */
export async function crearSaldosIniciales({ empresaId, fechaContable, filas, usuarioId }) {
  try {
    if (!empresaId) throw new ValidationError("Seleccione la empresa de los saldos iniciales.");
    const fechaAsiento = fechaContable ? new Date(fechaContable) : null;
    if (!fechaAsiento || Number.isNaN(fechaAsiento.getTime())) throw new ValidationError("Indique la fecha contable del asiento de apertura.");
    if (!Array.isArray(filas) || filas.length === 0) throw new ValidationError("Agregue al menos un documento con su retención pendiente.");
    if (filas.length > MAX_FILAS) throw new ValidationError(`Se pueden registrar hasta ${MAX_FILAS} documentos por vez.`);

    // ── Validación de cada fila ANTES de tocar nada ─────────────────────────────────────────────────────────────────────────────────────────────
    const vistas = new Set();
    const normalizadas = [];
    for (const [indice, f] of filas.entries()) {
      const n = indice + 1;
      const numero = String(f.numeroDocumentoOrigen || "").trim().toUpperCase();
      if (!f.entidadComercialId) throw new ValidationError(`Fila ${n}: seleccione el proveedor.`);
      if (!f.tipoDocumentoOrigenId) throw new ValidationError(`Fila ${n}: seleccione el tipo de documento de la factura.`);
      if (!numero) throw new ValidationError(`Fila ${n}: escriba el número de la factura del proveedor.`);
      if (numero.length > 40) throw new ValidationError(`Fila ${n}: el número de la factura no puede pasar de 40 caracteres.`);
      const fechaDocumento = f.fechaDocumentoOrigen ? new Date(f.fechaDocumentoOrigen) : null;
      if (!fechaDocumento || Number.isNaN(fechaDocumento.getTime())) throw new ValidationError(`Fila ${n}: indique la fecha de emisión de la factura.`);
      const importeTotal = r2(f.importeTotal);
      const importeRetenido = r2(f.importeRetenido);
      if (!(importeTotal > 0)) throw new ValidationError(`Fila ${n} (${numero}): el total de la factura debe ser mayor a cero.`);
      if (!(importeRetenido > 0)) throw new ValidationError(`Fila ${n} (${numero}): la retención pendiente debe ser mayor a cero.`);
      if (importeRetenido > importeTotal) throw new ValidationError(`Fila ${n} (${numero}): la retención (${importeRetenido.toFixed(2)}) no puede ser mayor al total de la factura (${importeTotal.toFixed(2)}).`);
      const clave = `${f.entidadComercialId}|${f.tipoDocumentoOrigenId}|${numero}`;
      if (vistas.has(clave)) throw new ValidationError(`Fila ${n}: la factura ${numero} del mismo proveedor está repetida en la lista.`);
      vistas.add(clave);
      normalizadas.push({
        entidadComercialId: BigInt(f.entidadComercialId),
        tipoDocumentoOrigenId: BigInt(f.tipoDocumentoOrigenId),
        numeroDocumentoOrigen: numero,
        fechaDocumentoOrigen: fechaDocumento,
        importeTotal,
        importeRetenido,
        tasaRetencion: f.tasaRetencion !== undefined && f.tasaRetencion !== null && f.tasaRetencion !== "" ? r2(f.tasaRetencion) : r2((importeRetenido / importeTotal) * 100),
      });
    }

    const [proveedores, tipos, moneda, submodulo, cuentaDebe, cuentaHaber, periodo] = await Promise.all([
      prisma.entidadComercial.findMany({ where: { id: { in: [...new Set(normalizadas.map((f) => f.entidadComercialId))] } }, select: { id: true, razonSocial: true, esProveedor: true } }),
      prisma.tipoDocumento.findMany({ where: { id: { in: [...new Set(normalizadas.map((f) => f.tipoDocumentoOrigenId))] } }, select: { id: true } }),
      prisma.moneda.findFirst({ where: { codigoSunat: "PEN" }, select: { id: true } }),
      buscarSubmodulo(prisma),
      cuentaPorCodigo(prisma, CUENTA_UTILIDADES_ACUMULADAS, "Utilidades acumuladas"),
      cuentaPorCodigo(prisma, CUENTA_RETENCION_IGV, "IGV - régimen de retenciones"),
      periodoAbierto(empresaId, fechaAsiento),
    ]);
    if (!moneda) throw new ValidationError("No existe la moneda PEN (soles) en el catálogo de monedas.");
    const proveedorPorId = new Map(proveedores.map((p) => [String(p.id), p]));
    const tiposValidos = new Set(tipos.map((t) => String(t.id)));
    normalizadas.forEach((f, i) => {
      const proveedor = proveedorPorId.get(String(f.entidadComercialId));
      if (!proveedor) throw new NotFoundError(`Fila ${i + 1}: el proveedor no existe.`);
      if (!proveedor.esProveedor) throw new ValidationError(`Fila ${i + 1}: ${proveedor.razonSocial} no está marcado como proveedor.`);
      if (!tiposValidos.has(String(f.tipoDocumentoOrigenId))) throw new NotFoundError(`Fila ${i + 1} (${f.numeroDocumentoOrigen}): el tipo de documento no existe.`);
    });

    // La misma factura no se registra dos veces como saldo inicial
    for (const f of normalizadas) {
      const existente = await prisma.retencion.findFirst({
        where: { empresaId: BigInt(empresaId), esSaldoInicial: true, entidadComercialId: f.entidadComercialId, tipoDocumentoOrigenId: f.tipoDocumentoOrigenId, numeroDocumentoOrigen: f.numeroDocumentoOrigen },
        select: { id: true },
      });
      if (existente) {
        throw new ConflictError(`La factura ${f.numeroDocumentoOrigen} de ${proveedorPorId.get(String(f.entidadComercialId)).razonSocial} ya tiene su saldo inicial de retención registrado (retención ${existente.id}).`);
      }
    }

    // El tipo de retención del catálogo SUNAT se asigna solo si hay UNA coincidencia activa con la tasa (como al generar la retención de una compra)
    const tipoPorTasa = new Map();
    for (const tasa of new Set(normalizadas.map((f) => f.tasaRetencion))) {
      const tiposRet = await prisma.tipoRetencionPercepcion.findMany({ where: { tipo: "RETENCION", activo: true, tasa }, select: { id: true } });
      tipoPorTasa.set(tasa, tiposRet.length === 1 ? tiposRet[0].id : null);
    }

    const creadas = await prisma.$transaction(
      async (tx) => {
        const resultado = [];
        for (const f of normalizadas) {
          const retencion = await tx.retencion.create({
            data: {
              empresaId: BigInt(empresaId),
              origenOperacionComprasVentas: true, // retención de COMPRA: la empresa retiene
              entidadComercialId: f.entidadComercialId,
              tasaRetencion: f.tasaRetencion,
              ...(tipoPorTasa.get(f.tasaRetencion) ? { tipoRetencionId: tipoPorTasa.get(f.tasaRetencion) } : {}),
              monedaId: moneda.id,
              importeTotal: f.importeTotal,
              importeRequerido: f.importeRetenido,
              importePagado: 0,
              saldoPendiente: f.importeRetenido,
              estadoPagoId: ESTADO_RETENCION.PENDIENTE,
              esSaldoInicial: true,
              tipoDocumentoOrigenId: f.tipoDocumentoOrigenId,
              numeroDocumentoOrigen: f.numeroDocumentoOrigen,
              fechaDocumentoOrigen: f.fechaDocumentoOrigen,
              fechaContable: fechaAsiento,
              periodoContableId: periodo.id,
              observaciones: `SALDO INICIAL DE RETENCION IGV - FACTURA ${f.numeroDocumentoOrigen} PAGADA AL PROVEEDOR POR EL NETO; RETENCION PENDIENTE DE PAGO A SUNAT`,
              creadoPor: usuarioId ? BigInt(usuarioId) : null,
              actualizadoPor: usuarioId ? BigInt(usuarioId) : null,
            },
          });
          const asiento = await crearAsientoSaldoInicial(tx, retencion, { fechaContable: fechaAsiento, periodoContable: periodo, submodulo, cuentaDebe, cuentaHaber, usuarioId });
          resultado.push({
            retencionId: retencion.id,
            proveedor: proveedorPorId.get(String(f.entidadComercialId)).razonSocial,
            numeroDocumentoOrigen: f.numeroDocumentoOrigen,
            importeRetenido: f.importeRetenido,
            asientoId: asiento.id,
            numeroAsiento: asiento.numeroAsiento,
          });
        }
        return resultado;
      },
      { timeout: 120000, maxWait: 10000 },
    );
    return { cantidad: creadas.length, total: r2(creadas.reduce((a, c) => a + c.importeRetenido, 0)), retenciones: creadas };
  } catch (err) {
    manejarError(err, "registrar los saldos iniciales de retenciones");
  }
}

/** Asientos de una retención (el de apertura del saldo inicial), con su estado, para mostrarlos con el visor genérico. */
export async function listarAsientos(retencionId) {
  try {
    const asientos = await prisma.asientoContable.findMany({
      where: { retencionId: BigInt(retencionId) },
      orderBy: { id: "asc" },
      select: { id: true, numeroAsiento: true, fechaAsiento: true, glosa: true, totalDebe: true, estado: { select: { id: true, descripcion: true } } },
    });
    return asientos;
  } catch (err) {
    manejarError(err, "consultar los asientos de la retención");
  }
}

/**
 * Regenera el asiento de apertura de un saldo inicial (p. ej. si se eliminó). Solo si ya no queda ningún asiento y la retención no está incluida en un pago en bloque;
 * si el asiento existe y está pendiente se reemplaza; si está aprobado se rechaza (se revierte primero desde Contabilidad).
 */
export async function regenerarAsiento({ retencionId, usuarioId }) {
  try {
    const retencion = await prisma.retencion.findUnique({ where: { id: BigInt(retencionId) } });
    if (!retencion) throw new NotFoundError("La retención no existe.");
    if (!retencion.esSaldoInicial) throw new ValidationError("Solo las retenciones de saldo inicial tienen asiento de apertura propio.");
    const asientos = await prisma.asientoContable.findMany({ where: { retencionId: retencion.id }, select: { id: true, numeroAsiento: true, estadoId: true } });
    const aprobado = asientos.find((a) => Number(a.estadoId) !== ESTADO_ASIENTO_CONTABLE.PENDIENTE);
    if (aprobado) throw new ConflictError(`El asiento ${aprobado.numeroAsiento} ya no está pendiente: revíertalo desde Contabilidad antes de regenerarlo.`);

    const fecha = retencion.fechaContable;
    const [submodulo, cuentaDebe, cuentaHaber, periodo] = await Promise.all([
      buscarSubmodulo(prisma),
      cuentaPorCodigo(prisma, CUENTA_UTILIDADES_ACUMULADAS, "Utilidades acumuladas"),
      cuentaPorCodigo(prisma, CUENTA_RETENCION_IGV, "IGV - régimen de retenciones"),
      periodoAbierto(retencion.empresaId, fecha),
    ]);
    return await prisma.$transaction(async (tx) => {
      for (const a of asientos) {
        await tx.detalleAsientoContable.deleteMany({ where: { asientoContableId: a.id } });
        await tx.asientoContable.delete({ where: { id: a.id } });
      }
      return crearAsientoSaldoInicial(tx, retencion, { fechaContable: fecha, periodoContable: periodo, submodulo, cuentaDebe, cuentaHaber, usuarioId });
    });
  } catch (err) {
    manejarError(err, "regenerar el asiento del saldo inicial");
  }
}

/**
 * Elimina un saldo inicial de retención con su asiento PENDIENTE. Solo si todavía no tiene comprobante ni está en un pago en bloque (primero se quita el comprobante o se
 * anula ese pago) y su asiento no fue aprobado. Lo usa retencion.service.eliminar.
 */
export const eliminarSaldoInicial = async (tx, retencion) => {
  if (retencion.declarado) throw new ConflictError("El saldo inicial está incluido en un pago en bloque de retenciones: anule primero ese pago.");
  if (num(retencion.importePagado) > 0) throw new ConflictError(`El saldo inicial ya tiene el comprobante de retención ${retencion.numeroDocumento || ""}: quítelo primero (Quitar comprobante).`);
  const asientos = await tx.asientoContable.findMany({ where: { retencionId: retencion.id }, select: { id: true, numeroAsiento: true, estadoId: true } });
  const aprobado = asientos.find((a) => Number(a.estadoId) !== ESTADO_ASIENTO_CONTABLE.PENDIENTE);
  if (aprobado) throw new ConflictError(`El asiento ${aprobado.numeroAsiento} del saldo inicial ya no está pendiente: revíertalo desde Contabilidad antes de eliminar la retención.`);
  for (const a of asientos) {
    await tx.detalleAsientoContable.deleteMany({ where: { asientoContableId: a.id } });
    await tx.asientoContable.delete({ where: { id: a.id } });
  }
};

export default { crearSaldosIniciales, listarAsientos, regenerarAsiento, eliminarSaldoInicial };
