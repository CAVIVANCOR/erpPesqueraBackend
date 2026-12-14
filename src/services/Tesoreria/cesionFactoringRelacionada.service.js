import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, ConflictError, DatabaseError } from "../../utils/errors.js";
import { ESTADO_CUENTA_POR_PAGAR, ESTADO_CUOTA_PRESTAMO, ESTADO_PRESTAMO_BANCARIO } from "../../utils/estados.constants.js";
import { num, r2 } from "./letraCambioBase.service.js";
import { construirCuotasDeFacturas, TIPO_FACTORING } from "./facturasCuotaPrestamo.service.js";
import { desembolsarFactoringIndirectoEnTx } from "./factoringIndirectoPrestamo.service.js";
import { liquidarPorCobro } from "./factoringPrestamo.service.js";

/**
 * ═══════════════════════════════════════════════════════════
 * SERVICIO: CESIÓN DE FACTORING ENTRE EMPRESAS RELACIONADAS (intercompany)
 * ═══════════════════════════════════════════════════════════
 *
 * Cuando una empresa del grupo (cedente, p. ej. MEGUI) hace factoring con facturas emitidas a OTRA empresa del mismo ERP (deudora, p. ej. TK),
 * la deuda de la deudora debe pasar de la cedente al banco. Un solo hecho económico, registrado en las dos empresas y vinculado:
 *
 *   1. DESEMBOLSO en la cedente (operacionPrestamo.service.js) → se crea la cesión PENDIENTE (una por préstamo y empresa deudora) con una fila por
 *      factura, y se intenta vincular cada una con su cuenta por pagar en la deudora (por RUC de la cedente y número de documento).
 *   2. ACEPTACIÓN en la deudora (segregación de funciones: la deudora acepta, no se crea nada a sus espaldas). En UNA transacción: crea su préstamo de
 *      FACTORING INDIRECTO (una cuota por factura con el capital cedido) y lo desembolsa sin caja: DEBE 421201 proveedor / HABER 421203 banco.
 *      Si financia menos que el saldo de la factura (cesión parcial), el resto sigue por pagar a la cedente.
 *   3. La deudora PAGA la cuota al banco con el flujo normal de factoring indirecto.
 *   4. CIERRE en la cedente: aviso "su cliente relacionado pagó al banco" y, al aplicar, se registra la liquidación sin caja (el cliente pagó al banco).
 *
 * Reversión coherente (reversionOperacionCaja.service.js): revertir el desembolso de la cedente anula la cesión PENDIENTE o se bloquea si ya fue aceptada;
 * revertir el desembolso de la deudora devuelve la cesión a PENDIENTE y elimina el préstamo que la aceptación creó.
 */

const ESTADOS_CXP_NO_CEDIBLES = [ESTADO_CUENTA_POR_PAGAR.ANULADO, ESTADO_CUENTA_POR_PAGAR.CANJEADO];

