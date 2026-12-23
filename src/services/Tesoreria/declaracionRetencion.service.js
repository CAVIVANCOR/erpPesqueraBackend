import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, ConflictError, DatabaseError } from "../../utils/errors.js";
import { ESTADO_DEUDA_TRIBUTARIA_PENDIENTE } from "../../utils/planilla.constants.js";
import { ESTADO_DEUDA_TRIBUTARIA_ANULADA } from "../../utils/liquidacionImpuesto.constants.js";
import { ESTADO_RETENCION } from "../../utils/estados.constants.js";

/**
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * DECLARACIÓN MENSUAL DE RETENCIONES DEL IGV (PDT 626)
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * Cada compra con retención tiene su registro de Retencion (importe requerido, saldo pendiente). La empresa paga al proveedor el NETO y la retención es una
 * deuda con SUNAT que se declara en el PDT 626 UNA VEZ AL MES y se paga con un solo importe y un solo comprobante.
 *
 * CICLO:
 *   1. Declarar (esta pantalla): se eligen las retenciones PENDIENTES (sin comprobante, saldo completo) de las compras del mes y se crea UNA DeudaTributaria
 *      con la cuenta 401141 (IGV - régimen de retenciones). La compra ya acreditó 401141 al registrarse: crear la deuda NO genera asiento.
 *   2. Pagar (Tesorería Pendientes, flujo normal de deudas tributarias): DEBE 401141 / HABER banco, un solo egreso. Al cancelar la deuda por completo se pide el
 *      N° y la fecha del comprobante de retención, y se aplican a TODAS las retenciones de la declaración (cubrirRetencionesDeclaracion). El PDF que entrega SUNAT
 *      se adjunta al pago y se copia a cada retención al sincronizar los adjuntos (copiarPdfARetenciones).
 *   3. Revertir el pago: las retenciones vuelven a quedar pendientes y sin comprobante (liberarRetencionesDeclaracion).
 *
 * El mes se agrupa por la FECHA DE LA COMPRA ("compras de enero"). Una retención sin pago a SUNAT tiene importePagado = 0 y saldoPendiente = importeRequerido;
 * al pagarse queda cubierta (importePagado = importeRequerido, saldo 0, estado VALIDADO), igual que cuando el comprobante se registra al pagar al proveedor.
 *
 * No hay un campo que enlace retención y deuda: las retenciones de una declaración son las marcadas con periodoDeclaracion (AAAAMM) y con fechaDeclaracion
 * IGUAL a la fecha de generación de la deuda (se graban con el mismo instante), de modo que un mismo mes puede tener más de una declaración.
 * La retención de compra está siempre en soles (aunque la factura sea en dólares). Sin interés moratorio: la deuda se paga por su importe.
 */

export const CUENTA_DEUDA_RETENCION_IGV = "401141";
const PERIODO = /^(\d{4})-(0[1-9]|1[0-2])$/;
const TOLERANCIA_DIFERENCIA_PDT = 1; // el PDT puede redondear a soles enteros: se admite hasta 1 sol de diferencia
const MODULO_TESORERIA = "TESORERIA";
const CODIGO_SUNAT_COMPROBANTE_RETENCION = "20";

