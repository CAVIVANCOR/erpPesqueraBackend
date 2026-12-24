import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, ConflictError, DatabaseError } from "../../utils/errors.js";
import { ESTADO_DEUDA_TRIBUTARIA_PENDIENTE } from "../../utils/planilla.constants.js";
import { ESTADO_DEUDA_TRIBUTARIA_ANULADA } from "../../utils/liquidacionImpuesto.constants.js";
import { ESTADO_RETENCION } from "../../utils/estados.constants.js";

/**
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * RETENCIONES DEL IGV: COMPROBANTE POR PROVEEDOR (paso A) Y PAGO A SUNAT EN BLOQUE (paso B)
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * Cada compra con retención tiene su registro de Retencion (importe requerido, saldo pendiente). La empresa paga al proveedor el NETO y, ya pagadas las facturas,
 * genera en SUNAT el COMPROBANTE DE RETENCIÓN (E001-168): uno por factura o uno para varias facturas DEL MISMO proveedor.
 *
 * PASO A · asignarComprobante: el N°, la fecha y (luego) el PDF del comprobante se aplican a N retenciones de un mismo proveedor, cuyas compras ya están pagadas por
 *   completo. La retención queda "cubierta" (importePagado = importeRequerido, saldo 0, estado VALIDADO): en una retención de compra eso significa "comprobante
 *   registrado" (ver retencionPercepcionPago.helper.js), NO "pagada a SUNAT".
 * PASO B · generarPagoEnBloque: antes de pagar, la empresa genera el PDT 626 y obtiene su N° de orden, la fecha de vencimiento y la constancia en PDF. Con esos datos se
 *   eligen los comprobantes a pagar y se crea UNA DeudaTributaria con la cuenta 401141 (IGV - régimen de retenciones). Esa deuda aparece en Tesorería Pendientes y se paga
 *   con el flujo normal de deudas tributarias (DEBE 401141 / HABER banco, un solo egreso). La compra ya acreditó 401141 al registrarse: crear la deuda NO genera asiento.
 *   La constancia del PDT se adjunta al pago (comprobante de la entidad recaudadora); el PDF del comprobante de retención de cada retención NO se toca.
 *
 * No hay un campo que enlace retención y deuda: las retenciones de un pago en bloque son las marcadas con periodoDeclaracion (AAAAMM) y con fechaDeclaracion IGUAL a la
 * fecha de generación de la deuda (se graban con el mismo instante); un mismo periodo puede tener más de una deuda. Revertir el pago NO borra el comprobante: la deuda
 * vuelve a quedar pendiente. La retención de compra está siempre en soles (aunque la factura sea en dólares). Sin interés moratorio: se paga por su importe.
 */

export const CUENTA_DEUDA_RETENCION_IGV = "401141";
const PERIODO = /^(\d{4})-(0[1-9]|1[0-2])$/;
const TOLERANCIA_DIFERENCIA_PDT = 1; // el PDT puede redondear a soles enteros: se admite hasta 1 sol de diferencia
const TOLERANCIA_SALDO = 0.005;
const MODULO_TESORERIA = "TESORERIA";
const CODIGO_SUNAT_COMPROBANTE_RETENCION = "20";
// Compras de periodos de regularización (anteriores al 01/01/2027, medianoche de Perú): se puede asignar el comprobante aunque la compra no figure pagada por completo,
// con una confirmación del usuario. Desde esa fecha la compra DEBE estar pagada por completo al proveedor (se bloquea).
const FECHA_CORTE_EXIGE_PAGO = new Date(Date.UTC(2027, 0, 1, 5));

