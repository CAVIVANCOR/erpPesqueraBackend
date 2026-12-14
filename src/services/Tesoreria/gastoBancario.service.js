import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, DatabaseError } from "../../utils/errors.js";
import correlativoService from "./correlativoOperacionCaja.service.js";
import { TIPO_LIBRO } from "../../utils/tiposLibroContable.js";
import { entidadDeBanco } from "../../utils/entidadBanco.js";
import { CONCEPTOS_GASTO_BANCARIO } from "../../utils/gastoBancario.constants.js";
import { MONEDA_SOLES_ID, ESTADO_MOVIMIENTO_CAJA_VALIDADO } from "../../utils/letrasCambio.constants.js";
import { obtenerTipoPorRol } from "./tipoMovimientoSistema.service.js";
import { obtenerCuentas, exigirCentroCosto, obtenerPeriodoAbierto, crearAsientoLetra } from "./letraCambioBase.service.js";

/**
 * ════════════════════════════════════════════════════════════════════════════
 * SERVICIO: REGISTRO ESPECIALIZADO DE GASTOS BANCARIOS
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Cargos que el banco hace a la cuenta sin que nazcan de otra operación (comisión de mantenimiento, comisión por
 * retención judicial, ITF, portes...). Sin cuenta por pagar ni comprobante: nacen directo en caja y contabilidad.
 *
 * Una operación (un correlativo) puede tener varias líneas; cada línea es un EGRESO de caja aparte (tipo de
 * movimiento ITF/COMISIÓN) con su saldo en cascada y su asiento:
 *     DEBE 679401 (comisiones) o 641201 (ITF)  ·  HABER cuenta contable del banco de la cuenta corriente elegida
 * El ITF y la comisión nunca se restan de otro monto: siempre son movimientos aparte.
 */

const num = (v) => Number(v || 0);
const r2 = (v) => Math.round(num(v) * 100) / 100;
const aBooleano = (valor) => (typeof valor === "string" ? valor === "true" : Boolean(valor));

export const listarConceptos = () =>
  Object.entries(CONCEPTOS_GASTO_BANCARIO).map(([codigo, c]) => ({ codigo, etiqueta: c.etiqueta, cuenta: c.cuenta, esDevolucion: Boolean(c.esDevolucion) }));