const manejarError = (err, accion) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${accion}`, err.message);
  throw err;
};

const num = (v) => Number(v ?? 0);
const r2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

const parsearPeriodo = (periodo) => {
  const coincidencia = PERIODO.exec(String(periodo || ""));
  if (!coincidencia) throw new ValidationError("Indique el periodo de las retenciones con el formato AAAA-MM (por ejemplo 2026-01).");
  const anio = Number(coincidencia[1]);
  const mes = Number(coincidencia[2]);
  // Las fechas se guardan a medianoche de Perú (UTC-5, sin horario de verano): el mes va de 05:00 UTC del día 1 a 05:00 UTC del día 1 siguiente
  return { anio, mes, texto: `${anio}-${String(mes).padStart(2, "0")}`, clave: `${anio}${String(mes).padStart(2, "0")}`, desde: new Date(Date.UTC(anio, mes - 1, 1, 5)), hasta: new Date(Date.UTC(anio, mes, 1, 5)) };
};

const buscarTipoDeuda = async () => {
  const tipo = await prisma.tipoDeudaTributaria.findFirst({ where: { activo: true, cuentaContable: { codigoCuenta: CUENTA_DEUDA_RETENCION_IGV } }, orderBy: { id: "asc" } });
  if (!tipo) {
    throw new ValidationError(`No existe un tipo de deuda tributaria activo con la cuenta ${CUENTA_DEUDA_RETENCION_IGV} (IGV - régimen de retenciones): créelo o asígnele esa cuenta en Maestros > Tipos de Deuda Tributaria.`);
  }
  return tipo;
};

const validarEmpresa = (empresaId) => {
  if (!empresaId) throw new ValidationError("Seleccione la empresa de la declaración de retenciones.");
};

// ── Reconocimiento de una declaración y de sus retenciones (lo usan el pago, la reversión y la sincronización de adjuntos) ──────────────────

/** La deuda es una declaración de retenciones de este proceso (cuenta 401141, periodo AAAA-MM, no saldo inicial). Requiere tipoDeuda.cuentaContable cargado. */
export const esDeclaracionRetencion = (deuda) =>
  deuda?.tipoDeuda?.cuentaContable?.codigoCuenta === CUENTA_DEUDA_RETENCION_IGV && !deuda.esSaldoInicial && PERIODO.test(String(deuda.periodo || ""));

/** Retenciones incluidas en una declaración: mismo periodo y misma fecha (instante) de declaración que la fecha de generación de la deuda. */
export const filtroRetencionesDeclaracion = (deuda) => ({
  empresaId: deuda.empresaId,
  origenOperacionComprasVentas: true,
  declarado: true,
  periodoDeclaracion: String(deuda.periodo).replace("-", ""),
  fechaDeclaracion: deuda.fechaGeneracion,
});

const cargarDeuda = (db, deudaId) =>
  db.deudaTributaria.findUnique({ where: { id: BigInt(deudaId) }, include: { tipoDeuda: { include: { cuentaContable: { select: { codigoCuenta: true } } } } } });

/**
 * Al cancelar por completo la declaración: aplica el comprobante de retención (N° y fecha, uno solo para todo el pago) a TODAS sus retenciones y las deja cubiertas.
 * Corre dentro de la transacción del pago. Devuelve cuántas retenciones actualizó.
 */
export const cubrirRetencionesDeclaracion = async (tx, deuda, { numeroDocumento, fechaEmision }) => {
  const retenciones = await tx.retencion.findMany({ where: filtroRetencionesDeclaracion(deuda), select: { id: true, importeRequerido: true, tipoDocumentoId: true } });
  if (retenciones.length === 0) return 0;
  const tipoComprobante = await tx.tipoDocumento.findFirst({ where: { codigo: CODIGO_SUNAT_COMPROBANTE_RETENCION }, select: { id: true } });
  for (const retencion of retenciones) {
    await tx.retencion.update({
      where: { id: retencion.id },
      data: {
        numeroDocumento,
        fechaEmision,
        importePagado: retencion.importeRequerido,
        saldoPendiente: 0,
        estadoPagoId: ESTADO_RETENCION.VALIDADO,
        ...(tipoComprobante && !retencion.tipoDocumentoId ? { tipoDocumentoId: tipoComprobante.id } : {}),
      },
    });
  }
  return retenciones.length;
};

/** Al revertir un pago de la declaración: sus retenciones vuelven a quedar pendientes, sin comprobante ni PDF. Idempotente. */
export const liberarRetencionesDeclaracion = async (tx, deudaId) => {
  const deuda = await cargarDeuda(tx, deudaId);
  if (!esDeclaracionRetencion(deuda)) return 0;
  const retenciones = await tx.retencion.findMany({ where: filtroRetencionesDeclaracion(deuda), select: { id: true, importeRequerido: true } });
  for (const retencion of retenciones) {
    await tx.retencion.update({
      where: { id: retencion.id },
      data: { numeroDocumento: null, fechaEmision: null, importePagado: 0, saldoPendiente: retencion.importeRequerido, estadoPagoId: ESTADO_RETENCION.PENDIENTE, urlComprobantePdf: null },
    });
  }
  return retenciones.length;
};

/** Copia el PDF del comprobante (el adjunto del pago) a cada retención de la declaración. url null = el adjunto se eliminó. */
export const copiarPdfARetenciones = async (db, deudaId, url) => {
  const deuda = await cargarDeuda(db, deudaId);
  if (!esDeclaracionRetencion(deuda)) return 0;
  const { count } = await db.retencion.updateMany({ where: filtroRetencionesDeclaracion(deuda), data: { urlComprobantePdf: url || null } });
  return count;
};

// ── Declaración ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Estado del pago al proveedor de la compra (para que el usuario revise qué retenciones corresponde declarar). */
const estadoPagoProveedor = (cxp) => {
  if (!cxp) return "SIN CxP";
  if (num(cxp.saldoPendiente) <= 0.005) return "PAGADA";
  return num(cxp.montoPagado) > 0 ? "PARCIAL" : "SIN PAGO";
};

const condicionCandidatas = (empresaId, p) => ({
  empresaId: BigInt(empresaId),
  origenOperacionComprasVentas: true,
  declarado: false,
  importePagado: 0,
  saldoPendiente: { gt: 0 },
  ordenCompra: { fechaDocumento: { gte: p.desde, lt: p.hasta } },
});

const resumenDeclaracion = async (deuda) => ({
  id: deuda.id,
  periodo: deuda.periodo,
  numeroDeclaracion: deuda.numeroDeclaracion,
  fechaVencimiento: deuda.fechaVencimiento,
  montoOriginal: num(deuda.montoOriginal),
  montoPagado: num(deuda.montoPagado),
  saldoPendiente: num(deuda.saldoPendiente),
  estadoId: deuda.estadoId,
  cantidadRetenciones: await prisma.retencion.count({ where: filtroRetencionesDeclaracion(deuda) }),
});

/** Retenciones pendientes de las compras del mes, con el estado de pago de cada compra al proveedor, y el vencimiento del cronograma. */
export async function previsualizar({ empresaId, periodo }) {
  try {
    validarEmpresa(empresaId);
    const p = parsearPeriodo(periodo);
    const [retenciones, cronograma] = await Promise.all([
      prisma.retencion.findMany({
        where: condicionCandidatas(empresaId, p),
        include: {
          entidadComercial: { select: { razonSocial: true, numeroDocumento: true } },
          ordenCompra: { select: { id: true, numeroDocumento: true, numeroDocumentoFinal: true, fechaDocumento: true } },
        },
        orderBy: [{ id: "asc" }],
      }),
      prisma.cronogramaVencimiento.findUnique({ where: { empresaId_anio_mes: { empresaId: BigInt(empresaId), anio: p.anio, mes: p.mes } } }),
    ]);
    const cuentas = await prisma.cuentaPorPagar.findMany({
      where: { ordenCompraId: { in: retenciones.map((r) => r.ordenCompraId).filter(Boolean) } },
      select: { ordenCompraId: true, montoPagado: true, saldoPendiente: true },
    });
    const cuentaDe = new Map(cuentas.map((c) => [String(c.ordenCompraId), c]));
    const filas = retenciones
      .map((r) => ({
        id: r.id,
        proveedor: r.entidadComercial?.razonSocial || null,
        rucProveedor: r.entidadComercial?.numeroDocumento || null,
        documentoCompra: r.ordenCompra?.numeroDocumentoFinal || r.ordenCompra?.numeroDocumento || null,
        fechaCompra: r.ordenCompra?.fechaDocumento || null,
        pagoProveedor: estadoPagoProveedor(cuentaDe.get(String(r.ordenCompraId))),
        importe: r2(r.saldoPendiente),
      }))
      .sort((a, b) => String(a.fechaCompra).localeCompare(String(b.fechaCompra)) || Number(a.id) - Number(b.id));
    return {
      periodo: p.texto,
      retenciones: filas,
      total: r2(filas.reduce((a, f) => a + f.importe, 0)),
      fechaVencimientoCronograma: cronograma?.fechaVencimiento ?? null,
    };
  } catch (err) {
    manejarError(err, "consultar las retenciones del periodo");
  }
}

/** Declaraciones de retenciones de la empresa (deudas 401141 no anuladas), la más reciente primero. */
export async function listar({ empresaId }) {
  try {
    validarEmpresa(empresaId);
    const tipo = await buscarTipoDeuda();
    const deudas = await prisma.deudaTributaria.findMany({
      // Solo las declaraciones de este proceso (periodo AAAA-MM); los saldos iniciales de la misma cuenta no se listan ni se pueden anular aquí
      where: { empresaId: BigInt(empresaId), tipoDeudaId: tipo.id, esSaldoInicial: false, periodo: { contains: "-" }, estadoId: { not: ESTADO_DEUDA_TRIBUTARIA_ANULADA } },
      orderBy: [{ periodo: "desc" }, { id: "desc" }],
    });
    return await Promise.all(deudas.map(resumenDeclaracion));
  } catch (err) {
    manejarError(err, "listar las declaraciones de retenciones");
  }
}

/**
 * Declarar: congela las retenciones elegidas (retencionIds; sin ellas, todas las pendientes del mes) y crea la deuda tributaria que se paga en Tesorería.
 * montoDeclarado es opcional (el total del PDT 626 si el formulario redondea): no puede apartarse más de 1 sol de la suma de retenciones.
 */
export async function declarar({ empresaId, periodo, numeroDeclaracion, fechaVencimiento, montoDeclarado, retencionIds, usuarioId }) {
  try {
    validarEmpresa(empresaId);
    const p = parsearPeriodo(periodo);
    const numero = String(numeroDeclaracion || "").trim().toUpperCase();
    if (!numero) throw new ValidationError("Escriba el número de orden de la declaración (PDT 626) que obtuvo en SUNAT.");
    const tipo = await buscarTipoDeuda();
    const repetida = await prisma.deudaTributaria.findFirst({
      where: { empresaId: BigInt(empresaId), tipoDeudaId: tipo.id, periodo: p.texto, numeroDeclaracion: numero, estadoId: { not: ESTADO_DEUDA_TRIBUTARIA_ANULADA } },
      select: { id: true },
    });
    if (repetida) throw new ConflictError(`El PDT 626 N° ${numero} ya fue registrado para ${p.texto} (deuda ${repetida.id}). Anúlelo primero si debe rehacerlo.`);

    const candidatas = await prisma.retencion.findMany({ where: condicionCandidatas(empresaId, p), select: { id: true, saldoPendiente: true } });
    const idsElegidos = Array.isArray(retencionIds) && retencionIds.length > 0 ? retencionIds.map(String) : null;
    const retenciones = idsElegidos ? candidatas.filter((r) => idsElegidos.includes(String(r.id))) : candidatas;
    if (idsElegidos && retenciones.length !== new Set(idsElegidos).size) {
      throw new ValidationError(`Alguna retención elegida ya no está pendiente en ${p.texto} (fue declarada o pertenece a otro mes): recargue la lista.`);
    }
    if (retenciones.length === 0) {
      throw new ValidationError(`No hay retenciones pendientes de declarar de las compras de ${p.texto}.`);
    }

    const [cronograma, moneda, modulo, periodoContable] = await Promise.all([
      prisma.cronogramaVencimiento.findUnique({ where: { empresaId_anio_mes: { empresaId: BigInt(empresaId), anio: p.anio, mes: p.mes } } }),
      prisma.moneda.findFirst({ where: { codigoSunat: "PEN" } }),
      prisma.moduloSistema.findFirst({ where: { nombre: MODULO_TESORERIA }, select: { id: true } }),
      prisma.periodoContable.findFirst({ where: { empresaId: BigInt(empresaId), anio: p.anio, mes: p.mes }, select: { id: true } }),
    ]);
    if (!moneda) throw new ValidationError("No existe la moneda PEN (soles) en el catálogo de monedas.");

    const total = r2(retenciones.reduce((a, r) => a + num(r.saldoPendiente), 0));
    const monto = montoDeclarado !== undefined && montoDeclarado !== null && montoDeclarado !== "" ? r2(montoDeclarado) : total;
    if (!(monto > 0)) throw new ValidationError("El importe de la declaración debe ser mayor a cero.");
    if (Math.abs(monto - total) > TOLERANCIA_DIFERENCIA_PDT) {
      throw new ValidationError(`El importe del PDT 626 (${monto.toFixed(2)}) no coincide con la suma de las retenciones elegidas de ${p.texto} (${total.toFixed(2)}): la diferencia máxima admitida es ${TOLERANCIA_DIFERENCIA_PDT.toFixed(2)}. Revise las retenciones elegidas o el importe digitado.`);
    }

    // El vencimiento sale del cronograma tributario de la empresa; si no está cargado, el usuario lo escribe
    const vencimiento = fechaVencimiento ? new Date(fechaVencimiento) : cronograma?.fechaVencimiento;
    if (!vencimiento || Number.isNaN(vencimiento.getTime())) {
      throw new ValidationError(`No hay fecha de vencimiento cargada para ${String(p.mes).padStart(2, "0")}/${p.anio} en el cronograma tributario de la empresa: regístrela en Empresas > Vencimientos tributarios o escríbala en la declaración.`);
    }

    // La deuda y las retenciones se graban con el MISMO instante: es lo que las enlaza (ver filtroRetencionesDeclaracion)
    const ahora = new Date();
    const deuda = await prisma.$transaction(async (tx) => {
      const creada = await tx.deudaTributaria.create({
        data: {
          empresaId: BigInt(empresaId), tipoDeudaId: tipo.id, moduloOrigenId: modulo?.id ?? null, origenId: null, periodo: p.texto,
          fechaGeneracion: ahora, fechaVencimiento: vencimiento, numeroDeclaracion: numero, montoPagadoAnterior: 0, montoOriginal: monto, montoPagado: 0, saldoPendiente: monto,
          monedaId: moneda.id, estadoId: ESTADO_DEUDA_TRIBUTARIA_PENDIENTE, esSaldoInicial: false, fechaContable: ahora, periodoContableId: periodoContable?.id ?? null,
          observaciones: `DECLARACION DE RETENCIONES IGV (PDT 626) ${p.texto} - ${retenciones.length} RETENCION(ES) POR ${total.toFixed(2)}${monto !== total ? ` - IMPORTE DEL PDT ${monto.toFixed(2)}` : ""}`,
          creadoPor: usuarioId ? BigInt(usuarioId) : null,
        },
      });
      await tx.retencion.updateMany({
        where: { id: { in: retenciones.map((r) => r.id) } },
        data: { declarado: true, periodoDeclaracion: p.clave, fechaDeclaracion: ahora },
      });
      return creada;
    });
    return await resumenDeclaracion(deuda);
  } catch (err) {
    manejarError(err, "declarar las retenciones del periodo");
  }
}

/** Anular: solo una declaración sin pagos. La deuda queda ANULADA con saldo 0 (no aparece en Tesorería) y sus retenciones vuelven a estar sin declarar. */
export async function anular({ deudaId, motivo, usuarioId }) {
  try {
    if (!String(motivo || "").trim()) throw new ValidationError("Indique el motivo de la anulación de la declaración.");
    const deuda = await cargarDeuda(prisma, deudaId);
    if (!deuda) throw new NotFoundError("La declaración de retenciones no existe.");
    if (deuda.tipoDeuda?.cuentaContable?.codigoCuenta !== CUENTA_DEUDA_RETENCION_IGV) throw new ValidationError(`La deuda ${deuda.id} no es una declaración de retenciones (cuenta ${CUENTA_DEUDA_RETENCION_IGV}).`);
    if (deuda.esSaldoInicial || !PERIODO.test(deuda.periodo)) throw new ValidationError(`La deuda ${deuda.id} (periodo ${deuda.periodo}) no fue generada por la declaración de retenciones: no se puede anular desde aquí.`);
    if (Number(deuda.estadoId) === ESTADO_DEUDA_TRIBUTARIA_ANULADA) throw new ConflictError("La declaración ya está anulada.");
    const pagos = await prisma.pagoDeudaTributaria.count({ where: { deudaTributariaId: deuda.id } });
    if (pagos > 0 || num(deuda.montoPagado) > 0 || num(deuda.saldoPendiente) !== num(deuda.montoOriginal)) {
      throw new ConflictError(`La declaración ${deuda.periodo} ya tiene pagos registrados: revierta primero esos pagos en Tesorería para anularla.`);
    }
    await prisma.$transaction(async (tx) => {
      // Primero las retenciones (se reconocen por la fecha de generación de la deuda), luego la deuda
      await tx.retencion.updateMany({ where: filtroRetencionesDeclaracion(deuda), data: { declarado: false, periodoDeclaracion: null, fechaDeclaracion: null } });
      await tx.deudaTributaria.update({
        where: { id: deuda.id },
        data: {
          estadoId: ESTADO_DEUDA_TRIBUTARIA_ANULADA,
          saldoPendiente: 0,
          observaciones: `${deuda.observaciones || ""} | ANULADA: ${String(motivo).trim().toUpperCase()}`.slice(0, 2000),
          actualizadoPor: usuarioId ? BigInt(usuarioId) : null,
        },
      });
    });
    return { id: deuda.id, anulada: true };
  } catch (err) {
    manejarError(err, "anular la declaración de retenciones");
  }
}

export default { previsualizar, listar, declarar, anular };
