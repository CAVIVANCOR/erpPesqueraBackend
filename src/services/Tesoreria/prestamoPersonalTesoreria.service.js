import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, ConflictError, DatabaseError } from "../../utils/errors.js";
import correlativoService from "./correlativoOperacionCaja.service.js";
import { obtenerIdTipoPorRol } from "./tipoMovimientoSistema.service.js";
import { TIPO_LIBRO } from "../../utils/tiposLibroContable.js";
import { entidadDeBanco } from "../../utils/entidadBanco.js";
import { ESTADO_ASIENTO_CONTABLE } from "../../utils/estados.constants.js";
import { MONEDA_SOLES_ID, CODIGOS_CUENTAS_ITF_COMISION, ESTADO_MOVIMIENTO_CAJA_VALIDADO } from "../../utils/letrasCambio.constants.js";
import { obtenerCuentas, exigirCentroCosto, obtenerPeriodoAbierto, crearAsientoLetra, obtenerMedioPagoCanje, obtenerPersonalDeUsuario, TOLERANCIA, num, r2 } from "./letraCambioBase.service.js";
import {
  ESTADO_PRESTAMO_PERSONAL,
  ESTADO_CUOTA_PRESTAMO_PERSONAL,
  TIPO_COBRO_CUOTA_PERSONAL,
  CUENTA_PRESTAMO_PERSONAL,
  CUENTA_PRESTAMO_LOCADOR,
  CUENTA_HONORARIOS_POR_PAGAR,
  MEDIO_PAGO_CRUCE_PRESTAMO,
  PREFIJO_CUENTA_REMUNERACIONES,
  MODELO_ORIGEN_COBRO_CUOTA_PERSONAL,
  CODIGO_CLAVE_GERENTE_REQUERIDA,
} from "../../utils/prestamoPersonal.constants.js";
import { TIPO_DOC_ID } from "../../utils/tiposDocumento.constants.js";
import { MODULO_RECURSOS_HUMANOS_ID } from "../../utils/planilla.constants.js";
import { ESTADO_CUENTA_POR_PAGAR } from "../../utils/estados.constants.js";
import { calcularEstadoCxP } from "../CuentasPorCobrarPagar/cuentaPorPagar.service.js";
import { estadoPorDescripcion, obtenerPoliticas, excesoDePlazo, validarFrecuencia, fechaInicioFiscalLocadores } from "../RecursosHumanos/prestamoPersonal.service.js";
import aprobacionGerenteService from "../Usuarios/aprobacionGerente.service.js";

/**
 * ════════════════════════════════════════════════════════════════════════════
 * SERVICIO: TESORERÍA DE PRÉSTAMOS AL PERSONAL (sin interés)
 * ════════════════════════════════════════════════════════════════════════════
 *
 *   DESEMBOLSO (egreso de caja)           DEBE 141111 / 141112 Préstamos al personal   HABER banco (cuenta contable de la cuenta corriente)
 *   COBRO por CRUCE CONTRA EL SUELDO      DEBE 411101 / 411102 (cuenta del tipo de deuda de sueldos o salarios)   HABER 141111 / 141112
 *     Sin movimiento de caja: reduce la deuda de remuneraciones del trabajador y Caja le paga el neto.
 *   COBRO por PAGO ANTICIPADO AL BANCO (ingreso de caja)   DEBE banco   HABER 141111 / 141112
 *
 * ITF y comisión bancaria son movimientos de caja y asientos aparte (convención de Tesorería). Una sola transacción por operación.
 */

const ESTADOS_DEUDA_PERSONAL = { PENDIENTE: 114, PAGO_PARCIAL: 115, PAGADO: 116, ANULADO: 118, CANJEADO: 119 };
const MARCA_COBRO = (cobroId) => `[PPC:${cobroId}]`;
const aBooleano = (valor) => (typeof valor === "string" ? valor === "true" : Boolean(valor));