export async function registrar(datos) {
  const { empresaId, cuentaCorrienteId, medioPagoId, fecha, usuarioId } = datos;
  try {
    if (!empresaId) throw new ValidationError("Seleccione la empresa del gasto bancario.");
    if (!cuentaCorrienteId) throw new ValidationError("Seleccione la cuenta corriente donde el banco hizo el cargo.");
    if (!medioPagoId) throw new ValidationError("Seleccione el medio de pago.");
    if (!fecha) throw new ValidationError("Indique la fecha del cargo del banco.");
    const lineas = Array.isArray(datos.lineas) ? datos.lineas : [];
    if (lineas.length === 0) throw new ValidationError("Agregue al menos un gasto bancario (concepto y monto).");
    lineas.forEach((l, i) => {
      if (!CONCEPTOS_GASTO_BANCARIO[l.concepto]) throw new ValidationError(`La línea ${i + 1} no tiene un concepto válido de gasto bancario.`);
      if (!(r2(l.monto) > 0)) throw new ValidationError(`El monto de la línea ${i + 1} (${CONCEPTOS_GASTO_BANCARIO[l.concepto].etiqueta}) debe ser mayor a cero.`);
    });

    // CARGOS (egresos) o DEVOLUCIONES del banco (ingresos): una operación es de un solo tipo para que su movimiento, su saldo y su reversión sean claros
    const esDevolucion = lineas.some((l) => CONCEPTOS_GASTO_BANCARIO[l.concepto].esDevolucion);
    if (esDevolucion && !lineas.every((l) => CONCEPTOS_GASTO_BANCARIO[l.concepto].esDevolucion)) {
      throw new ValidationError("No mezcle cargos y devoluciones del banco en una misma operación: regístrelos por separado.");
    }

    return await prisma.$transaction(async (tx) => {
      const empresa = await tx.empresa.findUnique({ where: { id: Number(empresaId) }, select: { id: true, razonSocial: true } });
      if (!empresa) throw new NotFoundError("La empresa indicada no existe.");

      const cuenta = await tx.cuentaCorriente.findUnique({
        where: { id: Number(cuentaCorrienteId) },
        include: { banco: { select: { id: true, nombre: true } }, moneda: { select: { id: true, simbolo: true, codigoSunat: true } } },
      });
      if (!cuenta) throw new NotFoundError("Cuenta corriente no encontrada.");
      if (Number(cuenta.empresaId) !== Number(empresa.id)) {
        throw new ValidationError(`La cuenta corriente no pertenece a ${empresa.razonSocial}. Elija una cuenta de esa empresa.`);
      }
      if (!cuenta.cuentaContableId) {
        throw new ValidationError(`La cuenta corriente ${cuenta.numeroCuenta || cuenta.id} no tiene cuenta contable asociada. Asígnela en el mantenimiento de cuentas corrientes.`);
      }
      const medioPago = await tx.medioPago.findUnique({ where: { id: Number(medioPagoId) } });
      if (!medioPago) throw new NotFoundError("Medio de pago no encontrado.");
      // Rol ITF_COMISION: el resolutor valida que exista, esté activo y sea un egreso de caja
      // Devolución del banco: el usuario elige el tipo de movimiento de INGRESO (como en las demás operaciones); si no lo envía, se usa el que tenga la función
      // "Devolución del banco". El cargo (egreso) sigue usando la función ITF y comisión.
      let tipoMovimiento;
      if (esDevolucion && datos.tipoMovimientoId) {
        tipoMovimiento = await tx.tipoMovEntregaRendir.findUnique({ where: { id: Number(datos.tipoMovimientoId) } });
        if (!tipoMovimiento) throw new NotFoundError("El tipo de movimiento elegido no existe.");
        if (!tipoMovimiento.activo) throw new ValidationError(`El tipo de movimiento "${tipoMovimiento.nombre}" está inactivo: elija otro.`);
        if (!tipoMovimiento.esIngreso) throw new ValidationError(`El tipo de movimiento "${tipoMovimiento.nombre}" es de egreso: una devolución del banco es un ingreso, elija un tipo de ingreso.`);
      } else {
        tipoMovimiento = await obtenerTipoPorRol(esDevolucion ? "DEVOLUCION_BANCO" : "ITF_COMISION", tx);
      }

      const monedaId = Number(cuenta.monedaId);
      const extranjera = monedaId !== MONEDA_SOLES_ID;
      // El TC de la operación (el del día o el que editó el usuario) es obligatorio en cualquier moneda y se graba en los
      // movimientos de caja (tcMovimiento); los asientos en soles siguen convirtiendo con 1 (tc).
      const tcMovimiento = num(datos.tipoCambio);
      if (!(tcMovimiento > 0)) throw new ValidationError("Ingrese el tipo de cambio (venta) de la fecha de la operación.");
      const tc = extranjera ? tcMovimiento : 1;
      const aSoles = (importe) => (extranjera ? r2(importe * tc) : r2(importe));

      const codigos = [...new Set(lineas.map((l) => CONCEPTOS_GASTO_BANCARIO[l.concepto].cuenta))];
      const cuentaPlan = await obtenerCuentas(tx, codigos);
      // Devolución de un ejercicio cerrado: cuenta alternativa elegida por la contadora (activa); si no, la misma cuenta del cargo (extorno del gasto)
      const alternativas = new Map();
      for (const l of lineas) {
        if (!esDevolucion || !l.cuentaAlternativaId) continue;
        const alterna = await tx.planCuentasContable.findUnique({ where: { id: BigInt(l.cuentaAlternativaId) } });
        if (!alterna || !alterna.activo) throw new ValidationError("La cuenta alternativa elegida para la devolución no existe o está inactiva en el plan de cuentas.");
        alternativas.set(String(l.cuentaAlternativaId), alterna);
      }

      const submoduloMovCaja = await tx.submoduloSistema.findFirst({ where: { nombreModeloOrigen: "MovimientoCaja", activo: true } });
      if (!submoduloMovCaja) throw new ValidationError('No se encontró el submódulo "MovimientoCaja".');

      const esGerencial = aBooleano(datos.esGerencial);
      const fechaContable = new Date(fecha);
      const correlativo = await correlativoService.generarCorrelativo(empresa.id, tx);
      const periodo = await obtenerPeriodoAbierto(tx, empresa.id, fechaContable, empresa.razonSocial);
      const numeroOperacion = datos.numeroOperacion ? String(datos.numeroOperacion).slice(0, 40) : null;
      const glosaGeneral = datos.descripcion ? String(datos.descripcion).trim() : "";
      const bancoEntidad = entidadDeBanco(cuenta.banco);

      const baseMovimiento = {
        refOperacionEspecializadaMovCaja: correlativo,
        empresaId: Number(empresa.id),
        monedaId: cuenta.monedaId,
        medioPagoId: Number(medioPagoId),
        fechaOperacionMovCaja: fechaContable,
        estadoId: ESTADO_MOVIMIENTO_CAJA_VALIDADO,
        esGerencial,
        tipoCambio: tcMovimiento,
        usuarioId: usuarioId ? Number(usuarioId) : null,
        fechaMotivoOperacion: new Date(),
        usuarioMotivoOperacionId: usuarioId ? Number(usuarioId) : null,
        tipoMovimientoId: tipoMovimiento.id,
        entidadComercialId: bancoEntidad,
        // Cargo: sale de la cuenta (origen). Devolución: entra a la cuenta (destino)
        ...(esDevolucion ? { cuentaCorrienteDestinoId: cuenta.id } : { cuentaCorrienteOrigenId: cuenta.id }),
        numeroOperacionPagoBanco: numeroOperacion,
        fechaOperacionPagoBanco: fechaContable,
      };
      const paramsAsiento = { empresaId: Number(empresa.id), periodo, fecha: fechaContable, tipoLibroId: TIPO_LIBRO.CAJA_BANCOS, submodulo: submoduloMovCaja, tipoCambio: tcMovimiento, usuarioId, esGerencial };
      const referencia = `${cuenta.banco?.nombre || "BANCO"} CTA. ${cuenta.numeroCuenta || cuenta.id} - OP. N° ${correlativo}`;

      // ── Una línea = un egreso de caja (saldo en cascada) + su asiento ──
      let saldoAnterior = null;
      const registros = [];
      for (const linea of lineas) {
        const concepto = CONCEPTOS_GASTO_BANCARIO[linea.concepto];
        const monto = r2(linea.monto);
        // Referencia opcional al cargo original (N° de operación del ITF o la comisión que se devuelve)
        const referenciaOriginal = esDevolucion && linea.operacionOriginal ? `REF. OP. ORIGINAL ${String(linea.operacionOriginal).trim().slice(0, 40)}` : "";
        const detalle = [concepto.etiqueta, (linea.glosa && String(linea.glosa).trim()) || glosaGeneral, referenciaOriginal].filter(Boolean).join(" - ");

        // Si la referencia es un correlativo de operación de esta cuenta, la devolución no puede superar lo cobrado en esa operación
        if (esDevolucion && linea.operacionOriginal && /^\d+$/.test(String(linea.operacionOriginal).trim())) {
          const cobrados = await tx.movimientoCaja.findMany({
            where: {
              refOperacionEspecializadaMovCaja: BigInt(String(linea.operacionOriginal).trim()),
              empresaId: Number(empresa.id),
              cuentaCorrienteOrigenId: cuenta.id,
              descripcion: { startsWith: concepto.prefijoCargo },
            },
            select: { monto: true },
          });
          const totalCobrado = r2(cobrados.reduce((a, m) => a + num(m.monto), 0));
          if (totalCobrado > 0 && monto > totalCobrado + 0.001) {
            throw new ValidationError(`La devolución de ${concepto.etiqueta.toLowerCase().replace("devolución de ", "")} (${monto.toFixed(2)}) supera lo cobrado en la operación ${String(linea.operacionOriginal).trim()} (${totalCobrado.toFixed(2)}): revise el monto o la operación de referencia.`);
          }
        }

        const movimiento = await tx.movimientoCaja.create({
          data: { ...baseMovimiento, monto, descripcion: `${concepto.prefijo} - ${detalle}` },
        });
        if (saldoAnterior === null) {
          const ultimo = await tx.saldoCuentaCorriente.findFirst({ where: { cuentaCorrienteId: cuenta.id }, orderBy: [{ fecha: "desc" }, { id: "desc" }] });
          saldoAnterior = ultimo ? Number(ultimo.saldoActual) : 0;
        }
        const saldo = await tx.saldoCuentaCorriente.create({
          data: {
            cuentaCorrienteId: cuenta.id,
            empresaId: cuenta.empresaId,
            fecha: fechaContable,
            saldoAnterior,
            ingresos: esDevolucion ? monto : 0,
            egresos: esDevolucion ? 0 : monto,
            saldoActual: esDevolucion ? saldoAnterior + monto : saldoAnterior - monto,
            movimientoCajaId: movimiento.id,
            centroCostoId: null,
            conciliado: false,
          },
        });
        saldoAnterior = Number(saldo.saldoActual);

        const plan = linea.cuentaAlternativaId && esDevolucion ? alternativas.get(String(linea.cuentaAlternativaId)) : cuentaPlan(concepto.cuenta);
        const asiento = await crearAsientoLetra(tx, {
          ...paramsAsiento,
          glosa: `${concepto.glosaAsiento} - ${detalle} - ${referencia}`,
          procesoOrigenId: movimiento.id,
          monedaId: cuenta.monedaId,
          totalCabecera: monto,
          // Cargo: DEBE gasto / HABER banco. Devolución (extorno): DEBE banco / HABER la cuenta del gasto
          lineas: esDevolucion
            ? [
                { planCuentaId: cuenta.cuentaContableId, debe: aSoles(monto), haber: 0, debeME: extranjera ? monto : null },
                { planCuentaId: plan.id, debe: 0, haber: aSoles(monto), haberME: extranjera ? monto : null, centroCostoId: exigirCentroCosto(plan) },
              ]
            : [
                { planCuentaId: plan.id, debe: aSoles(monto), haber: 0, debeME: extranjera ? monto : null, centroCostoId: exigirCentroCosto(plan) },
                { planCuentaId: cuenta.cuentaContableId, debe: 0, haber: aSoles(monto), haberME: extranjera ? monto : null },
              ],
        });
        registros.push({ linea, concepto, monto, movimiento, saldo, asiento });
      }

      await tx.movimientoCaja.updateMany({ where: { id: { in: registros.map((r) => r.movimiento.id) } }, data: { asientosGenerados: true } });

      // ── Respuesta (misma forma que el resto de operaciones especializadas) ──
      const completos = await tx.movimientoCaja.findMany({
        where: { id: { in: registros.map((r) => r.movimiento.id) } },
        include: {
          tipoMovimiento: true,
          moneda: true,
          medioPago: true,
          empresa: true,
          entidadComercial: { select: { id: true, razonSocial: true, numeroDocumento: true } },
          cuentaCorrienteOrigen: { include: { banco: true, moneda: true, empresa: true } },
          cuentaCorrienteDestino: { include: { banco: true, moneda: true, empresa: true } },
        },
      });
      const porId = Object.fromEntries(completos.map((m) => [m.id.toString(), m]));
      const total = r2(registros.reduce((a, r) => a + r.monto, 0));

      return {
        success: true,
        message: `${esDevolucion ? "Devoluciones del banco registradas" : "Gastos bancarios registrados"} exitosamente (operación N° ${correlativo}): ${cuenta.moneda.simbolo} ${total.toFixed(2)}`,
        data: {
          correlativo: Number(correlativo),
          esDevolucion,
          empresa: { id: empresa.id, razonSocial: empresa.razonSocial },
          cuenta: { id: cuenta.id, numeroCuenta: cuenta.numeroCuenta, banco: cuenta.banco?.nombre || null, moneda: cuenta.moneda },
          lineas: registros.map((r) => ({
            concepto: r.linea.concepto,
            etiqueta: r.concepto.etiqueta,
            cuentaGasto: r.asiento && r.linea.cuentaAlternativaId && esDevolucion ? alternativas.get(String(r.linea.cuentaAlternativaId)).codigoCuenta : r.concepto.cuenta,
            monto: r.monto,
            movimientoCajaId: r.movimiento.id,
            movimiento: porId[r.movimiento.id.toString()] || null,
            saldo: {
              saldoAnterior: Number(r.saldo.saldoAnterior),
              ingresos: Number(r.saldo.ingresos),
              egresos: Number(r.saldo.egresos),
              saldoActual: Number(r.saldo.saldoActual),
            },
            asiento: {
              id: r.asiento.id,
              numeroAsiento: r.asiento.numeroAsiento,
              procesoOrigenId: r.asiento.procesoOrigenId,
              glosa: r.asiento.glosa,
              totalDebe: Number(r.asiento.totalDebe),
              totalHaber: Number(r.asiento.totalHaber),
            },
          })),
          movimientoPrincipalId: registros[0].movimiento.id,
          movimientoIds: registros.map((r) => r.movimiento.id),
          resumen: { total, lineas: registros.length, esGerencial, saldoFinalCuenta: saldoAnterior },
        },
      };
    }, { timeout: 60000 });
  } catch (err) {
    if (err instanceof ValidationError || err instanceof NotFoundError) throw err;
    if (err.code && String(err.code).startsWith("P")) throw new DatabaseError("Error de base de datos al registrar los gastos bancarios", err.message);
    throw err;
  }
}

export default { registrar, listarConceptos };