const manejarError = (err, accion) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${accion}`, err.message);
  throw err;
};

const etiquetaCxC = (c) => c?.preFactura?.numeroDocumentoFinal || c?.preFactura?.numeroDocumento || c?.numeroPreFactura || `CxC ${c?.id}`;
const etiquetaCxP = (c) => c?.ordenCompra?.numeroDocumentoFinal || c?.ordenCompra?.numeroDocumento || c?.numeroOrdenCompra || `CxP ${c?.id}`;
const SELECT_PREFACTURA = { numeroDocumento: true, numeroDocumentoFinal: true };
const SELECT_ORDEN = { numeroDocumento: true, numeroDocumentoFinal: true };

/** Serie y correlativo normalizados ("E001-00001952" y "E001-1952" son el mismo documento). */
const normalizarDocumento = (texto) => {
  const limpio = String(texto || "").toUpperCase().replace(/\s+/g, "");
  const m = limpio.match(/^([A-Z0-9]+)-0*(\d+)$/);
  return m ? `${m[1]}-${m[2]}` : limpio;
};

/** Cuentas por pagar de la deudora que pueden vincularse con las facturas de una cedente (mismo proveedor por RUC, sin usar en otra cesión). */
async function candidatasCxP(db, { empresaDeudoraId, rucCedente, monedaId }) {
  return db.cuentaPorPagar.findMany({
    where: {
      empresaId: BigInt(empresaDeudoraId),
      proveedor: { numeroDocumento: String(rucCedente) },
      monedaId: BigInt(monedaId),
      estadoId: { notIn: ESTADOS_CXP_NO_CEDIBLES },
      saldoPendiente: { gt: 0 },
      cuotasPrestamoFactoringCompras: { none: {} },
      cesionesDet: { none: { cesion: { estado: { in: ["PENDIENTE", "ACEPTADA"] } } } },
    },
    include: { ordenCompra: { select: SELECT_ORDEN }, proveedor: { select: { id: true, razonSocial: true } } },
    orderBy: { id: "desc" },
    take: 500,
  });
}

// ════════════════════════════════════════════════════════════
// 1. CREACIÓN AL DESEMBOLSAR EN LA CEDENTE
// ════════════════════════════════════════════════════════════
/**
 * Crea (o reabre) las cesiones del desembolso de un factoring de ventas: una por empresa del grupo a la que se emitieron facturas.
 * Se ejecuta dentro de la transacción del desembolso: si algo falla, no queda nada a medias.
 * @param {Object} factoring resultado de prepararDesembolsoFactoring (facturas con cliente y capitalFinanciado)
 * @returns {Promise<Array>} resumen por empresa deudora para informar al usuario
 */
export async function registrarCesionesAlDesembolsar(tx, { prestamo, factoring, fechaDesembolso, usuarioId }) {
  const rucs = [...new Set(factoring.facturas.map((f) => f.cliente?.numeroDocumento).filter(Boolean).map(String))];
  if (rucs.length === 0) return [];
  const empresas = await tx.empresa.findMany({
    where: { ruc: { in: rucs }, id: { not: prestamo.empresaId } },
    select: { id: true, razonSocial: true, ruc: true },
  });
  if (empresas.length === 0) return [];
  const empresaCedente = await tx.empresa.findUnique({ where: { id: prestamo.empresaId }, select: { ruc: true } });

  const resumen = [];
  for (const deudora of empresas) {
    const facturas = factoring.facturas.filter((f) => String(f.cliente?.numeroDocumento) === String(deudora.ruc));
    if (facturas.length === 0) continue;
    const cuotas = await tx.cuotaPrestamo.findMany({
      where: { prestamoBancarioId: prestamo.id, cuentaPorCobrarId: { in: facturas.map((f) => f.id) } },
      select: { id: true, cuentaPorCobrarId: true },
    });
    const candidatas = await candidatasCxP(tx, { empresaDeudoraId: deudora.id, rucCedente: empresaCedente.ruc, monedaId: prestamo.monedaId });
    const usadas = new Set();

    // Si el préstamo se desembolsó, se revirtió y se volvió a desembolsar, la cesión anulada se reabre con el detalle nuevo
    const previa = await tx.cesionFactoringRelacionada.findUnique({
      where: { prestamoCedenteId_empresaDeudoraId: { prestamoCedenteId: prestamo.id, empresaDeudoraId: deudora.id } },
    });
    if (previa && previa.estado !== "ANULADA") continue;
    const cesion = previa
      ? await tx.cesionFactoringRelacionada.update({
          where: { id: previa.id },
          data: { estado: "PENDIENTE", fechaCesion: new Date(fechaDesembolso), prestamoDeudorId: null, aceptadaPor: null, fechaAceptacion: null, rechazadaPor: null, fechaRechazo: null, motivoRechazo: null, anuladaPor: null, fechaAnulacion: null, motivoAnulacion: null, actualizadoPor: usuarioId ? BigInt(usuarioId) : null },
        })
      : await tx.cesionFactoringRelacionada.create({
          data: {
            prestamoCedenteId: prestamo.id,
            empresaCedenteId: prestamo.empresaId,
            empresaDeudoraId: deudora.id,
            fechaCesion: new Date(fechaDesembolso),
            creadoPor: usuarioId ? BigInt(usuarioId) : null,
          },
        });
    if (previa) await tx.cesionFactoringRelacionadaDet.deleteMany({ where: { cesionId: cesion.id } });

    let vinculadas = 0;
    let total = 0;
    for (const f of facturas) {
      const cuota = cuotas.find((c) => String(c.cuentaPorCobrarId) === String(f.id));
      if (!cuota) continue;
      const documento = normalizarDocumento(etiquetaCxC(f));
      const cxp = candidatas.find((c) => !usadas.has(String(c.id)) && normalizarDocumento(etiquetaCxP(c)) === documento);
      if (cxp) {
        usadas.add(String(cxp.id));
        vinculadas += 1;
      }
      const monto = r2(f.capitalFinanciado ?? f.saldoPendiente);
      total = r2(total + monto);
      await tx.cesionFactoringRelacionadaDet.create({
        data: { cesionId: cesion.id, cuotaCedenteId: cuota.id, cuentaPorCobrarId: f.id, cuentaPorPagarId: cxp ? cxp.id : null, montoCedido: monto },
      });
    }
    resumen.push({ cesionId: cesion.id, empresaDeudora: deudora.razonSocial, facturas: facturas.length, vinculadas, monto: total });
  }
  return resumen;
}

// ════════════════════════════════════════════════════════════
// 2. ACEPTACIÓN / RECHAZO EN LA DEUDORA
// ════════════════════════════════════════════════════════════
const incluirCesion = {
  empresaCedente: { select: { id: true, razonSocial: true, ruc: true } },
  empresaDeudora: { select: { id: true, razonSocial: true, ruc: true } },
  prestamoCedente: { select: { id: true, numeroPrestamo: true, monedaId: true, moneda: { select: { simbolo: true } }, banco: { select: { id: true, nombre: true } } } },
  detalles: {
    orderBy: { id: "asc" },
    include: {
      cuotaCedente: { select: { id: true, numeroCuota: true, fechaVencimiento: true } },
      cuentaPorCobrar: { select: { id: true, saldoPendiente: true, preFactura: { select: SELECT_PREFACTURA } } },
      cuentaPorPagar: { select: { id: true, saldoPendiente: true, estadoId: true, ordenCompra: { select: SELECT_ORDEN } } },
    },
  },
};

/** Cesiones pendientes de aceptar en una empresa deudora, con la factura vinculada de cada fila y las candidatas para vincular a mano. */
export async function listarPorAceptar({ empresaId }) {
  try {
    if (!empresaId) return [];
    const cesiones = await prisma.cesionFactoringRelacionada.findMany({
      where: { empresaDeudoraId: BigInt(empresaId), estado: "PENDIENTE" },
      include: incluirCesion,
      orderBy: { id: "desc" },
    });
    const resultado = [];
    for (const c of cesiones) {
      const sinVinculo = c.detalles.some((d) => !d.cuentaPorPagarId);
      const candidatas = sinVinculo
        ? (await candidatasCxP(prisma, { empresaDeudoraId: c.empresaDeudoraId, rucCedente: c.empresaCedente.ruc, monedaId: c.prestamoCedente.monedaId })).map((x) => ({
            id: x.id,
            documento: etiquetaCxP(x),
            saldoPendiente: num(x.saldoPendiente),
          }))
        : [];
      resultado.push({
        id: c.id,
        fechaCesion: c.fechaCesion,
        cedente: c.empresaCedente.razonSocial,
        banco: c.prestamoCedente.banco?.nombre || "",
        numeroPrestamo: c.prestamoCedente.numeroPrestamo,
        monedaId: c.prestamoCedente.monedaId,
        simbolo: c.prestamoCedente.moneda?.simbolo || "",
        total: r2(c.detalles.reduce((a, d) => a + num(d.montoCedido), 0)),
        candidatas,
        detalles: c.detalles.map((d) => ({
          id: d.id,
          factura: etiquetaCxC(d.cuentaPorCobrar),
          fechaVencimiento: d.cuotaCedente.fechaVencimiento,
          montoCedido: num(d.montoCedido),
          cuentaPorPagarId: d.cuentaPorPagarId,
          documentoPorPagar: d.cuentaPorPagar ? etiquetaCxP(d.cuentaPorPagar) : null,
          saldoPorPagar: d.cuentaPorPagar ? num(d.cuentaPorPagar.saldoPendiente) : null,
          quedaConCedente: d.cuentaPorPagar ? r2(num(d.cuentaPorPagar.saldoPendiente) - num(d.montoCedido)) : null,
        })),
      });
    }
    return resultado;
  } catch (err) {
    manejarError(err, "consultar las cesiones de factoring por aceptar");
  }
}

/**
 * Acepta la cesión: crea en la deudora el préstamo de factoring indirecto y lo desembolsa sin caja, todo en una transacción.
 * @param {{cesionId:number, fechaAceptacion:string|Date, tipoCambio?:number, vinculos?:Array<{detalleId:number, cuentaPorPagarId:number}>, usuarioId:number}} datos
 */
export async function aceptarCesion({ cesionId, fechaAceptacion, tipoCambio, vinculos = [], usuarioId }) {
  try {
    if (!cesionId) throw new ValidationError("Seleccione la cesión que acepta.");
    if (!fechaAceptacion || Number.isNaN(new Date(fechaAceptacion).getTime())) {
      throw new ValidationError("Indique la fecha de la aceptación: es la fecha en que la deuda pasa de la empresa cedente al banco.");
    }
    const fecha = new Date(fechaAceptacion);

    return await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "CesionFactoringRelacionada" WHERE id = ${BigInt(cesionId)} FOR UPDATE`;
        const cesion = await tx.cesionFactoringRelacionada.findUnique({ where: { id: BigInt(cesionId) }, include: incluirCesion });
        if (!cesion) throw new NotFoundError("La cesión indicada no existe.");
        if (cesion.estado !== "PENDIENTE") throw new ConflictError(`La cesión ya fue ${cesion.estado === "ACEPTADA" ? "aceptada" : cesion.estado === "RECHAZADA" ? "rechazada" : "anulada"}: recargue la lista.`);
        const cedido = cesion.prestamoCedente;

        // Vinculación de cada factura de la cedente con su cuenta por pagar: la propuesta automática o la que eligió el usuario
        const elegidas = new Map(vinculos.map((v) => [String(v.detalleId), v.cuentaPorPagarId]));
        const sinVinculo = [];
        for (const d of cesion.detalles) {
          const id = elegidas.get(String(d.id)) ?? d.cuentaPorPagarId;
          if (!id) sinVinculo.push(etiquetaCxC(d.cuentaPorCobrar));
          else d.cxpElegidaId = BigInt(id);
        }
        if (sinVinculo.length > 0) {
          throw new ValidationError(
            `No se encontró en ${cesion.empresaDeudora.razonSocial} la cuenta por pagar de la(s) factura(s) ${sinVinculo.join(", ")} emitida(s) por ${cesion.empresaCedente.razonSocial}. Regístrela en Compras o elíjala en la lista y vuelva a aceptar.`,
          );
        }
        const cxps = await tx.cuentaPorPagar.findMany({
          where: { id: { in: cesion.detalles.map((d) => d.cxpElegidaId) } },
          include: { ordenCompra: { select: SELECT_ORDEN }, proveedor: { select: { numeroDocumento: true, razonSocial: true } } },
        });
        for (const d of cesion.detalles) {
          const cxp = cxps.find((x) => String(x.id) === String(d.cxpElegidaId));
          const etiqueta = etiquetaCxC(d.cuentaPorCobrar);
          if (!cxp) throw new NotFoundError(`La cuenta por pagar elegida para la factura ${etiqueta} ya no existe.`);
          if (String(cxp.empresaId) !== String(cesion.empresaDeudoraId)) throw new ValidationError(`La cuenta por pagar elegida para la factura ${etiqueta} no pertenece a ${cesion.empresaDeudora.razonSocial}.`);
          if (String(cxp.proveedor?.numeroDocumento) !== String(cesion.empresaCedente.ruc)) {
            throw new ValidationError(`La cuenta por pagar elegida para la factura ${etiqueta} es de otro proveedor (${cxp.proveedor?.razonSocial}): debe ser de ${cesion.empresaCedente.razonSocial}.`);
          }
          if (num(d.montoCedido) > num(cxp.saldoPendiente) + 0.009) {
            throw new ValidationError(`La factura ${etiqueta} se cedió por ${num(d.montoCedido).toFixed(2)} pero en ${cesion.empresaDeudora.razonSocial} solo tiene ${num(cxp.saldoPendiente).toFixed(2)} por pagar: revise el pago o el saldo.`);
          }
        }

        // Moneda extranjera: el asiento del canje necesita el tipo de cambio de la fecha de aceptación
        const extranjera = Number(cedido.monedaId) !== 1;
        if (extranjera && !(num(tipoCambio) > 0)) throw new ValidationError("La cesión es en moneda extranjera: ingrese el tipo de cambio (venta) de la fecha de aceptación.");

        // Préstamo de factoring indirecto de la deudora: mismo banco y moneda; una cuota por factura con el capital cedido y el vencimiento de la cedente
        const tipo = await tx.tipoPrestamo.findFirst({ where: { esFactoringCompras: true }, orderBy: { id: "asc" } });
        if (!tipo) throw new ValidationError('No existe un tipo de préstamo de "factoring indirecto (compras)": créelo en Maestros > Tipos de Préstamo antes de aceptar.');
        const base = await tx.prestamoBancario.findUnique({ where: { id: cedido.id } });
        let numeroPrestamo = cedido.numeroPrestamo;
        const repetido = await tx.prestamoBancario.findFirst({ where: { empresaId: cesion.empresaDeudoraId, numeroPrestamo }, select: { id: true } });
        if (repetido) numeroPrestamo = `${cedido.numeroPrestamo}-CES${cesion.id}`;

        const { cuotas, totalCapital } = await construirCuotasDeFacturas(tx, {
          prestamo: { empresaId: cesion.empresaDeudoraId, monedaId: cedido.monedaId, interesDescontado: false },
          items: cesion.detalles.map((d) => ({ facturaId: d.cxpElegidaId, fechaVencimiento: d.cuotaCedente.fechaVencimiento, montoCapital: num(d.montoCedido), esCesion: true })),
          tipo: TIPO_FACTORING.COMPRAS,
        });
        const prestamo = await tx.prestamoBancario.create({
          data: {
            empresaId: cesion.empresaDeudoraId,
            bancoId: cedido.banco.id,
            numeroPrestamo,
            fechaContrato: base.fechaContrato,
            fechaDesembolso: fecha,
            fechaVencimiento: cuotas[cuotas.length - 1].fechaVencimiento,
            montoAprobado: totalCapital,
            montoDesembolsado: totalCapital,
            monedaId: cedido.monedaId,
            tasaInteresAnual: 0,
            plazoMeses: base.plazoMeses,
            numeroCuotas: cuotas.length,
            frecuenciaPago: base.frecuenciaPago,
            tipoPrestamoId: tipo.id,
            tipoAmortizacion: base.tipoAmortizacion,
            estadoId: ESTADO_PRESTAMO_BANCARIO.APROBADO,
            interesDescontado: false,
            esSaldoInicial: false,
            saldoCapital: totalCapital,
            saldoInteres: 0,
            capitalPagado: 0,
            interesPagado: 0,
            tipoCambioAplicado: base.tipoCambioAplicado,
            fechaContable: fecha,
            observaciones: `Factoring cedido por ${cesion.empresaCedente.razonSocial} (préstamo ${cedido.numeroPrestamo}). Creado al aceptar la cesión ${cesion.id}.`,
            creadoPor: usuarioId ? BigInt(usuarioId) : null,
          },
        });
        await tx.cuotaPrestamo.createMany({ data: cuotas.map((c) => ({ ...c, prestamoBancarioId: prestamo.id })) });

        const desembolso = await desembolsarFactoringIndirectoEnTx(tx, { prestamoBancarioId: prestamo.id, fechaDesembolso: fecha, tipoCambio, usuarioId });

        // Vínculos definitivos: cuenta por pagar y cuota de la deudora de cada factura cedida
        const cuotasCreadas = await tx.cuotaPrestamo.findMany({ where: { prestamoBancarioId: prestamo.id }, select: { id: true, cuentaPorPagarId: true } });
        for (const d of cesion.detalles) {
          const cuota = cuotasCreadas.find((c) => String(c.cuentaPorPagarId) === String(d.cxpElegidaId));
          await tx.cesionFactoringRelacionadaDet.update({ where: { id: d.id }, data: { cuentaPorPagarId: d.cxpElegidaId, cuotaDeudoraId: cuota?.id ?? null } });
        }
        await tx.cesionFactoringRelacionada.update({
          where: { id: cesion.id },
          data: { estado: "ACEPTADA", prestamoDeudorId: prestamo.id, aceptadaPor: usuarioId ? BigInt(usuarioId) : null, fechaAceptacion: fecha, actualizadoPor: usuarioId ? BigInt(usuarioId) : null },
        });
        return {
          cesionId: cesion.id,
          prestamo: { id: prestamo.id, numeroPrestamo },
          total: totalCapital,
          operacion: desembolso.operacion,
          facturas: desembolso.facturas,
          asientos: desembolso.asientos,
        };
      },
      { timeout: 60000 },
    );
  } catch (err) {
    manejarError(err, "aceptar la cesión de factoring");
  }
}