const manejarError = (err, contexto) => {
  if (err instanceof ValidationError || err instanceof NotFoundError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${contexto}`, err.message);
  throw err;
};

/** Movimiento de caja + registro de saldo en cascada (mismo helper que los demás préstamos de Tesorería). */
const crearMovimiento = async (tx, cuenta, { data, ingreso = false, saldoAnteriorManual = null }) => {
  const movimiento = await tx.movimientoCaja.create({ data });
  const ultimo = saldoAnteriorManual !== null ? null : await tx.saldoCuentaCorriente.findFirst({ where: { cuentaCorrienteId: cuenta.id }, orderBy: [{ fecha: "desc" }, { id: "desc" }] });
  const saldoAnterior = saldoAnteriorManual !== null ? Number(saldoAnteriorManual) : ultimo ? Number(ultimo.saldoActual) : 0;
  const registro = await tx.saldoCuentaCorriente.create({
    data: {
      cuentaCorrienteId: cuenta.id,
      empresaId: cuenta.empresaId,
      fecha: data.fechaOperacionMovCaja,
      saldoAnterior,
      ingresos: ingreso ? data.monto : 0,
      egresos: ingreso ? 0 : data.monto,
      saldoActual: ingreso ? saldoAnterior + data.monto : saldoAnterior - data.monto,
      movimientoCajaId: movimiento.id,
      centroCostoId: null,
      conciliado: false,
    },
  });
  return { movimiento, saldoActual: Number(registro.saldoActual) };
};

/** Datos comunes de una operación con banco: cuenta, medio de pago, tipo de movimiento y tipo de cambio. */
const validarOperacionBancaria = async (tx, { prestamo, datos, esIngreso }) => {
  if (!datos.cuentaCorrienteId || !datos.medioPagoId || !datos.tipoMovimientoId) {
    throw new ValidationError("La cuenta corriente, el medio de pago y el tipo de movimiento son obligatorios.");
  }
  const cuenta = await tx.cuentaCorriente.findUnique({
    where: { id: Number(datos.cuentaCorrienteId) },
    include: { banco: { select: { id: true, nombre: true, enlaceEntidadComercialId: true } }, moneda: { select: { id: true, simbolo: true, codigoSunat: true } } },
  });
  if (!cuenta) throw new NotFoundError("Cuenta corriente no encontrada.");
  if (Number(cuenta.empresaId) !== Number(prestamo.empresaId)) {
    throw new ValidationError(`La cuenta corriente no pertenece a ${prestamo.empresa.razonSocial}, la empresa del préstamo. Elija una cuenta de esa empresa.`);
  }
  if (!cuenta.cuentaContableId) {
    throw new ValidationError(`La cuenta corriente ${cuenta.numeroCuenta || cuenta.id} no tiene cuenta contable asociada. Asígnela en el mantenimiento de cuentas corrientes.`);
  }
  if (Number(cuenta.monedaId) !== Number(prestamo.monedaId)) {
    throw new ValidationError(`La cuenta corriente está en ${cuenta.moneda.simbolo} y el préstamo en ${prestamo.moneda.simbolo}: elija una cuenta en la moneda del préstamo.`);
  }
  const medioPago = await tx.medioPago.findUnique({ where: { id: Number(datos.medioPagoId) } });
  if (!medioPago) throw new NotFoundError("Medio de pago no encontrado.");
  const tipoMovimiento = await tx.tipoMovEntregaRendir.findFirst({ where: { id: Number(datos.tipoMovimientoId), activo: true } });
  if (!tipoMovimiento) throw new NotFoundError("Tipo de movimiento no encontrado o inactivo.");
  if (Boolean(tipoMovimiento.esIngreso) !== esIngreso) {
    throw new ValidationError(`El tipo de movimiento "${tipoMovimiento.nombre}" es ${tipoMovimiento.esIngreso ? "un ingreso" : "un egreso"}, pero esta operación es ${esIngreso ? "un ingreso" : "un egreso"} de caja. Elija otro tipo de movimiento.`);
  }
  const extranjera = Number(prestamo.monedaId) !== MONEDA_SOLES_ID;
  const tcMovimiento = num(datos.tipoCambio);
  if (!(tcMovimiento > 0)) throw new ValidationError("Ingrese el tipo de cambio (venta) de la fecha de la operación.");
  const itf = r2(datos.itf);
  const comision = r2(datos.comision);
  if (itf < 0) throw new ValidationError("El ITF no puede ser negativo.");
  if (comision < 0) throw new ValidationError("La comisión no puede ser negativa.");
  return { cuenta, medioPago, tipoMovimiento, extranjera, tcMovimiento, tc: extranjera ? tcMovimiento : 1, itf, comision };
};

/** Cuenta del activo "Préstamos al personal" según la moneda del préstamo. */
const codigoCuentaPrestamo = (prestamo) => {
  // Locador de servicios y personal sin contrato formal (gerencial): no son trabajadores en planilla, su préstamo va a "Préstamos a terceros" (169901, solo soles)
  if (prestamo.esLocador || prestamo.esGerencial) {
    const codigoLocador = CUENTA_PRESTAMO_LOCADOR[prestamo.moneda.codigoSunat];
    if (!codigoLocador) {
      throw new ValidationError(`Los préstamos a locadores de servicios y al personal sin contrato formal solo se otorgan en soles (cuenta ${CUENTA_PRESTAMO_LOCADOR.PEN}); este préstamo está en ${prestamo.moneda.codigoSunat}.`);
    }
    return codigoLocador;
  }
  const codigo = CUENTA_PRESTAMO_PERSONAL[prestamo.moneda.codigoSunat];
  if (!codigo) throw new ValidationError(`No hay cuenta contable de préstamos al personal definida para la moneda ${prestamo.moneda.codigoSunat}.`);
  return codigo;
};

/** Movimientos de ITF y comisión (egresos aparte) con sus asientos; devuelve lo creado. */
const registrarGastosBancarios = async (tx, ctx) => {
  const { cuenta, itf, comision, baseMovimiento, TIPO_ITF_COMISION, saldoActual, descripcion, cuentaPlan, aSoles, extranjera, paramsAsiento, referencia } = ctx;
  const resultado = { itfRegistro: null, comisionRegistro: null, asientos: [] };
  const gasto = async (registro, importe, codigo, glosa) => {
    const c = cuentaPlan(codigo);
    return crearAsientoLetra(tx, {
      ...paramsAsiento,
      glosa,
      procesoOrigenId: registro.movimiento.id,
      monedaId: cuenta.monedaId,
      totalCabecera: importe,
      lineas: [
        { planCuentaId: c.id, debe: aSoles(importe), haber: 0, debeME: extranjera ? importe : null, centroCostoId: exigirCentroCosto(c) },
        { planCuentaId: cuenta.cuentaContableId, debe: 0, haber: aSoles(importe), haberME: extranjera ? importe : null },
      ],
    });
  };
  if (itf > 0) {
    resultado.itfRegistro = await crearMovimiento(tx, cuenta, {
      saldoAnteriorManual: saldoActual,
      data: { ...baseMovimiento, entidadComercialId: entidadDeBanco(cuenta.banco), tipoMovimientoId: TIPO_ITF_COMISION, monto: itf, cuentaCorrienteOrigenId: cuenta.id, descripcion: `ITF - ${descripcion}` },
    });
    resultado.asientos.push(await gasto(resultado.itfRegistro, itf, CODIGOS_CUENTAS_ITF_COMISION.ITF, `POR EL ITF - ${referencia}`));
  }
  if (comision > 0) {
    resultado.comisionRegistro = await crearMovimiento(tx, cuenta, {
      saldoAnteriorManual: resultado.itfRegistro?.saldoActual ?? saldoActual,
      data: { ...baseMovimiento, entidadComercialId: entidadDeBanco(cuenta.banco), tipoMovimientoId: TIPO_ITF_COMISION, monto: comision, cuentaCorrienteOrigenId: cuenta.id, descripcion: `Comisión - ${descripcion}` },
    });
    resultado.asientos.push(await gasto(resultado.comisionRegistro, comision, CODIGOS_CUENTAS_ITF_COMISION.COMISIONES_BANCARIAS, `POR LA COMISIÓN BANCARIA - ${referencia}`));
  }
  return resultado;
};

/**
 * Detalle de los movimientos de caja de una operación con banco para la pantalla de confirmación: cada movimiento con su tipo, moneda y
 * cuenta, y los saldos de cuenta que dejó. Mismo contrato que las demás operaciones especializadas (principal, ITF y comisión).
 */
const detalleOperacionBancaria = async (tx, { principal, gastos, esIngreso }) => {
  const registros = [
    { clave: "principal", etiqueta: esIngreso ? "Ingreso" : "Egreso", registro: principal },
    { clave: "itf", etiqueta: "ITF", registro: gastos.itfRegistro },
    { clave: "comision", etiqueta: "Comisión", registro: gastos.comisionRegistro },
  ].filter((r) => r.registro);
  const ids = registros.map((r) => r.registro.movimiento.id);
  const completos = await tx.movimientoCaja.findMany({
    where: { id: { in: ids } },
    include: {
      tipoMovimiento: true,
      moneda: true,
      cuentaCorrienteOrigen: { include: { banco: true, moneda: true } },
      cuentaCorrienteDestino: { include: { banco: true, moneda: true } },
    },
  });
  const porId = Object.fromEntries(completos.map((m) => [String(m.id), m]));
  const etiquetaPorId = Object.fromEntries(registros.map((r) => [String(r.registro.movimiento.id), r.etiqueta]));
  const saldos = await tx.saldoCuentaCorriente.findMany({ where: { movimientoCajaId: { in: ids } }, orderBy: { id: "asc" } });
  return {
    movimientos: Object.fromEntries(registros.map((r) => [r.clave, porId[String(r.registro.movimiento.id)] || null])),
    saldosCuentaCorriente: saldos
      .filter((s) => etiquetaPorId[String(s.movimientoCajaId)])
      .map((s) => ({
        tipo: etiquetaPorId[String(s.movimientoCajaId)],
        movimientoCajaId: s.movimientoCajaId,
        saldoAnterior: Number(s.saldoAnterior),
        ingresos: Number(s.ingresos),
        egresos: Number(s.egresos),
        saldoActual: Number(s.saldoActual),
      })),
    movimientoITFId: gastos.itfRegistro?.movimiento.id || null,
    movimientoComisionId: gastos.comisionRegistro?.movimiento.id || null,
  };
};

/** Asientos para la pantalla de confirmación: con el movimiento del que nacen (voucher contable) y la moneda del préstamo. */
const asientosParaConfirmacion = (asientos, moneda) =>
  asientos.map((a) => ({
    id: a.id,
    numeroAsiento: a.numeroAsiento,
    procesoOrigenId: a.procesoOrigenId,
    glosa: a.glosa,
    totalDebe: Number(a.totalDebe),
    totalHaber: Number(a.totalHaber),
    moneda: { id: moneda.id, simbolo: moneda.simbolo },
  }));

const cargarPrestamo = async (tx, id) => {
  await tx.$queryRaw`SELECT id FROM "PrestamoPersonal" WHERE id = ${BigInt(id)} FOR UPDATE`;
  const prestamo = await tx.prestamoPersonal.findUnique({
    where: { id: BigInt(id) },
    include: {
      personal: { select: { id: true, nombres: true, apellidos: true, enlaceEntidadComercialId: true } },
      moneda: { select: { id: true, simbolo: true, codigoSunat: true } },
      empresa: { select: { id: true, razonSocial: true } },
      cuotas: { orderBy: { numeroCuota: "asc" } },
    },
  });
  if (!prestamo) throw new NotFoundError("El préstamo al personal no existe.");
  return prestamo;
};

/** Recalcula cuotas y préstamo desde los cobros que quedan (no revertidos): saldos, estados y cancelación. */
export const recalcularPrestamo = async (tx, prestamoId) => {
  const [pendiente, parcial, cobrada, desembolsado, cancelado] = await Promise.all([
    estadoPorDescripcion(ESTADO_CUOTA_PRESTAMO_PERSONAL.PENDIENTE, tx),
    estadoPorDescripcion(ESTADO_CUOTA_PRESTAMO_PERSONAL.PARCIAL, tx),
    estadoPorDescripcion(ESTADO_CUOTA_PRESTAMO_PERSONAL.COBRADA, tx),
    estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.DESEMBOLSADO, tx),
    estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.CANCELADO, tx),
  ]);
  const cuotas = await tx.cuotaPrestamoPersonal.findMany({ where: { prestamoPersonalId: BigInt(prestamoId) }, include: { cobros: { where: { revertido: false } } } });
  let saldoTotal = 0;
  for (const cuota of cuotas) {
    const cobrado = r2(cuota.cobros.reduce((s, c) => s + num(c.monto), 0));
    const saldo = r2(num(cuota.montoCuota) - cobrado);
    saldoTotal = r2(saldoTotal + saldo);
    await tx.cuotaPrestamoPersonal.update({
      where: { id: cuota.id },
      data: { montoCobrado: cobrado, saldoPendiente: saldo, estadoId: saldo <= TOLERANCIA ? cobrada : cobrado > 0 ? parcial : pendiente },
    });
  }
  const prestamo = await tx.prestamoPersonal.findUnique({ where: { id: BigInt(prestamoId) }, select: { estadoId: true } });
  const anulado = await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.ANULADO, tx);
  const estadoNuevo = prestamo.estadoId === anulado ? anulado : saldoTotal <= TOLERANCIA ? cancelado : desembolsado;
  await tx.prestamoPersonal.update({ where: { id: BigInt(prestamoId) }, data: { saldoPendiente: saldoTotal, estadoId: estadoNuevo } });
  return saldoTotal;
};

// ════════════════════════════════════════════════════════════
// DESEMBOLSO
// ════════════════════════════════════════════════════════════
/**
 * Desembolsa un préstamo APROBADO: egreso de caja (+ ITF + comisión), asiento Debe 1411xx / Haber banco y préstamo DESEMBOLSADO.
 * Se valida el plazo máximo con la fecha REAL del desembolso.
 */
export const procesarDesembolso = async (datos) => {
  try {
    if (!datos.prestamoPersonalId) throw new ValidationError("Seleccione el préstamo a desembolsar.");
    if (!datos.fechaDesembolso) throw new ValidationError("La fecha del desembolso es obligatoria.");
    return await prisma.$transaction(async (tx) => {
      const TIPO_ITF_COMISION = await obtenerIdTipoPorRol("ITF_COMISION", tx);
      const prestamo = await cargarPrestamo(tx, datos.prestamoPersonalId);
      if (prestamo.estadoId !== (await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.APROBADO, tx))) {
        throw new ValidationError(`El préstamo ${prestamo.numeroPrestamo} no está APROBADO: solo se desembolsa un préstamo aprobado por el gerente.`);
      }
      const fechaContable = new Date(datos.fechaDesembolso);
      if (prestamo.cuotas.some((c) => new Date(c.fechaVencimiento).getTime() <= fechaContable.getTime())) {
        throw new ValidationError("La primera cuota vence antes o el mismo día del desembolso. Edite la fecha de la primera cuota o desembolse antes.");
      }
      const politicas = await obtenerPoliticas(prestamo.empresaId, fechaContable, tx);
      // Cronograma mayor al plazo máximo (4 meses por defecto): solo se desembolsa con la aprobación del Gerente General de la empresa, que firma con su clave.
      // La clave se valida antes de mover dinero; el código del error permite al frontend abrir el diálogo de aprobación (foto y datos del gerente).
      let aprobacionPlazo = null;
      const exceso = excesoDePlazo(prestamo.cuotas, fechaContable, politicas.plazoMaxMeses);
      if (exceso) {
        if (!datos.claveGerente) {
          const requerida = new ValidationError(
            `El cronograma del préstamo ${prestamo.numeroPrestamo} completa o supera los ${politicas.plazoMaxMeses} meses: ${exceso}. Un plazo de ${politicas.plazoMaxMeses} meses o más requiere la aprobación del Gerente General: ingrese su clave.`,
          );
          requerida.codigo = CODIGO_CLAVE_GERENTE_REQUERIDA;
          throw requerida;
        }
        const gerente = await aprobacionGerenteService.verificarClave(prestamo.empresaId, datos.claveGerente);
        aprobacionPlazo = `PLAZO MAYOR A ${politicas.plazoMaxMeses} MESES APROBADO POR EL GERENTE GENERAL ${gerente.nombre}`.toUpperCase();
      }
      await validarFrecuencia(tx, { personalId: prestamo.personalId, fechaReferencia: fechaContable, intervaloMeses: politicas.intervaloMeses, excluirId: prestamo.id });

      const monto = r2(prestamo.montoPrestamo);
      // Libro: un desembolso nuevo a un locador de servicios va FISCAL desde el corte (parámetro editable, 01/04/2026) y GERENCIAL antes; el personal
      // sin contrato formal ya nació gerencial. Todas las operaciones del préstamo (desembolso, cobros y gastos bancarios) heredan este libro.
      const esGerencial = prestamo.esGerencial || (prestamo.esLocador && fechaContable.getTime() < (await fechaInicioFiscalLocadores(tx)).getTime());
      prestamo.esGerencial = esGerencial;
      const banco = await validarOperacionBancaria(tx, { prestamo, datos, esIngreso: false });
      const { cuenta, medioPago, tipoMovimiento, extranjera, tcMovimiento, itf, comision } = banco;
      const aSoles = (importe) => (extranjera ? r2(importe * banco.tc) : r2(importe));

      const codigoPrestamo = codigoCuentaPrestamo(prestamo);
      const codigos = [codigoPrestamo];
      if (itf > 0) codigos.push(CODIGOS_CUENTAS_ITF_COMISION.ITF);
      if (comision > 0) codigos.push(CODIGOS_CUENTAS_ITF_COMISION.COMISIONES_BANCARIAS);
      const cuentaPlan = await obtenerCuentas(tx, codigos);
      const submoduloMovCaja = await tx.submoduloSistema.findFirst({ where: { nombreModeloOrigen: "MovimientoCaja", activo: true } });
      if (!submoduloMovCaja) throw new ValidationError('No se encontró el submódulo "MovimientoCaja".');
      const submoduloPrestamo = await tx.submoduloSistema.findFirst({ where: { ruta: "prestamoPersonal", activo: true } });

      const correlativo = await correlativoService.generarCorrelativo(prestamo.empresaId, tx);
      const periodo = await obtenerPeriodoAbierto(tx, prestamo.empresaId, fechaContable, prestamo.empresa.razonSocial);
      const nombreTrabajador = `${prestamo.personal.apellidos} ${prestamo.personal.nombres}`.trim();
      const numeroOperacion = datos.numeroOperacion ? String(datos.numeroOperacion).slice(0, 40) : null;
      let descripcion =
        (datos.descripcion && String(datos.descripcion).trim()) ||
        `PRÉSTAMO AL PERSONAL ${nombreTrabajador} - ${prestamo.numeroPrestamo} - ${cuenta.banco?.nombre || "BANCO"} CTA. ${cuenta.numeroCuenta || cuenta.id}`;
      // La aprobación del gerente queda en la glosa del movimiento de caja y del asiento: es la constancia auditable del plazo excepcional
      if (aprobacionPlazo) descripcion = `${descripcion} - ${aprobacionPlazo}`;

      const baseMovimiento = {
        refOperacionEspecializadaMovCaja: correlativo,
        empresaId: Number(prestamo.empresaId),
        monedaId: cuenta.monedaId,
        medioPagoId: Number(medioPago.id),
        fechaOperacionMovCaja: fechaContable,
        estadoId: ESTADO_MOVIMIENTO_CAJA_VALIDADO,
        esGerencial,
        tipoCambio: tcMovimiento,
        usuarioId: datos.usuarioId ? Number(datos.usuarioId) : null,
        moduloOrigenMotivoOperacionId: submoduloPrestamo?.id || null,
        fechaMotivoOperacion: new Date(),
        usuarioMotivoOperacionId: datos.usuarioId ? Number(datos.usuarioId) : null,
      };
      const principal = await crearMovimiento(tx, cuenta, {
        data: {
          ...baseMovimiento,
          tipoMovimientoId: tipoMovimiento.id,
          entidadComercialId: prestamo.personal.enlaceEntidadComercialId || null,
          monto,
          cuentaCorrienteDestinoId: cuenta.id,
          descripcion,
          numeroOperacionPagoBanco: numeroOperacion,
          fechaOperacionPagoBanco: fechaContable,
          origenMotivoOperacionId: prestamo.id,
        },
      });

      const paramsAsiento = { empresaId: prestamo.empresaId, periodo, fecha: fechaContable, tipoLibroId: TIPO_LIBRO.CAJA_BANCOS, submodulo: submoduloMovCaja, tipoCambio: tcMovimiento, usuarioId: datos.usuarioId, esGerencial };
      const referencia = `PRÉSTAMO N° ${prestamo.numeroPrestamo} - ${cuenta.banco?.nombre || "BANCO"} CTA. ${cuenta.numeroCuenta || cuenta.id} - OP. N° ${correlativo}`;
      const asientoPrincipal = await crearAsientoLetra(tx, {
        ...paramsAsiento,
        glosa: descripcion,
        procesoOrigenId: principal.movimiento.id,
        monedaId: cuenta.monedaId,
        totalCabecera: monto,
        lineas: [
          {
            planCuentaId: cuentaPlan(codigoPrestamo).id,
            debe: aSoles(monto),
            haber: 0,
            debeME: extranjera ? monto : null,
            entidadComercialId: prestamo.personal.enlaceEntidadComercialId || null,
            numeroDocumentoOrigen: prestamo.numeroPrestamo,
            fechaDocumentoOrigen: fechaContable,
          },
          { planCuentaId: cuenta.cuentaContableId, debe: 0, haber: aSoles(monto), haberME: extranjera ? monto : null },
        ],
      });
      const gastos = await registrarGastosBancarios(tx, { cuenta, itf, comision, baseMovimiento, TIPO_ITF_COMISION, saldoActual: principal.saldoActual, descripcion, cuentaPlan, aSoles, extranjera, paramsAsiento, referencia });

      const movimientos = [principal.movimiento, gastos.itfRegistro?.movimiento, gastos.comisionRegistro?.movimiento].filter(Boolean);
      await tx.movimientoCaja.updateMany({ where: { id: { in: movimientos.map((m) => m.id) } }, data: { asientosGenerados: true } });

      await tx.prestamoPersonal.update({
        where: { id: prestamo.id },
        data: {
          estadoId: await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.DESEMBOLSADO, tx),
          fechaDesembolso: fechaContable,
          movimientoCajaDesembolsoId: principal.movimiento.id,
          asientoDesembolsoId: asientoPrincipal.id,
          esGerencial,
          saldoPendiente: monto,
          actualizadoPor: datos.usuarioId ? BigInt(datos.usuarioId) : null,
        },
      });

      return {
        success: true,
        message: `Desembolso del préstamo ${prestamo.numeroPrestamo} registrado exitosamente${prestamo.esLocador || esGerencial ? ` en el libro ${esGerencial ? "GERENCIAL" : "FISCAL"} (cuenta ${codigoPrestamo})` : ""}`,
        data: {
          correlativo: Number(correlativo),
          prestamoPersonalId: prestamo.id,
          numeroPrestamo: prestamo.numeroPrestamo,
          trabajador: nombreTrabajador,
          monto,
          movimientoPrincipalId: principal.movimiento.id,
          operacion: "DESEMBOLSO",
          esIngreso: false,
          prestamo: { numeroPrestamo: prestamo.numeroPrestamo, trabajador: nombreTrabajador, esLocador: Boolean(prestamo.esLocador), esGerencial: Boolean(esGerencial), simbolo: prestamo.moneda.simbolo, montoPrestamo: monto, saldoPendiente: monto },
          ...(await detalleOperacionBancaria(tx, { principal, gastos, esIngreso: false })),
          asientosContablesDetalle: asientosParaConfirmacion([asientoPrincipal, ...gastos.asientos], prestamo.moneda),
          asientosContables: [asientoPrincipal, ...gastos.asientos].map((a) => ({ id: a.id, numeroAsiento: a.numeroAsiento, glosa: a.glosa, totalDebe: Number(a.totalDebe), totalHaber: Number(a.totalHaber) })),
        },
      };
    }, { timeout: 60000 });
  } catch (err) {
    manejarError(err, "desembolsar el préstamo al personal");
  }
};

// ════════════════════════════════════════════════════════════
// COBRO DE CUOTAS
// ════════════════════════════════════════════════════════════
/** Reparte `monto` entre las cuotas indicadas, de la más antigua a la más reciente. */
const repartirEnCuotas = (cuotas, monto) => {
  let resto = r2(monto);
  const partes = [];
  for (const cuota of cuotas) {
    if (resto <= 0) break;
    const aplicado = r2(Math.min(resto, num(cuota.saldoPendiente)));
    if (aplicado > 0) partes.push({ cuota, monto: aplicado });
    resto = r2(resto - aplicado);
  }
  return partes;
};

/**
 * Deudas con el personal contra las que se puede cruzar una cuota. El personal en planilla cruza contra sus deudas de sueldos/salarios (cuentas 4111);
 * el personal gerencial (sin contrato formal) contra las deudas que creó la planilla GERENCIAL (se pagan directo a su cuenta de gasto, por eso no son 4111).
 * Se identifican por la planilla de origen y no por códigos fijos.
 */
const filtroDeudasDeRemuneracion = async (cliente, empresaId, esGerencial) => {
  if (!esGerencial) return { tipoDeuda: { cuentaContable: { codigoCuenta: { startsWith: PREFIJO_CUENTA_REMUNERACIONES } } } };
  const planillas = await cliente.planilla.findMany({ where: { empresaId: BigInt(empresaId), tipoPlanilla: "GERENCIAL" }, select: { id: true } });
  return { moduloOrigenId: MODULO_RECURSOS_HUMANOS_ID, origenId: { in: planillas.map((p) => p.id) } };
};

/**
 * Cobra una o varias cuotas de UN préstamo.
 *  - tipoCobro CRUCE_SUELDO: sin caja; reduce las deudas de sueldos/salarios del trabajador (Debe 411101/411102, Haber 1411xx).
 *  - tipoCobro PAGO_BANCO: pago anticipado o fuera del sueldo; ingreso a un banco (Debe banco, Haber 1411xx).
 * `monto` es opcional (por defecto el saldo de las cuotas elegidas) y permite un cobro parcial.
 */
export const procesarCobro = async (datos) => {
  try {
    if (!datos.prestamoPersonalId) throw new ValidationError("Seleccione el préstamo cuyas cuotas se cobran.");
    if (!Array.isArray(datos.cuotaIds) || datos.cuotaIds.length === 0) throw new ValidationError("Seleccione al menos una cuota a cobrar.");
    if (!datos.fechaCobro) throw new ValidationError("La fecha del cobro es obligatoria.");
    if (!Object.values(TIPO_COBRO_CUOTA_PERSONAL).includes(datos.tipoCobro) || datos.tipoCobro === TIPO_COBRO_CUOTA_PERSONAL.LIQUIDACION) {
      throw new ValidationError("Indique cómo se cobra: cruce contra el sueldo (personal en planilla), cruce contra honorarios (locadores) o pago al banco.");
    }
    return await prisma.$transaction(async (tx) => {
      const prestamo = await cargarPrestamo(tx, datos.prestamoPersonalId);
      if (prestamo.estadoId !== (await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.DESEMBOLSADO, tx))) {
        throw new ValidationError(`El préstamo ${prestamo.numeroPrestamo} no está desembolsado o ya fue cancelado: no admite cobros.`);
      }
      // Cada tipo de beneficiario cruza contra lo que la empresa le debe: sueldos (planilla) u honorarios (locador de servicios)
      const esGerencial = Boolean(prestamo.esGerencial);
      // Un préstamo gerencial (trabajador sin contrato formal) cruza contra las deudas de la planilla GERENCIAL, no contra sueldos de la planilla ordinaria
      if (esGerencial && !prestamo.esLocador && datos.tipoCobro === TIPO_COBRO_CUOTA_PERSONAL.CRUCE_HONORARIOS) {
        throw new ValidationError("Este préstamo es gerencial (trabajador sin contrato formal): cruce la cuota contra su planilla gerencial o cóbrela con un pago al banco.");
      }
      if (prestamo.esLocador && datos.tipoCobro === TIPO_COBRO_CUOTA_PERSONAL.CRUCE_SUELDO) {
        throw new ValidationError("Un locador de servicios no tiene sueldo: cruce la cuota contra su recibo por honorarios o cóbrela con un pago al banco.");
      }
      if (!prestamo.esLocador && datos.tipoCobro === TIPO_COBRO_CUOTA_PERSONAL.CRUCE_HONORARIOS) {
        throw new ValidationError("El cruce contra honorarios es solo para préstamos a locadores de servicios. Este trabajador está en planilla: cruce contra su sueldo.");
      }
      const ids = new Set(datos.cuotaIds.map((id) => String(id)));
      const seleccionadas = prestamo.cuotas.filter((c) => ids.has(String(c.id)) && num(c.saldoPendiente) > 0);
      if (seleccionadas.length === 0) throw new ValidationError("Las cuotas seleccionadas no tienen saldo pendiente o no pertenecen al préstamo.");
      const saldoSeleccion = r2(seleccionadas.reduce((s, c) => s + num(c.saldoPendiente), 0));
      const monto = datos.monto === undefined || datos.monto === null || datos.monto === "" ? saldoSeleccion : r2(datos.monto);
      if (!(monto > 0)) throw new ValidationError("El monto a cobrar debe ser mayor a cero.");
      if (monto > saldoSeleccion + TOLERANCIA) {
        throw new ValidationError(`El monto (${prestamo.moneda.simbolo} ${monto.toFixed(2)}) excede el saldo de las cuotas elegidas (${prestamo.moneda.simbolo} ${saldoSeleccion.toFixed(2)}).`);
      }
      const partes = repartirEnCuotas(seleccionadas, monto);

      const fechaContable = new Date(datos.fechaCobro);
      const periodo = await obtenerPeriodoAbierto(tx, prestamo.empresaId, fechaContable, prestamo.empresa.razonSocial);
      const extranjeraPrestamo = Number(prestamo.monedaId) !== MONEDA_SOLES_ID;
      const codigoPrestamo = codigoCuentaPrestamo(prestamo);
      const nombreTrabajador = `${prestamo.personal.apellidos} ${prestamo.personal.nombres}`.trim();
      const numerosCuota = partes.map((p) => p.cuota.numeroCuota).join(", ");
      const glosaBase = `COBRO DE CUOTA(S) ${numerosCuota} DEL PRÉSTAMO ${prestamo.numeroPrestamo} - ${nombreTrabajador}`;
      let resultado;
      let cobrosCreados;

      if (datos.tipoCobro === TIPO_COBRO_CUOTA_PERSONAL.CRUCE_SUELDO) {
        // ── Cruce contra deudas de sueldos o salarios del trabajador (sin caja) ──
        const tcCruce = extranjeraPrestamo ? num(datos.tipoCambio) : 1;
        if (extranjeraPrestamo && !(tcCruce > 0)) throw new ValidationError("Ingrese el tipo de cambio (venta) de la fecha de la operación.");
        const aSoles = (importe) => (extranjeraPrestamo ? r2(importe * tcCruce) : r2(importe));
        const filtroDeudas = Array.isArray(datos.deudaIds) && datos.deudaIds.length > 0 ? { id: { in: datos.deudaIds.map((id) => BigInt(id)) } } : {};
        const deudas = (await tx.deudaConPersonal.findMany({
          where: {
            personalId: prestamo.personalId,
            empresaId: prestamo.empresaId,
            monedaId: prestamo.monedaId,
            saldoPendiente: { gt: 0 },
            estadoId: { notIn: [ESTADOS_DEUDA_PERSONAL.ANULADO, ESTADOS_DEUDA_PERSONAL.CANJEADO, ESTADOS_DEUDA_PERSONAL.PAGADO] },
            ...(await filtroDeudasDeRemuneracion(tx, prestamo.empresaId, esGerencial)),
            ...filtroDeudas,
          },
          include: { tipoDeuda: { select: { id: true, nombre: true, cuentaContableId: true } } },
          orderBy: [{ fechaVencimiento: "asc" }, { id: "asc" }],
        }));
        const disponible = r2(deudas.reduce((s, d) => s + num(d.saldoPendiente), 0));
        if (disponible + TOLERANCIA < monto) {
          throw new ValidationError(`${nombreTrabajador} solo tiene ${prestamo.moneda.simbolo} ${disponible.toFixed(2)} en deudas de sueldos o salarios pendientes de pago y la cuota a cruzar es de ${prestamo.moneda.simbolo} ${monto.toFixed(2)}. Cobre la diferencia con un pago al banco o espere la aprobación de su planilla.`);
        }

        // Dos punteros: cada tramo es (cuota, deuda, importe)
        const tramos = [];
        let iDeuda = 0;
        let restoDeuda = r2(num(deudas[0]?.saldoPendiente));
        for (const parte of partes) {
          let restoCuota = parte.monto;
          while (restoCuota > TOLERANCIA && iDeuda < deudas.length) {
            const aplicado = r2(Math.min(restoCuota, restoDeuda));
            tramos.push({ cuota: parte.cuota, deuda: deudas[iDeuda], monto: aplicado });
            restoCuota = r2(restoCuota - aplicado);
            restoDeuda = r2(restoDeuda - aplicado);
            if (restoDeuda <= TOLERANCIA) {
              iDeuda += 1;
              restoDeuda = r2(num(deudas[iDeuda]?.saldoPendiente));
            }
          }
        }

        const codigos = [codigoPrestamo];
        const cuentaPlan = await obtenerCuentas(tx, codigos);
        const submodulo = await tx.submoduloSistema.findFirst({ where: { nombreModeloOrigen: MODELO_ORIGEN_COBRO_CUOTA_PERSONAL, activo: true } });
        if (!submodulo) throw new ValidationError(`No existe el submódulo "${MODELO_ORIGEN_COBRO_CUOTA_PERSONAL}". Ejecute el script de datos de Préstamos al Personal.`);

        cobrosCreados = [];
        const aplicadoPorDeuda = new Map();
        for (const tramo of tramos) {
          const cobro = await tx.cobroCuotaPrestamoPersonal.create({
            data: {
              cuotaPrestamoPersonalId: tramo.cuota.id,
              fechaCobro: fechaContable,
              monto: tramo.monto,
              tipoCobro: TIPO_COBRO_CUOTA_PERSONAL.CRUCE_SUELDO,
              deudaConPersonalId: tramo.deuda.id,
              creadoPor: datos.usuarioId ? BigInt(datos.usuarioId) : null,
            },
          });
          cobrosCreados.push(cobro);
          aplicadoPorDeuda.set(String(tramo.deuda.id), r2((aplicadoPorDeuda.get(String(tramo.deuda.id)) || 0) + tramo.monto));
          // El pago de la deuda lleva la marca del cobro para poder revertirlo
          await tx.pagoDeudaPersonal.create({
            data: {
              deudaConPersonalId: tramo.deuda.id,
              fechaPago: fechaContable,
              montoPago: tramo.monto,
              observaciones: `CRUCE DE CUOTA ${tramo.cuota.numeroCuota} DEL PRÉSTAMO ${prestamo.numeroPrestamo} ${MARCA_COBRO(cobro.id)}`,
              creadoPor: datos.usuarioId ? BigInt(datos.usuarioId) : null,
              fechaContable,
              periodoContableId: periodo.id,
            },
          });
        }
        for (const deuda of deudas) {
          const aplicado = aplicadoPorDeuda.get(String(deuda.id));
          if (!aplicado) continue;
          const saldo = r2(num(deuda.saldoPendiente) - aplicado);
          const reclamo = await tx.deudaConPersonal.updateMany({
            where: { id: deuda.id, saldoPendiente: deuda.saldoPendiente },
            data: { montoPagado: r2(num(deuda.montoPagado) + aplicado), saldoPendiente: saldo, estadoId: saldo <= TOLERANCIA ? ESTADOS_DEUDA_PERSONAL.PAGADO : ESTADOS_DEUDA_PERSONAL.PAGO_PARCIAL, actualizadoPor: datos.usuarioId ? BigInt(datos.usuarioId) : null },
          });
          if (reclamo.count !== 1) throw new ValidationError(`La deuda ${deuda.id} fue modificada por otro usuario. Recargue e intente nuevamente.`);
        }

        // Asiento: Debe por cada cuenta de remuneraciones cruzada / Haber préstamos al personal
        const montoPorCuenta = new Map();
        for (const tramo of tramos) {
          const clave = String(tramo.deuda.tipoDeuda.cuentaContableId);
          montoPorCuenta.set(clave, r2((montoPorCuenta.get(clave) || 0) + tramo.monto));
        }
        const lineasDebe = [...montoPorCuenta.entries()].map(([cuentaId, importe]) => ({ planCuentaId: BigInt(cuentaId), debe: aSoles(importe), haber: 0, debeME: extranjeraPrestamo ? importe : null, entidadComercialId: prestamo.personal.enlaceEntidadComercialId || null }));
        const asiento = await crearAsientoLetra(tx, {
          empresaId: prestamo.empresaId,
          periodo,
          fecha: fechaContable,
          tipoLibroId: TIPO_LIBRO.DIARIO,
          submodulo,
          procesoOrigenId: cobrosCreados[0].id,
          monedaId: prestamo.monedaId,
          tipoCambio: tcCruce,
          totalCabecera: monto,
          usuarioId: datos.usuarioId,
          esGerencial,
          glosa: `${glosaBase} (CRUCE CONTRA SU ${esGerencial ? "PLANILLA GERENCIAL" : "SUELDO"})`,
          lineas: [
            ...lineasDebe,
            { planCuentaId: cuentaPlan(codigoPrestamo).id, debe: 0, haber: aSoles(monto), haberME: extranjeraPrestamo ? monto : null, entidadComercialId: prestamo.personal.enlaceEntidadComercialId || null, numeroDocumentoOrigen: prestamo.numeroPrestamo },
          ],
        });
        await tx.cobroCuotaPrestamoPersonal.updateMany({ where: { id: { in: cobrosCreados.map((c) => c.id) } }, data: { asientoContableId: asiento.id } });
        resultado = { asientos: [asiento], correlativo: null };
      } else if (datos.tipoCobro === TIPO_COBRO_CUOTA_PERSONAL.CRUCE_HONORARIOS) {
        // ── Cruce contra los recibos por honorarios del locador (sin caja): la cuota se descuenta de su neto a pagar ──
        const proveedorId = prestamo.personal.enlaceEntidadComercialId;
        if (!proveedorId) {
          throw new ValidationError(`${nombreTrabajador} no está vinculado a una entidad comercial (proveedor): vincúlelo en el maestro de Personal para poder cruzar sus cuotas contra sus recibos por honorarios.`);
        }
        if (extranjeraPrestamo) throw new ValidationError("El cruce contra honorarios solo se hace en soles.");
        const filtroCxP = Array.isArray(datos.cuentaPorPagarIds) && datos.cuentaPorPagarIds.length > 0 ? { id: { in: datos.cuentaPorPagarIds.map((id) => BigInt(id)) } } : {};
        const cuentas = (
          await tx.cuentaPorPagar.findMany({
            where: {
              proveedorId,
              empresaId: prestamo.empresaId,
              monedaId: prestamo.monedaId,
              saldoPendiente: { gt: 0 },
              estadoId: { notIn: [ESTADO_CUENTA_POR_PAGAR.ANULADO, ESTADO_CUENTA_POR_PAGAR.CANJEADO, ESTADO_CUENTA_POR_PAGAR.PAGADO] },
              ordenCompra: { tipoDocumentoFinalId: TIPO_DOC_ID.RECIBO_HONORARIOS },
              // Un asiento no mezcla libros: un préstamo gerencial solo se cruza contra recibos gerenciales y uno fiscal contra fiscales
              esGerencial,
              ...filtroCxP,
            },
            include: { ordenCompra: { select: { numeroDocumento: true, numeroDocumentoFinal: true, aplicaDetraccion: true, detraccion: { select: { saldoPendiente: true } } } } },
            orderBy: [{ fechaVencimiento: "asc" }, { id: "asc" }],
          })
        ).map((c) => ({ ...c, neto: r2(Math.max(0, num(c.saldoPendiente) - (c.ordenCompra?.aplicaDetraccion ? num(c.ordenCompra.detraccion?.saldoPendiente) : 0))) }));
        const disponible = r2(cuentas.reduce((s, c) => s + c.neto, 0));
        if (disponible + TOLERANCIA < monto) {
          throw new ValidationError(`${nombreTrabajador} solo tiene ${prestamo.moneda.simbolo} ${disponible.toFixed(2)} pagables en recibos por honorarios pendientes y la cuota a cruzar es de ${prestamo.moneda.simbolo} ${monto.toFixed(2)}. Cobre la diferencia con un pago al banco o espere su próximo recibo por honorarios.`);
        }

        // Dos punteros: cada tramo es (cuota, recibo por honorarios, importe)
        const tramos = [];
        let iCuenta = 0;
        let restoCuenta = cuentas[0]?.neto ?? 0;
        for (const parte of partes) {
          let restoCuota = parte.monto;
          while (restoCuota > TOLERANCIA && iCuenta < cuentas.length) {
            const aplicado = r2(Math.min(restoCuota, restoCuenta));
            tramos.push({ cuota: parte.cuota, cuenta: cuentas[iCuenta], monto: aplicado });
            restoCuota = r2(restoCuota - aplicado);
            restoCuenta = r2(restoCuenta - aplicado);
            if (restoCuenta <= TOLERANCIA) {
              iCuenta += 1;
              restoCuenta = cuentas[iCuenta]?.neto ?? 0;
            }
          }
        }

        const etiquetaRecibo = (c) => c.ordenCompra?.numeroDocumentoFinal || c.ordenCompra?.numeroDocumento || c.numeroOrdenCompra;
        const medio = await obtenerMedioPagoCanje(tx, MEDIO_PAGO_CRUCE_PRESTAMO);
        const personalId = await obtenerPersonalDeUsuario(tx, datos.usuarioId);
        const codigoHonorarios = CUENTA_HONORARIOS_POR_PAGAR.PEN;
        const cuentaPlan = await obtenerCuentas(tx, [codigoPrestamo, codigoHonorarios]);
        const submodulo = await tx.submoduloSistema.findFirst({ where: { nombreModeloOrigen: MODELO_ORIGEN_COBRO_CUOTA_PERSONAL, activo: true } });
        if (!submodulo) throw new ValidationError(`No existe el submódulo "${MODELO_ORIGEN_COBRO_CUOTA_PERSONAL}". Ejecute el script de datos de Préstamos al Personal.`);

        cobrosCreados = [];
        const aplicadoPorCuenta = new Map();
        for (const tramo of tramos) {
          // Pago SIN caja del recibo por honorarios (igual que el canje de factoring): reduce su saldo y lo que queda lo paga el flujo normal de cuentas por pagar
          const pago = await tx.pagoCuentaPorPagar.create({
            data: {
              cuentaPorPagarId: tramo.cuenta.id,
              empresaId: tramo.cuenta.empresaId,
              fechaPago: fechaContable,
              montoPagado: 0,
              monedaPagoId: tramo.cuenta.monedaId,
              tipoCambio: 1,
              montoAplicadoDeuda: tramo.monto,
              monedaDeudaId: tramo.cuenta.monedaId,
              medioPagoId: medio.id,
              numeroOperacion: `CRUCE ${prestamo.numeroPrestamo}`.slice(0, 50),
              movimientoCajaId: null,
              observaciones: `CRUCE DE CUOTA ${tramo.cuota.numeroCuota} DEL PRÉSTAMO ${prestamo.numeroPrestamo} CONTRA EL RECIBO POR HONORARIOS ${etiquetaRecibo(tramo.cuenta)}`,
              fechaContable,
              periodoContableId: periodo.id,
              creadoPor: personalId,
            },
          });
          cobrosCreados.push(
            await tx.cobroCuotaPrestamoPersonal.create({
              data: {
                cuotaPrestamoPersonalId: tramo.cuota.id,
                fechaCobro: fechaContable,
                monto: tramo.monto,
                tipoCobro: TIPO_COBRO_CUOTA_PERSONAL.CRUCE_HONORARIOS,
                pagoCuentaPorPagarId: pago.id,
                creadoPor: datos.usuarioId ? BigInt(datos.usuarioId) : null,
              },
            }),
          );
          aplicadoPorCuenta.set(String(tramo.cuenta.id), r2((aplicadoPorCuenta.get(String(tramo.cuenta.id)) || 0) + tramo.monto));
        }
        for (const cuenta of cuentas) {
          const aplicado = aplicadoPorCuenta.get(String(cuenta.id));
          if (!aplicado) continue;
          const pagado = r2(num(cuenta.montoPagado) + aplicado);
          const saldo = r2(num(cuenta.saldoPendiente) - aplicado);
          const reclamo = await tx.cuentaPorPagar.updateMany({
            where: { id: cuenta.id, saldoPendiente: cuenta.saldoPendiente },
            data: {
              montoPagado: pagado,
              saldoPendiente: saldo,
              estadoId: saldo <= TOLERANCIA ? ESTADO_CUENTA_POR_PAGAR.PAGADO : calcularEstadoCxP(cuenta.montoTotal, pagado, saldo, cuenta.fechaVencimiento, cuenta.estadoId),
              actualizadoPor: personalId,
              fechaActualizacion: new Date(),
            },
          });
          if (reclamo.count !== 1) throw new ValidationError(`El recibo por honorarios ${etiquetaRecibo(cuenta)} fue modificado por otro usuario. Recargue e intente nuevamente.`);
        }

        // Asiento: Debe honorarios por pagar (cuenta del proveedor) / Haber préstamos a terceros 169901
        const etiquetas = [...new Set(tramos.map((x) => etiquetaRecibo(x.cuenta)))].join(", ");
        const asiento = await crearAsientoLetra(tx, {
          empresaId: prestamo.empresaId,
          periodo,
          fecha: fechaContable,
          tipoLibroId: TIPO_LIBRO.DIARIO,
          submodulo,
          procesoOrigenId: cobrosCreados[0].id,
          monedaId: prestamo.monedaId,
          tipoCambio: 1,
          totalCabecera: monto,
          usuarioId: datos.usuarioId,
          esGerencial,
          glosa: `${glosaBase} (CRUCE CONTRA SU RECIBO POR HONORARIOS ${etiquetas})`,
          lineas: [
            { planCuentaId: cuentaPlan(codigoHonorarios).id, debe: monto, haber: 0, entidadComercialId: proveedorId, numeroDocumentoOrigen: etiquetas },
            { planCuentaId: cuentaPlan(codigoPrestamo).id, debe: 0, haber: monto, entidadComercialId: proveedorId, numeroDocumentoOrigen: prestamo.numeroPrestamo },
          ],
        });
        await tx.cobroCuotaPrestamoPersonal.updateMany({ where: { id: { in: cobrosCreados.map((c) => c.id) } }, data: { asientoContableId: asiento.id } });
        resultado = { asientos: [asiento], correlativo: null };
      } else {
        // ── Pago al banco (ingreso de caja) ──
        const TIPO_ITF_COMISION = await obtenerIdTipoPorRol("ITF_COMISION", tx);
        const banco = await validarOperacionBancaria(tx, { prestamo, datos, esIngreso: true });
        const { cuenta, medioPago, tipoMovimiento, extranjera, tcMovimiento, itf, comision } = banco;
        const aSoles = (importe) => (extranjera ? r2(importe * banco.tc) : r2(importe));
        const codigos = [codigoPrestamo];
        if (itf > 0) codigos.push(CODIGOS_CUENTAS_ITF_COMISION.ITF);
        if (comision > 0) codigos.push(CODIGOS_CUENTAS_ITF_COMISION.COMISIONES_BANCARIAS);
        const cuentaPlan = await obtenerCuentas(tx, codigos);
        const submoduloMovCaja = await tx.submoduloSistema.findFirst({ where: { nombreModeloOrigen: "MovimientoCaja", activo: true } });
        if (!submoduloMovCaja) throw new ValidationError('No se encontró el submódulo "MovimientoCaja".');
        const submoduloPrestamo = await tx.submoduloSistema.findFirst({ where: { ruta: "prestamoPersonal", activo: true } });
        const correlativo = await correlativoService.generarCorrelativo(prestamo.empresaId, tx);
        const numeroOperacion = datos.numeroOperacion ? String(datos.numeroOperacion).slice(0, 40) : null;
        const descripcion = (datos.descripcion && String(datos.descripcion).trim()) || `${glosaBase} - ${cuenta.banco?.nombre || "BANCO"} CTA. ${cuenta.numeroCuenta || cuenta.id}`;
        const baseMovimiento = {
          refOperacionEspecializadaMovCaja: correlativo,
          empresaId: Number(prestamo.empresaId),
          monedaId: cuenta.monedaId,
          medioPagoId: Number(medioPago.id),
          fechaOperacionMovCaja: fechaContable,
          estadoId: ESTADO_MOVIMIENTO_CAJA_VALIDADO,
          esGerencial,
          tipoCambio: tcMovimiento,
          usuarioId: datos.usuarioId ? Number(datos.usuarioId) : null,
          moduloOrigenMotivoOperacionId: submoduloPrestamo?.id || null,
          fechaMotivoOperacion: new Date(),
          usuarioMotivoOperacionId: datos.usuarioId ? Number(datos.usuarioId) : null,
        };
        const principal = await crearMovimiento(tx, cuenta, {
          ingreso: true,
          data: {
            ...baseMovimiento,
            tipoMovimientoId: tipoMovimiento.id,
            entidadComercialId: prestamo.personal.enlaceEntidadComercialId || null,
            monto,
            cuentaCorrienteDestinoId: cuenta.id,
            descripcion,
            numeroOperacionPagoBanco: numeroOperacion,
            fechaOperacionPagoBanco: fechaContable,
            origenMotivoOperacionId: prestamo.id,
          },
        });
        const paramsAsiento = { empresaId: prestamo.empresaId, periodo, fecha: fechaContable, tipoLibroId: TIPO_LIBRO.CAJA_BANCOS, submodulo: submoduloMovCaja, tipoCambio: tcMovimiento, usuarioId: datos.usuarioId, esGerencial };
        const asiento = await crearAsientoLetra(tx, {
          ...paramsAsiento,
          glosa: descripcion,
          procesoOrigenId: principal.movimiento.id,
          monedaId: cuenta.monedaId,
          totalCabecera: monto,
          lineas: [
            { planCuentaId: cuenta.cuentaContableId, debe: aSoles(monto), haber: 0, debeME: extranjera ? monto : null },
            { planCuentaId: cuentaPlan(codigoPrestamo).id, debe: 0, haber: aSoles(monto), haberME: extranjera ? monto : null, entidadComercialId: prestamo.personal.enlaceEntidadComercialId || null, numeroDocumentoOrigen: prestamo.numeroPrestamo },
          ],
        });
        const referencia = `PRÉSTAMO N° ${prestamo.numeroPrestamo} - ${cuenta.banco?.nombre || "BANCO"} CTA. ${cuenta.numeroCuenta || cuenta.id} - OP. N° ${correlativo}`;
        const gastos = await registrarGastosBancarios(tx, { cuenta, itf, comision, baseMovimiento, TIPO_ITF_COMISION, saldoActual: principal.saldoActual, descripcion, cuentaPlan, aSoles, extranjera, paramsAsiento, referencia });
        const movimientos = [principal.movimiento, gastos.itfRegistro?.movimiento, gastos.comisionRegistro?.movimiento].filter(Boolean);
        await tx.movimientoCaja.updateMany({ where: { id: { in: movimientos.map((m) => m.id) } }, data: { asientosGenerados: true } });

        cobrosCreados = [];
        for (const parte of partes) {
          cobrosCreados.push(
            await tx.cobroCuotaPrestamoPersonal.create({
              data: {
                cuotaPrestamoPersonalId: parte.cuota.id,
                fechaCobro: fechaContable,
                monto: parte.monto,
                tipoCobro: TIPO_COBRO_CUOTA_PERSONAL.PAGO_BANCO,
                movimientoCajaId: principal.movimiento.id,
                asientoContableId: asiento.id,
                creadoPor: datos.usuarioId ? BigInt(datos.usuarioId) : null,
              },
            }),
          );
        }
        resultado = {
          asientos: [asiento, ...gastos.asientos],
          correlativo: Number(correlativo),
          movimientoPrincipalId: principal.movimiento.id,
          detalle: await detalleOperacionBancaria(tx, { principal, gastos, esIngreso: true }),
        };
      }

      const saldoFinal = await recalcularPrestamo(tx, prestamo.id);
      return {
        success: true,
        message: `Cobro de la(s) cuota(s) ${numerosCuota} del préstamo ${prestamo.numeroPrestamo} registrado exitosamente`,
        data: {
          prestamoPersonalId: prestamo.id,
          numeroPrestamo: prestamo.numeroPrestamo,
          tipoCobro: datos.tipoCobro,
          monto,
          saldoPrestamo: saldoFinal,
          prestamoCancelado: saldoFinal <= TOLERANCIA,
          correlativo: resultado.correlativo,
          movimientoPrincipalId: resultado.movimientoPrincipalId || null,
          cobros: cobrosCreados.map((c) => ({ id: c.id, cuotaId: c.cuotaPrestamoPersonalId, monto: Number(c.monto) })),
          operacion: "COBRO",
          esIngreso: true,
          prestamo: { numeroPrestamo: prestamo.numeroPrestamo, trabajador: nombreTrabajador, esLocador: Boolean(prestamo.esLocador), esGerencial: Boolean(prestamo.esGerencial), simbolo: prestamo.moneda.simbolo, montoPrestamo: Number(prestamo.montoPrestamo), saldoPendiente: saldoFinal },
          cuotasCobradas: partes.map((p) => ({ numeroCuota: p.cuota.numeroCuota, vencimiento: p.cuota.fechaVencimiento, monto: p.monto })),
          ...(resultado.detalle || {}),
          asientosContablesDetalle: asientosParaConfirmacion(resultado.asientos, prestamo.moneda),
          asientosContables: resultado.asientos.map((a) => ({ id: a.id, numeroAsiento: a.numeroAsiento, glosa: a.glosa, totalDebe: Number(a.totalDebe), totalHaber: Number(a.totalHaber) })),
        },
      };
    }, { timeout: 60000 });
  } catch (err) {
    manejarError(err, "cobrar las cuotas del préstamo al personal");
  }
};

/**
 * Revierte un cobro por CRUCE CONTRA EL SUELDO (no tiene movimiento de caja, por eso no pasa por la reversión de operaciones de caja):
 * se revierten todos los cobros que comparten su asiento. El asiento debe estar PENDIENTE y el período abierto.
 */
export const revertirCobroCruce = async (cobroId, usuarioId = null) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const base = await tx.cobroCuotaPrestamoPersonal.findUnique({ where: { id: BigInt(cobroId) }, include: { cuota: true } });
      if (!base) throw new NotFoundError("El cobro no existe.");
      if (![TIPO_COBRO_CUOTA_PERSONAL.CRUCE_SUELDO, TIPO_COBRO_CUOTA_PERSONAL.CRUCE_HONORARIOS].includes(base.tipoCobro)) {
        throw new ValidationError("Solo se revierte aquí un cobro por cruce (contra el sueldo o contra honorarios). Los pagos al banco se revierten por operación en Tesorería.");
      }
      if (base.revertido) throw new ConflictError("El cobro ya fue revertido.");
      const cobros = base.asientoContableId
        ? await tx.cobroCuotaPrestamoPersonal.findMany({ where: { asientoContableId: base.asientoContableId, revertido: false }, include: { cuota: true } })
        : [base];

      if (base.asientoContableId) {
        const asiento = await tx.asientoContable.findUnique({ where: { id: base.asientoContableId }, include: { periodoContable: { select: { estadoId: true, nombrePeriodo: true } } } });
        if (asiento && Number(asiento.estadoId) !== Number(ESTADO_ASIENTO_CONTABLE.PENDIENTE)) {
          throw new ConflictError(`No se puede revertir: el asiento ${asiento.numeroAsiento} ya no está PENDIENTE. Anúlelo primero en Contabilidad.`);
        }
      }
      for (const cobro of cobros) {
        const deuda = cobro.deudaConPersonalId ? await tx.deudaConPersonal.findUnique({ where: { id: cobro.deudaConPersonalId } }) : null;
        if (deuda) {
          const pagado = r2(Math.max(0, num(deuda.montoPagado) - num(cobro.monto)));
          await tx.deudaConPersonal.update({
            where: { id: deuda.id },
            data: { montoPagado: pagado, saldoPendiente: r2(num(deuda.saldoPendiente) + num(cobro.monto)), estadoId: pagado > 0 ? ESTADOS_DEUDA_PERSONAL.PAGO_PARCIAL : ESTADOS_DEUDA_PERSONAL.PENDIENTE, actualizadoPor: usuarioId ? BigInt(usuarioId) : null },
          });
          await tx.pagoDeudaPersonal.deleteMany({ where: { deudaConPersonalId: deuda.id, observaciones: { contains: MARCA_COBRO(cobro.id) } } });
        }
      }
      // Cruce contra honorarios: se devuelve el saldo al recibo por honorarios y se elimina su pago sin caja
      for (const cobro of cobros) {
        if (!cobro.pagoCuentaPorPagarId) continue;
        const pago = await tx.pagoCuentaPorPagar.findUnique({ where: { id: cobro.pagoCuentaPorPagarId }, include: { cuentaPorPagar: true } });
        if (!pago) continue;
        const cuenta = pago.cuentaPorPagar;
        const pagado = r2(Math.max(0, num(cuenta.montoPagado) - num(cobro.monto)));
        const saldo = r2(num(cuenta.saldoPendiente) + num(cobro.monto));
        await tx.cuentaPorPagar.update({
          where: { id: cuenta.id },
          data: { montoPagado: pagado, saldoPendiente: saldo, estadoId: calcularEstadoCxP(cuenta.montoTotal, pagado, saldo, cuenta.fechaVencimiento, ESTADO_CUENTA_POR_PAGAR.PENDIENTE), fechaActualizacion: new Date() },
        });
        await tx.pagoCuentaPorPagar.delete({ where: { id: pago.id } });
      }
      await tx.cobroCuotaPrestamoPersonal.deleteMany({ where: { id: { in: cobros.map((c) => c.id) } } });
      if (base.asientoContableId) {
        await tx.detalleAsientoContable.deleteMany({ where: { asientoContableId: base.asientoContableId } });
        await tx.asientoContable.delete({ where: { id: base.asientoContableId } });
      }
      const prestamoIds = [...new Set(cobros.map((c) => String(c.cuota.prestamoPersonalId)))];
      for (const id of prestamoIds) await recalcularPrestamo(tx, id);
      return { revertido: true, cobrosRevertidos: cobros.length };
    }, { timeout: 60000 });
  } catch (err) {
    manejarError(err, "revertir el cobro de la cuota");
  }
};

/**
 * Liquidación: al aprobarse, el descuento del préstamo (concepto PRESTAMO_PERSONAL_LIQUIDACION) cancela las cuotas del trabajador, de la más
 * antigua a la más reciente. El asiento no se crea aquí: el descuento forma parte del asiento consolidado del cierre mensual (Debe pasivo / Haber 1411xx).
 */
/**
 * Cobros por cruce (contra el sueldo o contra honorarios) vigentes, agrupados por su asiento: alimenta la lista de "Revertir operación"
 * de Tesorería. Un cruce no tiene movimiento de caja, por eso no sale del listado de operaciones de caja.
 */
export const listarCobrosCruce = async ({ empresaId, rango = {}, texto = "" } = {}) => {
  const prestamoFiltro = {};
  if (empresaId) prestamoFiltro.empresaId = BigInt(empresaId);
  // Un texto numérico es un número de operación de caja: no aplica a un cruce. Un texto libre busca por préstamo o trabajador
  if (texto && !/^\d+$/.test(texto)) {
    prestamoFiltro.OR = [
      { numeroPrestamo: { contains: texto, mode: "insensitive" } },
      { personal: { OR: [{ nombres: { contains: texto, mode: "insensitive" } }, { apellidos: { contains: texto, mode: "insensitive" } }] } },
    ];
  } else if (texto) {
    return [];
  }
  const cobros = await prisma.cobroCuotaPrestamoPersonal.findMany({
    where: {
      revertido: false,
      tipoCobro: { in: [TIPO_COBRO_CUOTA_PERSONAL.CRUCE_SUELDO, TIPO_COBRO_CUOTA_PERSONAL.CRUCE_HONORARIOS] },
      ...(Object.keys(rango).length > 0 ? { fechaCobro: rango } : {}),
      ...(Object.keys(prestamoFiltro).length > 0 ? { cuota: { prestamo: prestamoFiltro } } : {}),
    },
    include: {
      cuota: { include: { prestamo: { include: { empresa: { select: { razonSocial: true } }, moneda: { select: { simbolo: true } }, personal: { select: { nombres: true, apellidos: true } } } } } },
    },
    orderBy: { id: "desc" },
    take: 1000,
  });
  const grupos = new Map();
  for (const cobro of cobros) {
    const llave = cobro.asientoContableId ? `asiento-${cobro.asientoContableId}` : `cobro-${cobro.id}`;
    if (!grupos.has(llave)) grupos.set(llave, []);
    grupos.get(llave).push(cobro);
  }
  return [...grupos.values()].map((lista) => {
    const base = lista[0];
    const prestamo = base.cuota.prestamo;
    const trabajador = `${prestamo.personal?.apellidos || ""} ${prestamo.personal?.nombres || ""}`.trim();
    const cuotas = [...new Set(lista.map((c) => c.cuota.numeroCuota))].sort((a, b) => a - b).join(", ");
    return {
      claveFila: `cruce-${base.id}`,
      empresaId: Number(prestamo.empresaId),
      empresa: prestamo.empresa?.razonSocial || "",
      correlativo: null,
      cobroId: base.id,
      fecha: new Date(Math.max(...lista.map((c) => new Date(c.fechaCobro).getTime()))),
      tipo: base.tipoCobro === TIPO_COBRO_CUOTA_PERSONAL.CRUCE_HONORARIOS ? "Cobro de préstamo al personal (cruce contra honorarios)" : "Cobro de préstamo al personal (cruce contra sueldo)",
      detalle: `${prestamo.numeroPrestamo} - ${trabajador} · cuota(s) ${cuotas}`,
      monto: r2(lista.reduce((suma, c) => suma + num(c.monto), 0)),
      simbolo: prestamo.moneda?.simbolo || "",
      movimientos: 0,
    };
  });
};

/**
 * Simulación de solo lectura de la reversión de un cobro por cruce: lo que se elimina (cobro y asiento) y lo que se restaura
 * (saldo de las cuotas, deudas de sueldos o recibos por honorarios). Los bloqueos impiden revertirlo.
 */
export const planReversionCobroCruce = async (cobroId) => {
  try {
    const base = await prisma.cobroCuotaPrestamoPersonal.findUnique({ where: { id: BigInt(cobroId) }, select: { id: true, tipoCobro: true, revertido: true, asientoContableId: true } });
    if (!base) throw new NotFoundError("El cobro no existe.");
    if (![TIPO_COBRO_CUOTA_PERSONAL.CRUCE_SUELDO, TIPO_COBRO_CUOTA_PERSONAL.CRUCE_HONORARIOS].includes(base.tipoCobro)) {
      throw new ValidationError("Solo se revierte aquí un cobro por cruce (contra el sueldo o contra honorarios). Los pagos al banco se revierten por operación en Tesorería.");
    }
    if (base.revertido) throw new ConflictError("El cobro ya fue revertido.");
    const cobros = await prisma.cobroCuotaPrestamoPersonal.findMany({
      where: base.asientoContableId ? { asientoContableId: base.asientoContableId, revertido: false } : { id: base.id },
      include: { cuota: { include: { prestamo: { include: { empresa: { select: { razonSocial: true } }, moneda: { select: { simbolo: true } }, personal: { select: { nombres: true, apellidos: true } } } } } } },
      orderBy: { id: "asc" },
    });
    const prestamo = cobros[0].cuota.prestamo;
    const asiento = base.asientoContableId
      ? await prisma.asientoContable.findUnique({ where: { id: base.asientoContableId }, include: { estado: { select: { descripcion: true } } } })
      : null;
    const bloqueos = [];
    if (asiento && Number(asiento.estadoId) !== Number(ESTADO_ASIENTO_CONTABLE.PENDIENTE)) {
      bloqueos.push(`El asiento ${asiento.numeroAsiento} ya no está PENDIENTE (${asiento.estado?.descripcion || "otro estado"}): anúlelo primero en Contabilidad.`);
    }
    const deudas = [];
    const recibos = [];
    for (const cobro of cobros) {
      if (cobro.deudaConPersonalId) {
        const deuda = await prisma.deudaConPersonal.findUnique({ where: { id: cobro.deudaConPersonalId }, include: { tipoDeuda: { select: { nombre: true } } } });
        if (deuda) deudas.push({ id: deuda.id, tipo: deuda.tipoDeuda?.nombre || "Deuda", saldoAntes: num(deuda.saldoPendiente), saldoDespues: r2(num(deuda.saldoPendiente) + num(cobro.monto)), monto: num(cobro.monto) });
      }
      if (cobro.pagoCuentaPorPagarId) {
        const pago = await prisma.pagoCuentaPorPagar.findUnique({ where: { id: cobro.pagoCuentaPorPagarId }, include: { cuentaPorPagar: { include: { ordenCompra: { select: { numeroDocumento: true, numeroDocumentoFinal: true } } } } } });
        if (pago) {
          const cuenta = pago.cuentaPorPagar;
          recibos.push({ id: cuenta.id, documento: cuenta.ordenCompra?.numeroDocumentoFinal || cuenta.ordenCompra?.numeroDocumento || cuenta.numeroOrdenCompra, saldoAntes: num(cuenta.saldoPendiente), saldoDespues: r2(num(cuenta.saldoPendiente) + num(cobro.monto)), monto: num(cobro.monto) });
        }
      }
    }
    return {
      cobroId: base.id,
      tipoCobro: base.tipoCobro,
      empresa: prestamo.empresa?.razonSocial || "",
      simbolo: prestamo.moneda?.simbolo || "",
      prestamo: prestamo.numeroPrestamo,
      trabajador: `${prestamo.personal?.apellidos || ""} ${prestamo.personal?.nombres || ""}`.trim(),
      fecha: cobros[0].fechaCobro,
      cuotas: cobros.map((c) => ({ numeroCuota: c.cuota.numeroCuota, monto: num(c.monto), saldoAntes: num(c.cuota.saldoPendiente), saldoDespues: r2(num(c.cuota.saldoPendiente) + num(c.monto)) })),
      deudas,
      recibos,
      asiento: asiento ? { id: asiento.id, numeroAsiento: asiento.numeroAsiento, glosa: asiento.glosa, totalDebe: num(asiento.totalDebe), totalHaber: num(asiento.totalHaber), estado: asiento.estado?.descripcion || "" } : null,
      bloqueos,
      puedeRevertir: bloqueos.length === 0,
    };
  } catch (err) {
    manejarError(err, "consultar la reversión del cobro");
  }
};

export const aplicarDescuentoLiquidacion = async (tx, { personalId, planillaId, monto, fecha }, usuarioId = null) => {
  let resto = r2(monto);
  if (!(resto > 0)) return 0;
  const desembolsado = await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.DESEMBOLSADO, tx);
  const prestamos = await tx.prestamoPersonal.findMany({
    where: { personalId: BigInt(personalId), estadoId: desembolsado, saldoPendiente: { gt: 0 }, moneda: { codigoSunat: "PEN" } },
    include: { cuotas: { where: { saldoPendiente: { gt: 0 } }, orderBy: { numeroCuota: "asc" } } },
    orderBy: { id: "asc" },
  });
  for (const prestamo of prestamos) {
    for (const cuota of prestamo.cuotas) {
      if (resto <= 0) break;
      const aplicado = r2(Math.min(resto, num(cuota.saldoPendiente)));
      await tx.cobroCuotaPrestamoPersonal.create({
        data: { cuotaPrestamoPersonalId: cuota.id, fechaCobro: new Date(fecha), monto: aplicado, tipoCobro: TIPO_COBRO_CUOTA_PERSONAL.LIQUIDACION, planillaLiquidacionId: BigInt(planillaId), creadoPor: usuarioId ? BigInt(usuarioId) : null },
      });
      resto = r2(resto - aplicado);
    }
    await recalcularPrestamo(tx, prestamo.id);
  }
  return r2(monto - resto);
};

/**
 * Deudas de sueldos/salarios pendientes del trabajador (candidatas al cruce de una cuota). Para el formulario de cobro.
 */
export const deudasParaCruce = async ({ personalId, empresaId, monedaId, esGerencial = false }) => {
  try {
    const gerencial = esGerencial === true || esGerencial === "true";
    return await prisma.deudaConPersonal.findMany({
      where: {
        personalId: BigInt(personalId),
        empresaId: BigInt(empresaId),
        monedaId: BigInt(monedaId),
        saldoPendiente: { gt: 0 },
        estadoId: { notIn: [ESTADOS_DEUDA_PERSONAL.ANULADO, ESTADOS_DEUDA_PERSONAL.CANJEADO, ESTADOS_DEUDA_PERSONAL.PAGADO] },
        ...(await filtroDeudasDeRemuneracion(prisma, empresaId, gerencial)),
      },
      select: { id: true, fechaVencimiento: true, numeroDocumento: true, saldoPendiente: true, observaciones: true, tipoDeuda: { select: { id: true, nombre: true } } },
      orderBy: [{ fechaVencimiento: "asc" }, { id: "asc" }],
    });
  } catch (err) {
    manejarError(err, "consultar las deudas de sueldos del trabajador");
  }
};

/** Recibos por honorarios pendientes de pago del locador (neto pagable = saldo - detracción pendiente), contra los que se puede cruzar una cuota. */
export const honorariosParaCruce = async ({ personalId, empresaId, monedaId, esGerencial = false }) => {
  try {
    const personal = await prisma.personal.findUnique({ where: { id: BigInt(personalId) }, select: { enlaceEntidadComercialId: true } });
    if (!personal?.enlaceEntidadComercialId) return [];
    const cuentas = await prisma.cuentaPorPagar.findMany({
      where: {
        proveedorId: personal.enlaceEntidadComercialId,
        empresaId: BigInt(empresaId),
        monedaId: BigInt(monedaId),
        saldoPendiente: { gt: 0 },
        estadoId: { notIn: [ESTADO_CUENTA_POR_PAGAR.ANULADO, ESTADO_CUENTA_POR_PAGAR.CANJEADO, ESTADO_CUENTA_POR_PAGAR.PAGADO] },
        ordenCompra: { tipoDocumentoFinalId: TIPO_DOC_ID.RECIBO_HONORARIOS },
        esGerencial: esGerencial === true || esGerencial === "true",
      },
      select: { id: true, fechaVencimiento: true, saldoPendiente: true, numeroOrdenCompra: true, ordenCompra: { select: { numeroDocumento: true, numeroDocumentoFinal: true, aplicaDetraccion: true, detraccion: { select: { saldoPendiente: true } } } } },
      orderBy: [{ fechaVencimiento: "asc" }, { id: "asc" }],
    });
    return cuentas.map((c) => ({
      id: c.id,
      fechaVencimiento: c.fechaVencimiento,
      documento: c.ordenCompra?.numeroDocumentoFinal || c.ordenCompra?.numeroDocumento || c.numeroOrdenCompra,
      saldoPendiente: c.saldoPendiente,
      netoPagable: r2(Math.max(0, num(c.saldoPendiente) - (c.ordenCompra?.aplicaDetraccion ? num(c.ordenCompra.detraccion?.saldoPendiente) : 0))),
    }));
  } catch (err) {
    manejarError(err, "consultar los recibos por honorarios del locador");
  }
};

/** Los pendientes de Tesorería (desembolsos y cuotas) para integrarlos en la lista de pendientes. */
export const pendientesDeTesoreria = async ({ empresaId } = {}) => {
  const [aprobado, desembolsado] = await Promise.all([
    estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.APROBADO),
    estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.DESEMBOLSADO),
  ]);
  const incluir = {
    personal: { select: { id: true, nombres: true, apellidos: true, numeroDocumento: true, enlaceEntidadComercialId: true } },
    moneda: { select: { id: true, simbolo: true, codigoSunat: true } },
    empresa: { select: { id: true, razonSocial: true } },
  };
  const filtroEmpresa = empresaId ? { empresaId: BigInt(empresaId) } : {};
  const [paraDesembolsar, conCuotas] = await Promise.all([
    prisma.prestamoPersonal.findMany({ where: { estadoId: aprobado, ...filtroEmpresa }, include: incluir, orderBy: { id: "asc" } }),
    prisma.prestamoPersonal.findMany({
      where: { estadoId: desembolsado, ...filtroEmpresa },
      include: { ...incluir, cuotas: { where: { saldoPendiente: { gt: 0 } }, orderBy: { numeroCuota: "asc" } } },
      orderBy: { id: "asc" },
    }),
  ]);
  return { paraDesembolsar, conCuotas };
};

export default { procesarDesembolso, procesarCobro, revertirCobroCruce, planReversionCobroCruce, listarCobrosCruce, deudasParaCruce, honorariosParaCruce, pendientesDeTesoreria, recalcularPrestamo };
