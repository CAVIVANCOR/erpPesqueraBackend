import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, DatabaseError } from "../../utils/errors.js";
import { ESTADO_ASIENTO_CONTABLE } from "../../utils/estados.constants.js";

/**
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * CONCILIACION TESORERIA vs CONTABILIDAD - CAJA Y BANCOS
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * Cada movimiento de caja genera su asiento, así que el saldo de cada cuenta de efectivo debe ser el mismo en Tesorería (libro de saldos de la cuenta corriente) y en
 * Contabilidad (asientos de la cuenta contable). Este reporte compara ambos por cuenta contable, a una fecha, EN LA MONEDA DE LA CUENTA (soles; en las cuentas en dólares, la
 * moneda extranjera de las líneas del asiento), y EXPLICA la diferencia con sus partidas:
 *   - Asientos sin movimiento de caja: asientos de la cuenta que no nacen de un movimiento de Tesorería (p. ej. desembolsos de préstamo). Suman a Contabilidad.
 *   - Movimientos de caja sin asiento: movimientos que Tesorería registró y Contabilidad no (o sin línea en esa cuenta). Suman a Tesorería.
 *   - Importes distintos: el movimiento y su asiento no tienen el mismo importe en la cuenta.
 *   - Saldo inicial: el saldo inicial cargado en Tesorería contra los asientos de saldo inicial.
 * "No explicado" = diferencia - partidas: debería ser cero; si no, hay un asiento o movimiento que el cruce no pudo emparejar.
 */

const PREFIJOS = ["101", "102", "103", "104", "105", "106", "107"];
const MS_DIA = 24 * 3600 * 1000;
const MAX_ITEMS = 300;
const r2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
const num = (v) => Number(v ?? 0);