export async function rechazarCesion({ cesionId, motivo, usuarioId }) {
  try {
    if (!String(motivo || "").trim()) throw new ValidationError("Indique el motivo del rechazo: la empresa cedente lo verá.");
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "CesionFactoringRelacionada" WHERE id = ${BigInt(cesionId)} FOR UPDATE`;
      const cesion = await tx.cesionFactoringRelacionada.findUnique({ where: { id: BigInt(cesionId) } });
      if (!cesion) throw new NotFoundError("La cesión indicada no existe.");
      if (cesion.estado !== "PENDIENTE") throw new ConflictError("Solo se puede rechazar una cesión pendiente: recargue la lista.");
      await tx.cesionFactoringRelacionada.update({
        where: { id: cesion.id },
        data: { estado: "RECHAZADA", motivoRechazo: String(motivo).trim(), rechazadaPor: usuarioId ? BigInt(usuarioId) : null, fechaRechazo: new Date(), actualizadoPor: usuarioId ? BigInt(usuarioId) : null },
      });
      return { cesionId: cesion.id, estado: "RECHAZADA" };
    });
  } catch (err) {
    manejarError(err, "rechazar la cesión de factoring");
  }
}

// ════════════════════════════════════════════════════════════
// 3. CIERRE EN LA CEDENTE CUANDO LA DEUDORA PAGA AL BANCO
// ════════════════════════════════════════════════════════════
/** Facturas cuya cuota la deudora ya pagó al banco y que la cedente aún no cerró. */
export async function listarCierresPorAplicar({ empresaId }) {
  try {
    if (!empresaId) return [];
    const detalles = await prisma.cesionFactoringRelacionadaDet.findMany({
      where: {
        aplicadaEnCedente: false,
        cesion: { estado: "ACEPTADA", empresaCedenteId: BigInt(empresaId) },
        cuotaDeudora: { estadoCuotaId: ESTADO_CUOTA_PRESTAMO.PAGADO },
      },
      include: {
        cesion: { include: { empresaDeudora: { select: { razonSocial: true } }, prestamoCedente: { select: { numeroPrestamo: true, monedaId: true, moneda: { select: { simbolo: true } }, banco: { select: { nombre: true } } } } } },
        cuentaPorCobrar: { select: { id: true, preFactura: { select: SELECT_PREFACTURA } } },
        cuotaDeudora: { select: { fechaPago: true, montoCapital: true } },
      },
      orderBy: { id: "asc" },
    });
    return detalles.map((d) => ({
      detalleId: d.id,
      cesionId: d.cesionId,
      deudora: d.cesion.empresaDeudora.razonSocial,
      banco: d.cesion.prestamoCedente.banco?.nombre || "",
      numeroPrestamo: d.cesion.prestamoCedente.numeroPrestamo,
      monedaId: d.cesion.prestamoCedente.monedaId,
      simbolo: d.cesion.prestamoCedente.moneda?.simbolo || "",
      factura: etiquetaCxC(d.cuentaPorCobrar),
      monto: num(d.montoCedido),
      fechaPagoDeudora: d.cuotaDeudora?.fechaPago || null,
    }));
  } catch (err) {
    manejarError(err, "consultar los cierres pendientes de factoring entre relacionadas");
  }
}

/** Registra en la cedente la liquidación sin caja de las facturas que su cliente relacionado ya pagó al banco. */
export async function aplicarCierres({ detalleIds, fecha, tipoCambio, usuarioId }) {
  try {
    if (!Array.isArray(detalleIds) || detalleIds.length === 0) throw new ValidationError("Seleccione al menos una factura para cerrar.");
    const detalles = await prisma.cesionFactoringRelacionadaDet.findMany({
      where: { id: { in: detalleIds.map((id) => BigInt(id)) } },
      include: { cesion: true, cuotaDeudora: { select: { estadoCuotaId: true, fechaPago: true } }, cuentaPorCobrar: { select: { id: true, preFactura: { select: SELECT_PREFACTURA } } } },
    });
    if (detalles.length !== detalleIds.length) throw new NotFoundError("Alguna de las facturas seleccionadas ya no existe en la cesión: recargue la lista.");
    const resultados = [];
    // Un préstamo por llamada de liquidación: se agrupa por préstamo de la cedente
    const porPrestamo = new Map();
    for (const d of detalles) {
      if (d.cesion.estado !== "ACEPTADA") throw new ValidationError("Solo se cierran facturas de cesiones aceptadas.");
      if (d.aplicadaEnCedente) continue;
      if (Number(d.cuotaDeudora?.estadoCuotaId) !== ESTADO_CUOTA_PRESTAMO.PAGADO) {
        throw new ValidationError(`La factura ${etiquetaCxC(d.cuentaPorCobrar)} aún no fue pagada al banco por la empresa deudora: no se puede cerrar.`);
      }
      const clave = String(d.cesion.prestamoCedenteId);
      porPrestamo.set(clave, [...(porPrestamo.get(clave) || []), d]);
    }
    for (const [prestamoId, grupo] of porPrestamo) {
      const pagos = await prisma.pagoCuentaPorCobrar.findMany({
        where: { cuentaPorCobrarId: { in: grupo.map((d) => d.cuentaPorCobrarId) }, prestamoBancarioId: BigInt(prestamoId), movimientoCajaId: null },
        select: { id: true, cuentaPorCobrarId: true },
      });
      if (pagos.length !== grupo.length) throw new ValidationError("No se encontró el canje de alguna factura en el préstamo de la empresa cedente: revise que el desembolso siga vigente.");
      // Fecha de la liquidación: la que indique el usuario o la del último pago de la deudora al banco
      const fechaCierre = fecha || grupo.map((d) => d.cuotaDeudora?.fechaPago).filter(Boolean).sort((a, b) => new Date(b) - new Date(a))[0] || new Date();
      try {
        await liquidarPorCobro({ prestamoBancarioId: prestamoId, pagoIds: pagos.map((p) => p.id), fecha: fechaCierre, tipoCambio, usuarioId });
      } catch (err) {
        // Si ya estaban liquidadas (por la pantalla "el cliente pagó al banco"), solo falta marcar el vínculo
        if (!(err instanceof ValidationError) || !/ya fueron liquidadas/i.test(err.message)) throw err;
      }
      for (const d of grupo) {
        await prisma.cesionFactoringRelacionadaDet.update({
          where: { id: d.id },
          data: { aplicadaEnCedente: true, fechaAplicacionCedente: new Date(), aplicadaPor: usuarioId ? BigInt(usuarioId) : null },
        });
        resultados.push({ detalleId: d.id, factura: etiquetaCxC(d.cuentaPorCobrar) });
      }
    }
    return { cerradas: resultados.length, facturas: resultados };
  } catch (err) {
    manejarError(err, "cerrar las facturas pagadas al banco por la empresa relacionada");
  }
}

// ════════════════════════════════════════════════════════════
// 4. CONTROLES Y REVERSIONES
// ════════════════════════════════════════════════════════════
/**
 * Una factura cedida pendiente de aceptación no puede pagarse al proveedor por la parte cedida (el dinero se debe al banco).
 * Se llama desde los pagos de cuentas por pagar. `monto` es lo que se pretende pagar de esa factura.
 */
export async function validarFacturaNoCedida(db, cuentaPorPagar, monto) {
  const pendientes = await db.cesionFactoringRelacionadaDet.findMany({
    where: { cuentaPorPagarId: cuentaPorPagar.id, cesion: { estado: "PENDIENTE" } },
    include: { cesion: { include: { empresaCedente: { select: { razonSocial: true } }, prestamoCedente: { select: { numeroPrestamo: true, banco: { select: { nombre: true } } } } } } },
  });
  if (pendientes.length === 0) return;
  const cedido = r2(pendientes.reduce((a, d) => a + num(d.montoCedido), 0));
  const libre = r2(num(cuentaPorPagar.saldoPendiente) - cedido);
  if (num(monto) > libre + 0.005) {
    const d = pendientes[0];
    throw new ValidationError(
      `La factura ${etiquetaCxP(cuentaPorPagar)} fue cedida por ${d.cesion.empresaCedente.razonSocial} al ${d.cesion.prestamoCedente.banco?.nombre || "banco"} (préstamo ${d.cesion.prestamoCedente.numeroPrestamo}) por ${cedido.toFixed(2)}: ${libre > 0 ? `solo puede pagarse al proveedor hasta ${libre.toFixed(2)}` : "no puede pagarse al proveedor"}. Acepte o rechace la cesión en Tesorería Pendientes.`,
    );
  }
}

/** Mensajes que bloquean la reversión del desembolso de la cedente: la deudora ya aceptó la cesión. */
export async function bloqueosReversionCedente(db, prestamo) {
  const aceptadas = await db.cesionFactoringRelacionada.findMany({
    where: { prestamoCedenteId: prestamo.id, estado: "ACEPTADA" },
    include: { empresaDeudora: { select: { razonSocial: true } } },
  });
  return aceptadas.map(
    (c) => `${c.empresaDeudora.razonSocial} ya aceptó la cesión de este factoring: primero revierta la aceptación en Conciliación entre Empresas Relacionadas (o su desembolso en Operaciones de Tesorería).`,
  );
}

/** Avisos de la reversión: qué pasa con las cesiones al revertir el desembolso de la cedente o de la deudora. */
export async function avisosReversion(db, { prestamosCedente = [], prestamosDeudor = [] }) {
  const avisos = [];
  for (const p of prestamosCedente) {
    const pendientes = await db.cesionFactoringRelacionada.findMany({ where: { prestamoCedenteId: p.id, estado: "PENDIENTE" }, include: { empresaDeudora: { select: { razonSocial: true } } } });
    pendientes.forEach((c) => avisos.push(`La cesión pendiente a ${c.empresaDeudora.razonSocial} se anulará.`));
  }
  for (const p of prestamosDeudor) {
    const c = await db.cesionFactoringRelacionada.findFirst({ where: { prestamoDeudorId: p.id }, include: { empresaCedente: { select: { razonSocial: true } } } });
    if (c) avisos.push(`Este factoring nació de la cesión de ${c.empresaCedente.razonSocial}: al revertir, la cesión vuelve a PENDIENTE y este préstamo se elimina.`);
  }
  return avisos;
}

/** Revertido el desembolso de la cedente: las cesiones pendientes quedan anuladas. */
export async function anularPorReversionCedente(tx, prestamoId, motivo, usuarioId) {
  await tx.cesionFactoringRelacionada.updateMany({
    where: { prestamoCedenteId: BigInt(prestamoId), estado: "PENDIENTE" },
    data: { estado: "ANULADA", motivoAnulacion: motivo || "Reversión del desembolso del factoring en la empresa cedente", fechaAnulacion: new Date(), anuladaPor: usuarioId ? BigInt(usuarioId) : null },
  });
}

/**
 * Revertido el desembolso del factoring de la deudora: la cesión vuelve a PENDIENTE y el préstamo que creó la aceptación se elimina.
 * Va al final de la reversión, cuando los pagos de canje y los asientos ya se eliminaron.
 */
export async function devolverAPendientePorReversionDeudora(tx, prestamoDeudorId) {
  const cesion = await tx.cesionFactoringRelacionada.findFirst({ where: { prestamoDeudorId: BigInt(prestamoDeudorId) } });
  if (!cesion) return false;
  await tx.cesionFactoringRelacionadaDet.updateMany({ where: { cesionId: cesion.id }, data: { cuotaDeudoraId: null, aplicadaEnCedente: false, fechaAplicacionCedente: null, aplicadaPor: null } });
  await tx.cesionFactoringRelacionada.update({ where: { id: cesion.id }, data: { estado: "PENDIENTE", prestamoDeudorId: null, aceptadaPor: null, fechaAceptacion: null } });
  await tx.cuotaPrestamo.deleteMany({ where: { prestamoBancarioId: BigInt(prestamoDeudorId) } });
  await tx.prestamoBancario.delete({ where: { id: BigInt(prestamoDeudorId) } });
  return true;
}

/** Operación de Tesorería (correlativo) del desembolso sin caja de la deudora, para revertir la aceptación con el motor de reversiones. */
export async function operacionDeAceptacion(cesionId) {
  const cesion = await prisma.cesionFactoringRelacionada.findUnique({ where: { id: BigInt(cesionId) } });
  if (!cesion) throw new NotFoundError("La cesión indicada no existe.");
  if (cesion.estado !== "ACEPTADA" || !cesion.prestamoDeudorId) throw new ValidationError("Solo se puede revertir la aceptación de una cesión aceptada.");
  const pago = await prisma.pagoCuentaPorPagar.findFirst({
    where: { prestamoBancarioId: cesion.prestamoDeudorId, movimientoCajaId: null, refOperacionEspecializadaMovCaja: { not: null } },
    select: { refOperacionEspecializadaMovCaja: true },
  });
  if (!pago) throw new ValidationError("No se encontró la operación de canje de la aceptación: revise el desembolso del factoring en la empresa deudora.");
  return { empresaId: cesion.empresaDeudoraId, correlativo: pago.refOperacionEspecializadaMovCaja };
}

// ════════════════════════════════════════════════════════════
// 5. CONCILIACIÓN ENTRE EMPRESAS RELACIONADAS
// ════════════════════════════════════════════════════════════
/**
 * Una fila por factura cedida con lo que ve cada empresa. Filtros: empresaId (cedente o deudora), estado, desde, hasta (fecha de la cesión).
 * `diferencia` es lo que no cuadra entre lo cedido y lo registrado por la deudora; `situacion` explica qué falta en cada caso.
 */
export async function conciliacion({ empresaId, estado, desde, hasta } = {}) {
  try {
    const where = {};
    if (empresaId) where.OR = [{ empresaCedenteId: BigInt(empresaId) }, { empresaDeudoraId: BigInt(empresaId) }];
    if (estado) where.estado = estado;
    if (desde || hasta) where.fechaCesion = { ...(desde ? { gte: new Date(desde) } : {}), ...(hasta ? { lte: new Date(hasta) } : {}) };
    const cesiones = await prisma.cesionFactoringRelacionada.findMany({
      where,
      include: {
        empresaCedente: { select: { razonSocial: true } },
        empresaDeudora: { select: { razonSocial: true } },
        prestamoCedente: { select: { numeroPrestamo: true, monedaId: true, moneda: { select: { simbolo: true } }, banco: { select: { nombre: true } } } },
        detalles: {
          orderBy: { id: "asc" },
          include: {
            cuentaPorCobrar: { select: { id: true, saldoPendiente: true, preFactura: { select: SELECT_PREFACTURA } } },
            cuentaPorPagar: { select: { id: true, saldoPendiente: true, ordenCompra: { select: SELECT_ORDEN } } },
            cuotaDeudora: { select: { montoCapital: true, montoPagado: true, estadoCuotaId: true } },
          },
        },
      },
      orderBy: { id: "desc" },
    });

    const filas = [];
    const totales = { cedido: 0, pendiente: 0, aceptado: 0, pagado: 0, conciliado: 0, conDiferencia: 0 };
    for (const c of cesiones) {
      for (const d of c.detalles) {
        const monto = num(d.montoCedido);
        const cuota = d.cuotaDeudora;
        const pagada = cuota ? Number(cuota.estadoCuotaId) === ESTADO_CUOTA_PRESTAMO.PAGADO : false;
        let situacion;
        let diferencia = 0;
        if (c.estado === "PENDIENTE") {
          situacion = `Pendiente de aceptación por ${c.empresaDeudora.razonSocial}`;
          diferencia = monto;
          totales.pendiente = r2(totales.pendiente + monto);
        } else if (c.estado === "RECHAZADA") {
          situacion = `Rechazada por ${c.empresaDeudora.razonSocial}${c.motivoRechazo ? `: ${c.motivoRechazo}` : ""}`;
          diferencia = monto;
        } else if (c.estado === "ANULADA") {
          situacion = "Anulada (se revirtió el desembolso de la cedente)";
        } else {
          totales.aceptado = r2(totales.aceptado + monto);
          diferencia = cuota ? r2(monto - num(cuota.montoCapital)) : monto;
          if (Math.abs(diferencia) > 0.009) situacion = "Diferencia entre lo cedido y la cuota de la deudora";
          else if (!pagada) situacion = `Al día: ${c.empresaDeudora.razonSocial} debe pagar al banco`;
          else if (!d.aplicadaEnCedente) {
            situacion = `Pagada al banco: falta el cierre en ${c.empresaCedente.razonSocial}`;
            totales.pagado = r2(totales.pagado + monto);
          } else {
            situacion = "Conciliada";
            totales.conciliado = r2(totales.conciliado + monto);
            totales.pagado = r2(totales.pagado + monto);
          }
        }
        if (Math.abs(diferencia) > 0.009 && c.estado === "ACEPTADA") totales.conDiferencia += 1;
        if (c.estado !== "ANULADA") totales.cedido = r2(totales.cedido + monto);
        filas.push({
          cesionId: c.id,
          detalleId: d.id,
          fechaCesion: c.fechaCesion,
          cedente: c.empresaCedente.razonSocial,
          deudora: c.empresaDeudora.razonSocial,
          banco: c.prestamoCedente.banco?.nombre || "",
          numeroPrestamo: c.prestamoCedente.numeroPrestamo,
          simbolo: c.prestamoCedente.moneda?.simbolo || "",
          factura: etiquetaCxC(d.cuentaPorCobrar),
          montoCedido: monto,
          porCobrarCedente: num(d.cuentaPorCobrar?.saldoPendiente),
          porPagarProveedor: d.cuentaPorPagar ? num(d.cuentaPorPagar.saldoPendiente) : null,
          deudaConBanco: cuota ? r2(num(cuota.montoCapital) - num(cuota.montoPagado)) : null,
          estado: c.estado,
          pagadaAlBanco: pagada,
          aplicadaEnCedente: d.aplicadaEnCedente,
          diferencia,
          situacion,
        });
      }
    }
    return { filas, totales, cantidad: filas.length };
  } catch (err) {
    manejarError(err, "generar la conciliación entre empresas relacionadas");
  }
}

export default {
  registrarCesionesAlDesembolsar,
  listarPorAceptar,
  aceptarCesion,
  rechazarCesion,
  listarCierresPorAplicar,
  aplicarCierres,
  validarFacturaNoCedida,
  bloqueosReversionCedente,
  avisosReversion,
  anularPorReversionCedente,
  devolverAPendientePorReversionDeudora,
  operacionDeAceptacion,
  conciliacion,
};