const manejarError = (err, accion) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${accion}`, err.message);
  throw err;
};

const num = (v) => Number(v ?? 0);
const r2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
const unicos = (lista) => [...new Set(lista.map(String))];

const parsearPeriodo = (periodo) => {
  const coincidencia = PERIODO.exec(String(periodo || ""));
  if (!coincidencia) throw new ValidationError("Indique el periodo del PDT 626 con el formato AAAA-MM (por ejemplo 2026-01).");
  const anio = Number(coincidencia[1]);
  const mes = Number(coincidencia[2]);
  return { anio, mes, texto: `${anio}-${String(mes).padStart(2, "0")}`, clave: `${anio}${String(mes).padStart(2, "0")}` };
};

const buscarTipoDeuda = async () => {
  const tipo = await prisma.tipoDeudaTributaria.findFirst({ where: { activo: true, cuentaContable: { codigoCuenta: CUENTA_DEUDA_RETENCION_IGV } }, orderBy: { id: "asc" } });
  if (!tipo) {
    throw new ValidationError(`No existe un tipo de deuda tributaria activo con la cuenta ${CUENTA_DEUDA_RETENCION_IGV} (IGV - régimen de retenciones): créelo o asígnele esa cuenta en Maestros > Tipos de Deuda Tributaria.`);
  }
  return tipo;
};

const validarEmpresa = (empresaId) => {
  if (!empresaId) throw new ValidationError("Seleccione la empresa de las retenciones.");
};

const listaIds = (retencionIds) => {
  const ids = unicos(Array.isArray(retencionIds) ? retencionIds : []);
  if (ids.length === 0) throw new ValidationError("Seleccione al menos una retención.");
  return ids.map((id) => BigInt(id));
};

/** Retenciones incluidas en un pago en bloque: mismo periodo y misma fecha (instante) que la fecha de generación de la deuda. */
export const filtroRetencionesDeclaracion = (deuda) => ({
  empresaId: deuda.empresaId,
  origenOperacionComprasVentas: true,
  declarado: true,
  periodoDeclaracion: String(deuda.periodo).replace("-", ""),
  fechaDeclaracion: deuda.fechaGeneracion,
});

// Una retención de saldo inicial no tiene orden de compra: se nombra por la factura de origen
const etiquetaCompra = (r) => r.numeroDocumentoOrigen || r.ordenCompra?.numeroDocumentoFinal || r.ordenCompra?.numeroDocumento || `retención ${r.id}`;

// ── PASO A · Comprobante de retención por proveedor ─────────────────────────────────────────────────────────────────────────────────

/**
 * Aplica el N° y la fecha del comprobante de retención a N retenciones del MISMO proveedor. Exige que las compras ya estén pagadas por completo al proveedor
 * (la retención se aplica sobre lo pagado) y que ninguna tenga ya un comprobante. El PDF se adjunta después con el adjunto genérico (ver sincronizarPdfComprobante).
 */
export async function asignarComprobante({ retencionIds, numeroDocumento, fechaEmision, confirmarSinPago = false, usuarioId }) {
  try {
    const ids = listaIds(retencionIds);
    const numero = String(numeroDocumento || "").trim().toUpperCase();
    if (!numero) throw new ValidationError("Escriba el N° del comprobante de retención que generó en SUNAT (por ejemplo E001-168).");
    if (numero.length > 40) throw new ValidationError("El N° del comprobante de retención no puede pasar de 40 caracteres.");
    const fecha = fechaEmision ? new Date(fechaEmision) : null;
    if (!fecha || Number.isNaN(fecha.getTime())) throw new ValidationError("Indique la fecha de emisión del comprobante de retención.");

    const retenciones = await prisma.retencion.findMany({
      where: { id: { in: ids } },
      include: { entidadComercial: { select: { razonSocial: true } }, ordenCompra: { select: { numeroDocumento: true, numeroDocumentoFinal: true, fechaDocumento: true, fechaFacturacion: true } } },
    });
    if (retenciones.length !== ids.length) throw new NotFoundError("Alguna de las retenciones elegidas no existe: recargue la lista.");
    if (retenciones.some((r) => !r.origenOperacionComprasVentas)) {
      throw new ValidationError("Solo se asigna comprobante a retenciones de COMPRAS: la lista incluye retenciones de ventas (las que le hicieron a la empresa).");
    }
    if (unicos(retenciones.map((r) => r.empresaId)).length > 1) throw new ValidationError("Las retenciones elegidas son de empresas distintas.");
    const proveedores = unicos(retenciones.map((r) => r.entidadComercialId));
    if (proveedores.length > 1) {
      const nombres = unicos(retenciones.map((r) => r.entidadComercial?.razonSocial || r.entidadComercialId));
      throw new ValidationError(`Un comprobante de retención es de un solo proveedor: la selección mezcla ${nombres.join(", ")}.`);
    }

    const enBloque = retenciones.filter((r) => r.declarado);
    if (enBloque.length > 0) throw new ConflictError(`Ya están incluidas en un pago en bloque: ${enBloque.map(etiquetaCompra).join(", ")}.`);
    const conComprobante = retenciones.filter((r) => num(r.importePagado) > 0);
    if (conComprobante.length > 0) {
      throw new ConflictError(`Ya tienen comprobante de retención (${unicos(conComprobante.map((r) => r.numeroDocumento)).join(", ")}): ${conComprobante.map(etiquetaCompra).join(", ")}. Quítelo primero si debe cambiarlo.`);
    }

    // La retención se aplica sobre lo pagado: cada compra debe estar pagada por completo al proveedor
    const cuentas = await prisma.cuentaPorPagar.findMany({
      where: { ordenCompraId: { in: retenciones.map((r) => r.ordenCompraId).filter(Boolean) } },
      select: { ordenCompraId: true, saldoPendiente: true },
    });
    const cuentaDe = new Map(cuentas.map((c) => [String(c.ordenCompraId), c]));
    // Los saldos iniciales no tienen compra ni cuenta por pagar: su factura ya se pagó antes del sistema
    const sinPagar = retenciones.filter((r) => {
      if (r.esSaldoInicial) return false;
      const cuenta = cuentaDe.get(String(r.ordenCompraId));
      return !cuenta || num(cuenta.saldoPendiente) > TOLERANCIA_SALDO;
    });
    if (sinPagar.length > 0) {
      const fechaCompra = (r) => new Date(r.ordenCompra?.fechaFacturacion || r.ordenCompra?.fechaDocumento || 0);
      const bloqueadas = sinPagar.filter((r) => fechaCompra(r) >= FECHA_CORTE_EXIGE_PAGO);
      if (bloqueadas.length > 0) {
        throw new ValidationError(`Estas compras aún no están pagadas por completo al proveedor, por eso no se les puede asignar el comprobante de retención: ${bloqueadas.map(etiquetaCompra).join(", ")}. Pague primero el neto en Tesorería.`);
      }
      // Compras anteriores al corte (regularización): se avisa y el usuario confirma
      if (!confirmarSinPago) {
        const error = new ConflictError(`Estas compras aún no figuran pagadas por completo al proveedor: ${sinPagar.map(etiquetaCompra).join(", ")}. Se permite porque son compras anteriores al 01/01/2027 que se están regularizando; desde esa fecha la compra debe estar pagada. ¿Desea asignar el comprobante de todos modos?`);
        error.codigo = "RETENCION_COMPRA_SIN_PAGAR";
        error.problemas = sinPagar.map((r) => `${etiquetaCompra(r)} - saldo pendiente S/ ${num(cuentaDe.get(String(r.ordenCompraId))?.saldoPendiente).toFixed(2)}`);
        throw error;
      }
    }

    // El mismo N° no puede ser de otro proveedor (un comprobante es de un solo proveedor)
    const empresaId = retenciones[0].empresaId;
    const otroProveedor = await prisma.retencion.findFirst({
      where: { empresaId, origenOperacionComprasVentas: true, numeroDocumento: numero, importePagado: { gt: 0 }, entidadComercialId: { not: retenciones[0].entidadComercialId } },
      include: { entidadComercial: { select: { razonSocial: true } } },
    });
    if (otroProveedor) throw new ConflictError(`El comprobante ${numero} ya fue asignado a otro proveedor (${otroProveedor.entidadComercial?.razonSocial || otroProveedor.entidadComercialId}).`);

    const tipoComprobante = await prisma.tipoDocumento.findFirst({ where: { codigo: CODIGO_SUNAT_COMPROBANTE_RETENCION }, select: { id: true } });
    await prisma.$transaction(async (tx) => {
      for (const r of retenciones) {
        await tx.retencion.update({
          where: { id: r.id },
          data: {
            numeroDocumento: numero,
            fechaEmision: fecha,
            importePagado: r.importeRequerido,
            saldoPendiente: 0,
            estadoPagoId: ESTADO_RETENCION.VALIDADO,
            // El PDF no se toca: el usuario puede haberlo subido antes de asignar el comprobante (se copia a las demás con sincronizarPdfComprobante)
            ...(tipoComprobante && !r.tipoDocumentoId ? { tipoDocumentoId: tipoComprobante.id } : {}),
            ...(usuarioId ? { actualizadoPor: BigInt(usuarioId) } : {}),
          },
        });
      }
    });
    return {
      numeroDocumento: numero,
      cantidad: retenciones.length,
      total: r2(retenciones.reduce((a, r) => a + num(r.importeRequerido), 0)),
      primeraRetencionId: retenciones[0].id,
    };
  } catch (err) {
    manejarError(err, "asignar el comprobante de retención");
  }
}

/** Quita el comprobante (y su PDF) a retenciones que aún no están en un pago en bloque: vuelven a quedar pendientes. */
export async function quitarComprobante({ retencionIds, usuarioId }) {
  try {
    const ids = listaIds(retencionIds);
    const retenciones = await prisma.retencion.findMany({ where: { id: { in: ids } }, include: { ordenCompra: { select: { numeroDocumento: true, numeroDocumentoFinal: true } } } });
    if (retenciones.length !== ids.length) throw new NotFoundError("Alguna de las retenciones elegidas no existe: recargue la lista.");
    const sin = retenciones.filter((r) => !(num(r.importePagado) > 0));
    if (sin.length > 0) throw new ValidationError(`No tienen comprobante de retención: ${sin.map(etiquetaCompra).join(", ")}.`);
    const enBloque = retenciones.filter((r) => r.declarado);
    if (enBloque.length > 0) {
      throw new ConflictError(`Ya están incluidas en un pago en bloque (${enBloque.map(etiquetaCompra).join(", ")}): anule primero ese pago en bloque.`);
    }
    await prisma.$transaction(async (tx) => {
      for (const r of retenciones) {
        await tx.retencion.update({
          where: { id: r.id },
          data: {
            numeroDocumento: null, fechaEmision: null, importePagado: 0, saldoPendiente: r.importeRequerido, estadoPagoId: ESTADO_RETENCION.PENDIENTE, urlComprobantePdf: null,
            ...(usuarioId ? { actualizadoPor: BigInt(usuarioId) } : {}),
          },
        });
      }
    });
    return { cantidad: retenciones.length };
  } catch (err) {
    manejarError(err, "quitar el comprobante de retención");
  }
}

/**
 * El adjunto genérico guarda el PDF solo en la retención indicada: se copia a las demás que comparten el mismo comprobante (misma empresa, proveedor y N°).
 * url null = el adjunto se eliminó.
 */
export async function sincronizarPdfComprobante(retencionId) {
  try {
    const origen = await prisma.retencion.findUnique({ where: { id: BigInt(retencionId) } });
    if (!origen) throw new NotFoundError("La retención no existe.");
    if (!origen.numeroDocumento || !(num(origen.importePagado) > 0)) return { actualizadas: 0 };
    const { count } = await prisma.retencion.updateMany({
      where: {
        id: { not: origen.id },
        empresaId: origen.empresaId,
        origenOperacionComprasVentas: true,
        entidadComercialId: origen.entidadComercialId,
        numeroDocumento: origen.numeroDocumento,
        importePagado: { gt: 0 },
      },
      data: { urlComprobantePdf: origen.urlComprobantePdf || null },
    });
    return { actualizadas: count };
  } catch (err) {
    manejarError(err, "copiar el PDF del comprobante de retención");
  }
}

// ── PASO B · Pago a SUNAT en bloque ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Comprobantes de retención ya registrados y aún no incluidos en un pago a SUNAT, agrupados por proveedor y N° de comprobante. */
export async function comprobantesPendientes({ empresaId }) {
  try {
    validarEmpresa(empresaId);
    const retenciones = await prisma.retencion.findMany({
      where: { empresaId: BigInt(empresaId), origenOperacionComprasVentas: true, declarado: false, importePagado: { gt: 0 }, numeroDocumento: { not: null } },
      include: { entidadComercial: { select: { razonSocial: true, numeroDocumento: true } } },
      orderBy: [{ fechaEmision: "asc" }, { id: "asc" }],
    });
    const grupos = new Map();
    for (const r of retenciones) {
      const clave = `${r.entidadComercialId}|${r.numeroDocumento}`;
      const g = grupos.get(clave) || {
        clave, entidadComercialId: r.entidadComercialId, proveedor: r.entidadComercial?.razonSocial || null, rucProveedor: r.entidadComercial?.numeroDocumento || null,
        numeroDocumento: r.numeroDocumento, fechaEmision: r.fechaEmision, cantidad: 0, importe: 0, retencionIds: [], conPdf: true,
      };
      g.cantidad += 1;
      g.importe = r2(g.importe + num(r.importePagado));
      g.retencionIds.push(r.id);
      g.conPdf = g.conPdf && !!r.urlComprobantePdf;
      grupos.set(clave, g);
    }
    return [...grupos.values()];
  } catch (err) {
    manejarError(err, "consultar los comprobantes de retención pendientes de pago");
  }
}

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

/** Pagos en bloque de retenciones de la empresa (deudas 401141 no anuladas), el más reciente primero. */
export async function listar({ empresaId }) {
  try {
    validarEmpresa(empresaId);
    const tipo = await buscarTipoDeuda();
    const deudas = await prisma.deudaTributaria.findMany({
      // Solo las generadas por este proceso (periodo AAAA-MM); los saldos iniciales de la misma cuenta no se listan ni se pueden anular aquí
      where: { empresaId: BigInt(empresaId), tipoDeudaId: tipo.id, esSaldoInicial: false, periodo: { contains: "-" }, estadoId: { not: ESTADO_DEUDA_TRIBUTARIA_ANULADA } },
      orderBy: [{ periodo: "desc" }, { id: "desc" }],
    });
    return await Promise.all(deudas.map(resumenDeclaracion));
  } catch (err) {
    manejarError(err, "listar los pagos en bloque de retenciones");
  }
}

/**
 * Genera la deuda tributaria del PDT 626 con los comprobantes elegidos (retencionIds: todas las retenciones de cada comprobante). El N° de orden, el vencimiento
 * y el periodo los escribe el usuario con lo que obtuvo en SUNAT. montoDeclarado es opcional (total del PDT si redondea): máximo 1 sol de diferencia.
 */
export async function generarPagoEnBloque({ empresaId, periodo, numeroDeclaracion, fechaVencimiento, montoDeclarado, retencionIds, usuarioId }) {
  try {
    validarEmpresa(empresaId);
    const p = parsearPeriodo(periodo);
    const numero = String(numeroDeclaracion || "").trim().toUpperCase();
    if (!numero) throw new ValidationError("Escriba el N° de orden del PDT 626 que obtuvo en SUNAT.");
    const vencimiento = fechaVencimiento ? new Date(fechaVencimiento) : null;
    if (!vencimiento || Number.isNaN(vencimiento.getTime())) throw new ValidationError("Indique la fecha de vencimiento que muestra el PDT 626.");
    const ids = listaIds(retencionIds);
    const tipo = await buscarTipoDeuda();

    const repetida = await prisma.deudaTributaria.findFirst({
      where: { empresaId: BigInt(empresaId), tipoDeudaId: tipo.id, periodo: p.texto, numeroDeclaracion: numero, estadoId: { not: ESTADO_DEUDA_TRIBUTARIA_ANULADA } },
      select: { id: true },
    });
    if (repetida) throw new ConflictError(`El PDT 626 N° ${numero} ya fue registrado para ${p.texto} (deuda ${repetida.id}). Anúlelo primero si debe rehacerlo.`);

    const elegidas = await prisma.retencion.findMany({ where: { id: { in: ids } }, select: { id: true, empresaId: true, origenOperacionComprasVentas: true, declarado: true, importePagado: true, numeroDocumento: true, entidadComercialId: true } });
    if (elegidas.length !== ids.length) throw new NotFoundError("Alguna de las retenciones elegidas no existe: recargue la lista.");
    const invalida = elegidas.find((r) => String(r.empresaId) !== String(empresaId) || !r.origenOperacionComprasVentas || r.declarado || !(num(r.importePagado) > 0) || !r.numeroDocumento);
    if (invalida) throw new ValidationError(`La retención ${invalida.id} ya no está disponible para pagar (sin comprobante, ya incluida en otro pago o de otra empresa): recargue la lista.`);
    // Un comprobante se paga completo: si se elige una de sus retenciones deben venir todas
    for (const clave of unicos(elegidas.map((r) => `${r.entidadComercialId}|${r.numeroDocumento}`))) {
      const [entidadId, numeroComprobante] = clave.split("|");
      const faltantes = await prisma.retencion.count({
        where: { empresaId: BigInt(empresaId), origenOperacionComprasVentas: true, declarado: false, importePagado: { gt: 0 }, entidadComercialId: BigInt(entidadId), numeroDocumento: numeroComprobante, id: { notIn: ids } },
      });
      if (faltantes > 0) throw new ValidationError(`El comprobante ${numeroComprobante} tiene ${faltantes} retención(es) más: se paga completo, no se puede elegir solo una parte.`);
    }

    const [moneda, modulo, periodoContable] = await Promise.all([
      prisma.moneda.findFirst({ where: { codigoSunat: "PEN" } }),
      prisma.moduloSistema.findFirst({ where: { nombre: MODULO_TESORERIA }, select: { id: true } }),
      prisma.periodoContable.findFirst({ where: { empresaId: BigInt(empresaId), anio: p.anio, mes: p.mes }, select: { id: true } }),
    ]);
    if (!moneda) throw new ValidationError("No existe la moneda PEN (soles) en el catálogo de monedas.");

    const total = r2(elegidas.reduce((a, r) => a + num(r.importePagado), 0));
    const monto = montoDeclarado !== undefined && montoDeclarado !== null && montoDeclarado !== "" ? r2(montoDeclarado) : total;
    if (!(monto > 0)) throw new ValidationError("El importe del PDT 626 debe ser mayor a cero.");
    if (Math.abs(monto - total) > TOLERANCIA_DIFERENCIA_PDT) {
      throw new ValidationError(`El importe del PDT 626 (${monto.toFixed(2)}) no coincide con la suma de los comprobantes elegidos (${total.toFixed(2)}): la diferencia máxima admitida es ${TOLERANCIA_DIFERENCIA_PDT.toFixed(2)}. Revise los comprobantes elegidos o el importe digitado.`);
    }

    // La deuda y las retenciones se graban con el MISMO instante: es lo que las enlaza (ver filtroRetencionesDeclaracion)
    const ahora = new Date();
    const deuda = await prisma.$transaction(async (tx) => {
      const creada = await tx.deudaTributaria.create({
        data: {
          empresaId: BigInt(empresaId), tipoDeudaId: tipo.id, moduloOrigenId: modulo?.id ?? null, origenId: null, periodo: p.texto,
          fechaGeneracion: ahora, fechaVencimiento: vencimiento, numeroDeclaracion: numero, montoPagadoAnterior: 0, montoOriginal: monto, montoPagado: 0, saldoPendiente: monto,
          monedaId: moneda.id, estadoId: ESTADO_DEUDA_TRIBUTARIA_PENDIENTE, esSaldoInicial: false, fechaContable: ahora, periodoContableId: periodoContable?.id ?? null,
          observaciones: `PDT 626 RETENCIONES IGV ${p.texto} - ${elegidas.length} RETENCION(ES) POR ${total.toFixed(2)}${monto !== total ? ` - IMPORTE DEL PDT ${monto.toFixed(2)}` : ""}`,
          creadoPor: usuarioId ? BigInt(usuarioId) : null,
        },
      });
      await tx.retencion.updateMany({ where: { id: { in: ids } }, data: { declarado: true, periodoDeclaracion: p.clave, fechaDeclaracion: ahora } });
      return creada;
    });
    return await resumenDeclaracion(deuda);
  } catch (err) {
    manejarError(err, "generar el pago en bloque de retenciones");
  }
}

/** Anular: solo un pago en bloque sin pagos. La deuda queda ANULADA con saldo 0 (no aparece en Tesorería) y sus retenciones vuelven a quedar con comprobante, sin pagar. */
export async function anular({ deudaId, motivo, usuarioId }) {
  try {
    if (!String(motivo || "").trim()) throw new ValidationError("Indique el motivo de la anulación.");
    const deuda = await prisma.deudaTributaria.findUnique({ where: { id: BigInt(deudaId) }, include: { tipoDeuda: { include: { cuentaContable: { select: { codigoCuenta: true } } } } } });
    if (!deuda) throw new NotFoundError("El pago en bloque de retenciones no existe.");
    if (deuda.tipoDeuda?.cuentaContable?.codigoCuenta !== CUENTA_DEUDA_RETENCION_IGV) throw new ValidationError(`La deuda ${deuda.id} no es de retenciones (cuenta ${CUENTA_DEUDA_RETENCION_IGV}).`);
    if (deuda.esSaldoInicial || !PERIODO.test(deuda.periodo)) throw new ValidationError(`La deuda ${deuda.id} (periodo ${deuda.periodo}) no fue generada por el pago en bloque de retenciones: no se puede anular desde aquí.`);
    if (Number(deuda.estadoId) === ESTADO_DEUDA_TRIBUTARIA_ANULADA) throw new ConflictError("El pago en bloque ya está anulado.");
    const pagos = await prisma.pagoDeudaTributaria.count({ where: { deudaTributariaId: deuda.id } });
    if (pagos > 0 || num(deuda.montoPagado) > 0 || num(deuda.saldoPendiente) !== num(deuda.montoOriginal)) {
      throw new ConflictError(`La deuda del PDT ${deuda.numeroDeclaracion || deuda.periodo} ya tiene pagos registrados: revierta primero esos pagos en Tesorería para anularla.`);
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
    manejarError(err, "anular el pago en bloque de retenciones");
  }
}

export default { asignarComprobante, quitarComprobante, sincronizarPdfComprobante, comprobantesPendientes, listar, generarPagoEnBloque, anular };