export async function conciliar({ empresaId, fechaHasta, incluirPendientes = true }) {
  try {
    if (!empresaId) throw new ValidationError("Seleccione la empresa de la conciliación.");
    const hasta = fechaHasta ? new Date(fechaHasta) : null;
    if (!hasta || Number.isNaN(hasta.getTime())) throw new ValidationError("Indique la fecha al cierre de la conciliación.");
    const hastaExclusivo = new Date(hasta.getTime() + MS_DIA);
    const empresa = await prisma.empresa.findUnique({ where: { id: BigInt(empresaId) }, select: { razonSocial: true, ruc: true } });
    if (!empresa) throw new NotFoundError("La empresa no existe.");

    const cuentasCorrientes = await prisma.cuentaCorriente.findMany({
      where: { empresaId: BigInt(empresaId), cuentaContable: { OR: PREFIJOS.map((p) => ({ codigoCuenta: { startsWith: p } })) } },
      select: { id: true, numeroCuenta: true, moneda: { select: { codigoSunat: true } }, cuentaContable: { select: { id: true, codigoCuenta: true, nombreCuenta: true } } },
    });
    const ccPorId = new Map(cuentasCorrientes.map((c) => [String(c.id), c]));
    const cuentaPorContable = new Map();
    for (const cc of cuentasCorrientes) {
      const k = cc.cuentaContable.codigoCuenta;
      if (!cuentaPorContable.has(k)) {
        cuentaPorContable.set(k, { contableId: cc.cuentaContable.id, codigo: k, nombre: cc.cuentaContable.nombreCuenta, esME: cc.moneda?.codigoSunat !== "PEN", cuentasCorrientes: [] });
      }
      cuentaPorContable.get(k).cuentasCorrientes.push(cc);
    }

    const estados = incluirPendientes ? [ESTADO_ASIENTO_CONTABLE.APROBADO, ESTADO_ASIENTO_CONTABLE.PENDIENTE] : [ESTADO_ASIENTO_CONTABLE.APROBADO];
    const submodulo = await prisma.submoduloSistema.findFirst({ where: { nombreModeloOrigen: "MovimientoCaja", activo: true }, select: { id: true } });

    const [filas, lineas] = await Promise.all([
      prisma.saldoCuentaCorriente.findMany({
        where: { empresaId: BigInt(empresaId), cuentaCorrienteId: { in: cuentasCorrientes.map((c) => c.id) }, fecha: { lt: hastaExclusivo } },
        orderBy: [{ fecha: "asc" }, { id: "asc" }],
        select: {
          cuentaCorrienteId: true, fecha: true, ingresos: true, egresos: true, saldoAnterior: true, saldoActual: true, movimientoCajaId: true,
          movimientoCaja: { select: { id: true, descripcion: true, refOperacionEspecializadaMovCaja: true, fechaOperacionMovCaja: true } },
        },
      }),
      // Líneas de las cuentas de efectivo (todos los asientos no anulados que cuentan: aprobados y, si se pide, pendientes), sin filtrar fiscal/gerencial: Tesorería incluye todo
      prisma.detalleAsientoContable.findMany({
        where: {
          planCuentaId: { in: [...cuentaPorContable.values()].map((c) => c.contableId) },
          asientoContable: { empresaId: BigInt(empresaId), estadoId: { in: estados }, fechaAsiento: { lt: hastaExclusivo } },
        },
        select: {
          planCuentaId: true, debe: true, haber: true, debeMonedaExtranjera: true, haberMonedaExtranjera: true, tipoCambio: true,
          asientoContable: { select: { id: true, numeroAsiento: true, fechaAsiento: true, glosa: true, estadoId: true, esSaldoInicial: true, submoduloOrigenId: true, procesoOrigenId: true, submoduloOrigen: { select: { nombre: true } } } },
        },
      }),
    ]);

    // Importe de una línea en la moneda de la cuenta: soles, o dólares (la moneda extranjera de la línea; si no la trae, soles / tipo de cambio)
    const importeLinea = (linea, esME) => {
      if (!esME) return r2(num(linea.debe) - num(linea.haber));
      const me = num(linea.debeMonedaExtranjera) - num(linea.haberMonedaExtranjera);
      if (me !== 0) return r2(me);
      const tc = num(linea.tipoCambio) || num(linea.asientoContable?.tipoCambio);
      return r2((num(linea.debe) - num(linea.haber)) / (tc > 0 ? tc : 1));
    };

    // Operación (refOperacionEspecializadaMovCaja) de cada movimiento que originó un asiento de efectivo: una transferencia entre cuentas propias son dos movimientos de la misma
    // operación y su asiento cuelga de uno solo, así que el otro lo toma de su operación
    const idsAsientoMov = [...new Set(lineas.filter((l) => submodulo && l.asientoContable.submoduloOrigenId === submodulo.id && l.asientoContable.procesoOrigenId).map((l) => l.asientoContable.procesoOrigenId))];
    const operaciones = idsAsientoMov.length ? await prisma.movimientoCaja.findMany({ where: { id: { in: idsAsientoMov } }, select: { id: true, refOperacionEspecializadaMovCaja: true } }) : [];
    const operacionDe = new Map(operaciones.map((m) => [String(m.id), m.refOperacionEspecializadaMovCaja ? String(m.refOperacionEspecializadaMovCaja) : null]));
    const resultado = [];
    for (const cuenta of [...cuentaPorContable.values()].sort((a, b) => a.codigo.localeCompare(b.codigo))) {
      const idsCc = new Set(cuenta.cuentasCorrientes.map((c) => String(c.id)));
      const filasCuenta = filas.filter((f) => idsCc.has(String(f.cuentaCorrienteId)));
      const lineasCuenta = lineas.filter((l) => String(l.planCuentaId) === String(cuenta.contableId));

      // Saldo de Tesorería: lo que dice el libro de saldos de cada cuenta corriente a la fecha
      let tesoreria = 0;
      let saldoInicialTesoreria = 0;
      for (const cc of cuenta.cuentasCorrientes) {
        const propias = filasCuenta.filter((f) => String(f.cuentaCorrienteId) === String(cc.id));
        if (propias.length) tesoreria += num(propias[propias.length - 1].saldoActual);
        const primera = propias[0];
        if (primera) saldoInicialTesoreria += primera.movimientoCajaId ? num(primera.saldoAnterior) : num(primera.saldoActual);
      }
      const contabilidad = r2(lineasCuenta.reduce((a, l) => a + importeLinea(l, cuenta.esME), 0));
      tesoreria = r2(tesoreria);
      const diferencia = r2(contabilidad - tesoreria);

      // Asientos por movimiento (el del movimiento o el de su par de transferencia) en esta cuenta
      const lineasDeMovimiento = new Map();
      const infoAsiento = new Map();
      const sinMovimiento = [];
      let saldoInicialContable = 0;
      for (const l of lineasCuenta) {
        const a = l.asientoContable;
        const importe = importeLinea(l, cuenta.esME);
        if (a.esSaldoInicial) {
          saldoInicialContable += importe;
          continue;
        }
        if (submodulo && a.submoduloOrigenId === submodulo.id && a.procesoOrigenId) {
          lineasDeMovimiento.set(String(a.procesoOrigenId), r2((lineasDeMovimiento.get(String(a.procesoOrigenId)) || 0) + importe));
          if (!infoAsiento.has(String(a.procesoOrigenId))) infoAsiento.set(String(a.procesoOrigenId), { numeroAsiento: a.numeroAsiento, fecha: a.fechaAsiento, descripcion: a.glosa || "", estado: Number(a.estadoId) === ESTADO_ASIENTO_CONTABLE.PENDIENTE ? "PENDIENTE" : "APROBADO" });
        } else {
          sinMovimiento.push({ numeroAsiento: a.numeroAsiento, fecha: a.fechaAsiento, descripcion: a.glosa || "", origen: a.submoduloOrigen?.nombre || "Contabilidad", estado: Number(a.estadoId) === ESTADO_ASIENTO_CONTABLE.PENDIENTE ? "PENDIENTE" : "APROBADO", importe });
        }
      }
      const movimientosSinAsiento = [];
      const importesDistintos = [];
      const propios = new Set(filasCuenta.filter((f) => f.movimientoCajaId).map((f) => String(f.movimientoCajaId)));
      const usados = new Set();
      for (const f of filasCuenta) {
        if (!f.movimientoCajaId || !f.movimientoCaja) continue;
        const importeTesoreria = r2(num(f.ingresos) - num(f.egresos));
        const propio = lineasDeMovimiento.get(String(f.movimientoCajaId));
        if (propio !== undefined) usados.add(String(f.movimientoCajaId));
        // Sin asiento propio: el de otro movimiento de su misma operación que tenga línea en esta cuenta y no sea de esta cuenta (transferencia entre cuentas propias)
        const ref = f.movimientoCaja.refOperacionEspecializadaMovCaja ? String(f.movimientoCaja.refOperacionEspecializadaMovCaja) : null;
        const claveHermano = propio === undefined && ref
          ? [...lineasDeMovimiento.keys()].find((k) => !propios.has(k) && !usados.has(k) && operacionDe.get(k) === ref)
          : undefined;
        if (claveHermano) usados.add(claveHermano);
        const importeAsiento = propio !== undefined ? propio : claveHermano ? lineasDeMovimiento.get(claveHermano) : undefined;
        if (importeAsiento === undefined) {
          movimientosSinAsiento.push({ movimientoId: f.movimientoCajaId, fecha: f.movimientoCaja.fechaOperacionMovCaja || f.fecha, descripcion: f.movimientoCaja.descripcion || "", importe: importeTesoreria });
        } else if (Math.abs(importeAsiento - importeTesoreria) > 0.01) {
          importesDistintos.push({ movimientoId: f.movimientoCajaId, fecha: f.movimientoCaja.fechaOperacionMovCaja || f.fecha, descripcion: f.movimientoCaja.descripcion || "", importeTesoreria, importeContabilidad: importeAsiento, diferencia: r2(importeAsiento - importeTesoreria) });
        }
      }
      // Líneas de asientos de movimientos de otra cuenta que ningún movimiento de esta cuenta reclamó: asientos sin su movimiento de caja en esta cuenta
      for (const [clave, importe] of lineasDeMovimiento) {
        if (propios.has(clave) || usados.has(clave)) continue;
        const info = infoAsiento.get(clave) || {};
        sinMovimiento.push({ numeroAsiento: info.numeroAsiento, fecha: info.fecha, descripcion: info.descripcion || "", origen: "Movimiento de caja de otra cuenta", estado: info.estado, importe });
      }
      const totalSinMovimiento = r2(sinMovimiento.reduce((a, x) => a + x.importe, 0));
      const totalSinAsiento = r2(-movimientosSinAsiento.reduce((a, x) => a + x.importe, 0));
      const totalDistintos = r2(importesDistintos.reduce((a, x) => a + x.diferencia, 0));
      const diferenciaSaldoInicial = r2(saldoInicialContable - saldoInicialTesoreria);
      const explicado = r2(totalSinMovimiento + totalSinAsiento + totalDistintos + diferenciaSaldoInicial);
      resultado.push({
        codigo: cuenta.codigo,
        nombre: cuenta.nombre,
        moneda: cuenta.esME ? "US" : "MN",
        cuentasCorrientes: cuenta.cuentasCorrientes.map((c) => c.numeroCuenta).join(", "),
        tesoreria,
        contabilidad,
        diferencia,
        cuadra: Math.abs(diferencia) < 0.01,
        partidas: {
          asientosSinMovimiento: { total: totalSinMovimiento, cantidad: sinMovimiento.length, items: sinMovimiento.slice(0, MAX_ITEMS) },
          movimientosSinAsiento: { total: totalSinAsiento, cantidad: movimientosSinAsiento.length, items: movimientosSinAsiento.slice(0, MAX_ITEMS) },
          importesDistintos: { total: totalDistintos, cantidad: importesDistintos.length, items: importesDistintos.slice(0, MAX_ITEMS) },
          saldoInicial: { tesoreria: r2(saldoInicialTesoreria), contabilidad: r2(saldoInicialContable), diferencia: diferenciaSaldoInicial },
        },
        noExplicado: r2(diferencia - explicado),
      });
    }

    return {
      empresa,
      fechaHasta: hasta,
      incluyePendientes: incluirPendientes,
      cuentas: resultado,
      resumen: { cuentas: resultado.length, conDiferencia: resultado.filter((c) => !c.cuadra).length },
    };
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && String(err.code).startsWith("P")) throw new DatabaseError("Error de base de datos al conciliar caja y bancos", err.message);
    throw err;
  }
}

export default { conciliar };
