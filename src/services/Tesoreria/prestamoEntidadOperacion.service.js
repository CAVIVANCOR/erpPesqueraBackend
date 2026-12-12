import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, DatabaseError } from "../../utils/errors.js";
import correlativoService from "./correlativoOperacionCaja.service.js";
import { obtenerIdTipoPorRol } from "./tipoMovimientoSistema.service.js";
import { TIPO_LIBRO } from "../../utils/tiposLibroContable.js";
import { entidadDeBanco } from "../../utils/entidadBanco.js";
import { ESTADO_PRESTAMO_RELACIONADO as ESTADO } from "../../utils/estados.constants.js";
import {
  SENTIDO_PRESTAMO_ENTIDAD as SENTIDO,
  CUENTAS_PRESTAMO_ENTIDAD,
  RUTA_SUBMODULO_PRESTAMO_ENTIDAD,
} from "../../utils/prestamoEntidad.constants.js";
import {
  MONEDA_SOLES_ID,
  CODIGOS_CUENTAS_ITF_COMISION,
  ESTADO_MOVIMIENTO_CAJA_VALIDADO,
} from "../../utils/letrasCambio.constants.js";
import { obtenerCuentas, exigirCentroCosto, obtenerPeriodoAbierto, crearAsientoLetra, TOLERANCIA } from "./letraCambioBase.service.js";
import prestamoEntidadService, { crearConNumero, num, r2 } from "./prestamoEntidad.service.js";

/**
 * ════════════════════════════════════════════════════════════════════════════
 * SERVICIO: OPERACIONES DE TESORERÍA DE PRÉSTAMOS CON ACCIONISTAS Y TERCEROS
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Una sola cuenta bancaria por operación (la cuenta contable del banco es la de la cuenta corriente elegida).
 * Solo capital: sin intereses, mora ni retención.
 * PAGO MÚLTIPLE: con `prestamos: [{ prestamoEntidadId, monto }]` un solo pago cancela (total o parcialmente) varios préstamos del MISMO
 * prestamista (misma empresa, moneda, sentido, tipo de contraparte y libro): un movimiento de caja por el total, un PagoPrestamoEntidad por
 * préstamo (todos ligados a ese movimiento, que es lo que la reversión por operación ya espera) y un solo asiento con una línea por préstamo.
 *
 *   RECIBIDO (la empresa es deudora)
 *     DESEMBOLSO = INGRESO  DEBE banco / HABER 441111-2 (accionista) o 461101-2 (tercero)
 *     PAGO       = EGRESO   DEBE 441111-2 o 461101-2 / HABER banco
 *   OTORGADO (la empresa es acreedora)
 *     DESEMBOLSO = EGRESO   DEBE 142211-2 (accionista) o 169901 (tercero, solo soles) / HABER banco
 *     COBRO      = INGRESO  DEBE banco / HABER 142211-2 o 169901
 *
 * La cuenta bancaria debe ser de la empresa del préstamo y estar en la moneda del préstamo. Si la moneda es
 * extranjera, el tipo de cambio de la fecha convierte los asientos a soles.
 * Una sola transacción: movimiento de caja (+ ITF + comisión) con saldos en cascada, préstamo o pago, asientos.
 */

const TIPOS_OPERACION = { DESEMBOLSO: "DESEMBOLSO", PAGO: "PAGO" };

const aBooleano = (valor) => (typeof valor === "string" ? valor === "true" : valor);

async function procesar(datos, operacion) {
  const { cuentaCorrienteId, medioPagoId, tipoMovimientoId, usuarioId } = datos;
  const fecha = operacion === TIPOS_OPERACION.DESEMBOLSO ? datos.fechaDesembolso : datos.fechaPago;
  try {
    if (!fecha || !cuentaCorrienteId || !medioPagoId || !tipoMovimientoId) {
      throw new ValidationError("La fecha, la cuenta corriente, el medio de pago y el tipo de movimiento son obligatorios.");
    }
    // Pago múltiple: el monto de la operación es la suma de lo aplicado a cada préstamo
    const itemsPago =
      operacion === TIPOS_OPERACION.PAGO && Array.isArray(datos.prestamos) && datos.prestamos.length > 0
        ? datos.prestamos.map((p) => ({ prestamoEntidadId: p.prestamoEntidadId, monto: r2(p.monto) }))
        : null;
    if (itemsPago) {
      if (itemsPago.some((p) => !p.prestamoEntidadId)) throw new ValidationError("Cada renglón del pago debe indicar su préstamo.");
      if (new Set(itemsPago.map((p) => String(p.prestamoEntidadId))).size !== itemsPago.length) {
        throw new ValidationError("Un mismo préstamo aparece más de una vez en el pago: deje un solo renglón por préstamo.");
      }
      if (itemsPago.some((p) => !(p.monto > 0))) throw new ValidationError("Cada préstamo seleccionado debe tener un monto mayor a cero.");
    }
    const monto = itemsPago ? r2(itemsPago.reduce((suma, p) => suma + p.monto, 0)) : r2(datos.monto);
    if (!(monto > 0)) throw new ValidationError("El monto debe ser mayor a cero.");
    const itf = r2(datos.itf);
    const comision = r2(datos.comision);
    if (itf < 0) throw new ValidationError("El ITF no puede ser negativo.");
    if (comision < 0) throw new ValidationError("La comisión no puede ser negativa.");

    return await prisma.$transaction(async (tx) => {
      // ITF y comisión comparten el mismo tipo de movimiento (rol ITF_COMISION)
      const TIPO_MOVIMIENTO_ITF_COMISION = await obtenerIdTipoPorRol("ITF_COMISION", tx);

      // ── 1. Préstamo (pago/cobro) o datos del préstamo nuevo (desembolso) ──
      let prestamo = null;
      // Préstamos que cancela el pago (uno en el pago simple; varios del mismo prestamista en el pago múltiple)
      let prestamosPago = [];
      let empresaId;
      let entidadId;
      let sentido;
      let esAccionista;
      if (operacion === TIPOS_OPERACION.PAGO) {
        const items = itemsPago || [{ prestamoEntidadId: datos.prestamoEntidadId, monto }];
        if (!items[0].prestamoEntidadId) throw new ValidationError("Seleccione el préstamo al que se aplica la devolución.");
        // Se bloquean en orden de id: dos pagos simultáneos sobre los mismos préstamos no se cruzan ni se bloquean entre sí
        for (const item of [...items].sort((a, b) => Number(a.prestamoEntidadId) - Number(b.prestamoEntidadId))) {
          await tx.$queryRaw`SELECT id FROM "PrestamoEntidad" WHERE id = ${BigInt(item.prestamoEntidadId)} FOR UPDATE`;
        }
        for (const item of items) {
          const encontrado = await tx.prestamoEntidad.findUnique({
            where: { id: BigInt(item.prestamoEntidadId) },
            include: { moneda: { select: { simbolo: true } }, empresa: { select: { razonSocial: true } } },
          });
          if (!encontrado) throw new NotFoundError("El préstamo seleccionado no existe.");
          if (Number(encontrado.estadoId) !== ESTADO.VIGENTE) {
            throw new ValidationError(`El préstamo N° ${encontrado.numeroPrestamo} no admite devoluciones porque no está vigente (ya fue pagado o anulado).`);
          }
          const saldo = r2(num(encontrado.saldoCapital));
          if (item.monto > saldo + TOLERANCIA) {
            throw new ValidationError(
              `El monto (${encontrado.moneda.simbolo} ${item.monto.toFixed(2)}) excede el saldo pendiente del préstamo N° ${encontrado.numeroPrestamo} (${encontrado.moneda.simbolo} ${saldo.toFixed(2)}).`,
            );
          }
          prestamosPago.push({ prestamo: encontrado, monto: item.monto });
        }
        prestamo = prestamosPago[0].prestamo;
        // Un solo movimiento de caja y un solo asiento: todos los préstamos deben ser del mismo prestamista, empresa, moneda y libro
        for (const { prestamo: otro } of prestamosPago.slice(1)) {
          const mismo =
            String(otro.entidadComercialId) === String(prestamo.entidadComercialId) &&
            Number(otro.empresaId) === Number(prestamo.empresaId) &&
            otro.sentido === prestamo.sentido &&
            Boolean(otro.esAccionista) === Boolean(prestamo.esAccionista) &&
            Number(otro.monedaId) === Number(prestamo.monedaId) &&
            Boolean(otro.esGerencial) === Boolean(prestamo.esGerencial);
          if (!mismo) {
            throw new ValidationError(
              `El préstamo N° ${otro.numeroPrestamo} no tiene el mismo prestamista, empresa, moneda y libro (fiscal/gerencial) que el N° ${prestamo.numeroPrestamo}: un pago múltiple solo cancela préstamos de un mismo prestamista.`,
            );
          }
        }
        empresaId = Number(prestamo.empresaId);
        entidadId = prestamo.entidadComercialId;
        sentido = prestamo.sentido;
        esAccionista = prestamo.esAccionista;
      } else {
        if (!datos.empresaId) throw new ValidationError("Seleccione la empresa del préstamo.");
        if (!Object.values(SENTIDO).includes(datos.sentido)) {
          throw new ValidationError("Indique si la empresa es Prestamista (presta el dinero) o Deudor (recibe el préstamo y debe devolverlo).");
        }
        const otraParte = datos.sentido === SENTIDO.RECIBIDO ? "Prestamista" : "Deudor";
        if (!datos.entidadComercialId) throw new ValidationError(`Seleccione el ${otraParte} del préstamo.`);
        if (datos.esAccionista === undefined || datos.esAccionista === null || datos.esAccionista === "") {
          throw new ValidationError(`Indique si el ${otraParte} es accionista o tercero.`);
        }
        if (datos.fechaVencimiento && new Date(datos.fechaVencimiento) < new Date(fecha)) {
          throw new ValidationError("La fecha de vencimiento no puede ser anterior a la fecha de desembolso.");
        }
        empresaId = Number(datos.empresaId);
        entidadId = BigInt(datos.entidadComercialId);
        sentido = datos.sentido;
        esAccionista = Boolean(aBooleano(datos.esAccionista));
      }

      const empresa = await tx.empresa.findUnique({ where: { id: empresaId }, select: { id: true, razonSocial: true } });
      if (!empresa) throw new NotFoundError("La empresa del préstamo no existe.");
      const contraparte = await tx.entidadComercial.findUnique({ where: { id: entidadId }, select: { id: true, razonSocial: true } });
      if (!contraparte) throw new NotFoundError(`El ${sentido === SENTIDO.RECIBIDO ? "Prestamista" : "Deudor"} del préstamo no existe.`);

      // El loan account va al DEBE al otorgar el préstamo o al pagar uno recibido; el banco va al lado contrario
      const loanEnDebe = (operacion === TIPOS_OPERACION.DESEMBOLSO) === (sentido === SENTIDO.OTORGADO);
      const esIngreso = !loanEnDebe;
      const tipoContraparte = esAccionista ? "ACCIONISTA" : "TERCERO";

      // ── 2. Cuenta, medio de pago y tipo de movimiento ──
      const cuenta = await tx.cuentaCorriente.findUnique({
        where: { id: Number(cuentaCorrienteId) },
        include: { banco: { select: { id: true, nombre: true } }, moneda: { select: { id: true, simbolo: true, codigoSunat: true } } },
      });
      if (!cuenta) throw new NotFoundError("Cuenta corriente no encontrada.");
      if (Number(cuenta.empresaId) !== empresaId) {
        throw new ValidationError(`La cuenta corriente no pertenece a ${empresa.razonSocial}, la empresa del préstamo. Elija una cuenta de esa empresa.`);
      }
      if (!cuenta.cuentaContableId) {
        throw new ValidationError(`La cuenta corriente ${cuenta.numeroCuenta || cuenta.id} no tiene cuenta contable asociada. Asígnela en el mantenimiento de cuentas corrientes.`);
      }
      const monedaId = prestamo ? Number(prestamo.monedaId) : Number(cuenta.monedaId);
      if (Number(cuenta.monedaId) !== monedaId) {
        throw new ValidationError(
          `La cuenta corriente está en ${cuenta.moneda.simbolo} y el préstamo en ${prestamo.moneda.simbolo}: elija una cuenta en la moneda del préstamo.`,
        );
      }
      const medioPago = await tx.medioPago.findUnique({ where: { id: Number(medioPagoId) } });
      if (!medioPago) throw new NotFoundError("Medio de pago no encontrado.");
      const tipoMovimiento = await tx.tipoMovEntregaRendir.findFirst({ where: { id: Number(tipoMovimientoId), activo: true } });
      if (!tipoMovimiento) throw new NotFoundError("Tipo de movimiento no encontrado o inactivo.");
      if (Boolean(tipoMovimiento.esIngreso) !== esIngreso) {
        throw new ValidationError(
          `El tipo de movimiento "${tipoMovimiento.nombre}" es ${tipoMovimiento.esIngreso ? "un ingreso" : "un egreso"}, pero esta operación es ${esIngreso ? "un ingreso" : "un egreso"} de caja. Elija otro tipo de movimiento.`,
        );
      }

      // ── 3. Moneda y tipo de cambio ──
      const extranjera = monedaId !== MONEDA_SOLES_ID;
      // El TC de la operación (el del día o el que editó el usuario) es obligatorio en cualquier moneda y se graba en los
      // movimientos de caja (tcMovimiento); los asientos en soles siguen convirtiendo con 1 (tc).
      const tcMovimiento = num(datos.tipoCambio);
      if (!(tcMovimiento > 0)) throw new ValidationError("Ingrese el tipo de cambio (venta) de la fecha de la operación.");
      const tc = extranjera ? tcMovimiento : 1;
      const aSoles = (importe) => (extranjera ? r2(importe * tc) : r2(importe));

      // ── 4. Datos contables ──
      const codigoCuentaPrestamo = CUENTAS_PRESTAMO_ENTIDAD[sentido][esAccionista ? "accionista" : "tercero"][monedaId];
      if (!codigoCuentaPrestamo) throw new ValidationError(`No hay cuenta contable de préstamos definida para la moneda ${cuenta.moneda.codigoSunat}.`);
      // Aviso específico si la cuenta del préstamo no está creada o está inactiva (antes que el aviso genérico de obtenerCuentas)
      const cuentaPrestamoExiste = await tx.planCuentasContable.findFirst({ where: { codigoCuenta: codigoCuentaPrestamo, activo: true }, select: { id: true } });
      if (!cuentaPrestamoExiste) {
        throw new ValidationError(
          `La cuenta contable ${codigoCuentaPrestamo} (préstamo ${sentido === SENTIDO.OTORGADO ? "otorgado a" : "recibido de"} ${esAccionista ? "accionista" : "tercero"} en ${cuenta.moneda.codigoSunat}) no existe o está inactiva en el plan de cuentas. Créela o actívela en Contabilidad > Plan de Cuentas y vuelva a registrar el préstamo.`,
        );
      }
      const codigos = [codigoCuentaPrestamo];
      if (itf > 0) codigos.push(CODIGOS_CUENTAS_ITF_COMISION.ITF);
      if (comision > 0) codigos.push(CODIGOS_CUENTAS_ITF_COMISION.COMISIONES_BANCARIAS);
      const cuentaPlan = await obtenerCuentas(tx, codigos);

      const submoduloMovCaja = await tx.submoduloSistema.findFirst({ where: { nombreModeloOrigen: "MovimientoCaja", activo: true } });
      if (!submoduloMovCaja) throw new ValidationError('No se encontró el submódulo "MovimientoCaja".');
      const submoduloPrestamo = await tx.submoduloSistema.findFirst({ where: { ruta: RUTA_SUBMODULO_PRESTAMO_ENTIDAD, activo: true } });

      // El pago o cobro hereda el libro (fiscal / gerencial) del préstamo; el desembolso lo define el usuario
      const esGerencial = prestamo ? Boolean(prestamo.esGerencial) : Boolean(aBooleano(datos.esGerencial));
      const fechaContable = new Date(fecha);
      const correlativo = await correlativoService.generarCorrelativo(empresaId, tx);
      const periodo = await obtenerPeriodoAbierto(tx, empresaId, fechaContable, empresa.razonSocial);

      // ── 5. Préstamo nuevo (desembolso): se crea primero para conocer su número ──
      const numeroOperacion = datos.numeroOperacion ? String(datos.numeroOperacion).slice(0, 40) : null;
      if (operacion === TIPOS_OPERACION.DESEMBOLSO) {
        prestamo = await crearConNumero(tx, {
          empresaId: BigInt(empresaId),
          entidadComercialId: entidadId,
          sentido,
          esAccionista,
          esGerencial,
          numeroOperacion,
          cuentaCorrienteId: BigInt(cuenta.id),
          refOperacionEspecializadaMovCaja: correlativo,
          medioPagoId: BigInt(medioPago.id),
          fechaContable,
          periodoContableId: periodo.id,
          fechaDesembolso: fechaContable,
          fechaVencimiento: datos.fechaVencimiento ? new Date(datos.fechaVencimiento) : null,
          monedaId: BigInt(monedaId),
          montoDesembolsado: monto,
          tipoCambioAplicado: extranjera ? tc : null,
          saldoCapital: monto,
          capitalPagado: 0,
          estadoId: ESTADO.VIGENTE,
          observaciones: datos.observaciones || null,
          ...(usuarioId ? { creadoPor: BigInt(usuarioId) } : {}),
        });
      }

      const etiquetaOperacion =
        operacion === TIPOS_OPERACION.DESEMBOLSO
          ? sentido === SENTIDO.RECIBIDO
            ? `PRÉSTAMO RECIBIDO DEL PRESTAMISTA ${tipoContraparte}`
            : `PRÉSTAMO OTORGADO AL DEUDOR ${tipoContraparte}`
          : sentido === SENTIDO.RECIBIDO
            ? `DEVOLUCIÓN DE PRÉSTAMO AL PRESTAMISTA ${tipoContraparte}`
            : `DEVOLUCIÓN DE PRÉSTAMO DEL DEUDOR ${tipoContraparte}`;
      const etiquetaPrestamos =
        prestamosPago.length > 1
          ? `PRÉSTAMOS N° ${prestamosPago.map((p) => p.prestamo.numeroPrestamo).join(", ")}`
          : `PRÉSTAMO N° ${prestamo.numeroPrestamo}`;
      const descripcionMovimiento =
        (datos.descripcion && String(datos.descripcion).trim()) ||
        `${etiquetaOperacion} ${contraparte.razonSocial} - ${etiquetaPrestamos} - ${cuenta.banco?.nombre || "BANCO"} CTA. ${cuenta.numeroCuenta || cuenta.id}`;

      // ── 6. Movimientos de caja y saldos en cascada ──
      const crearMovimiento = async ({ data, ingreso = false, saldoAnteriorManual = null }) => {
        const movimiento = await tx.movimientoCaja.create({ data });
        const ultimo =
          saldoAnteriorManual !== null
            ? null
            : await tx.saldoCuentaCorriente.findFirst({ where: { cuentaCorrienteId: cuenta.id }, orderBy: [{ fecha: "desc" }, { id: "desc" }] });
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
      const baseMovimiento = {
        refOperacionEspecializadaMovCaja: correlativo,
        empresaId,
        monedaId: cuenta.monedaId,
        medioPagoId: Number(medioPagoId),
        fechaOperacionMovCaja: fechaContable,
        estadoId: ESTADO_MOVIMIENTO_CAJA_VALIDADO,
        esGerencial,
        tipoCambio: tcMovimiento,
        usuarioId: usuarioId ? Number(usuarioId) : null,
        moduloOrigenMotivoOperacionId: submoduloPrestamo?.id || null,
        fechaMotivoOperacion: new Date(),
        usuarioMotivoOperacionId: usuarioId ? Number(usuarioId) : null,
      };
      const principal = await crearMovimiento({
        ingreso: esIngreso,
        data: {
          ...baseMovimiento,
          tipoMovimientoId: tipoMovimiento.id,
          entidadComercialId: contraparte.id,
          monto,
          cuentaCorrienteDestinoId: cuenta.id,
          descripcion: descripcionMovimiento,
          numeroOperacionPagoBanco: numeroOperacion,
          fechaOperacionPagoBanco: fechaContable,
        },
      });
      const itfRegistro =
        itf > 0
          ? await crearMovimiento({
              saldoAnteriorManual: principal.saldoActual,
              data: {
                ...baseMovimiento,
                entidadComercialId: entidadDeBanco(cuenta.banco),
                tipoMovimientoId: TIPO_MOVIMIENTO_ITF_COMISION,
                monto: itf,
                cuentaCorrienteOrigenId: cuenta.id,
                descripcion: `ITF - ${descripcionMovimiento}`,
              },
            })
          : null;
      const comisionRegistro =
        comision > 0
          ? await crearMovimiento({
              saldoAnteriorManual: itfRegistro?.saldoActual ?? principal.saldoActual,
              data: {
                ...baseMovimiento,
                entidadComercialId: entidadDeBanco(cuenta.banco),
                tipoMovimientoId: TIPO_MOVIMIENTO_ITF_COMISION,
                monto: comision,
                cuentaCorrienteOrigenId: cuenta.id,
                descripcion: `Comisión - ${descripcionMovimiento}`,
              },
            })
          : null;

      // ── 7. Registro del préstamo o del pago/cobro ──
      let pago = null;
      const pagosCreados = [];
      if (operacion === TIPOS_OPERACION.DESEMBOLSO) {
        await tx.prestamoEntidad.update({ where: { id: prestamo.id }, data: { movimientoCajaDesembolsoId: principal.movimiento.id } });
        await tx.movimientoCaja.update({ where: { id: principal.movimiento.id }, data: { origenMotivoOperacionId: prestamo.id } });
      } else {
        for (const item of prestamosPago) {
          const saldoItem = num(item.prestamo.saldoCapital);
          const pagoItem = await tx.pagoPrestamoEntidad.create({
            data: {
              prestamoEntidadId: item.prestamo.id,
              fechaPago: fechaContable,
              numeroOperacion,
              // Si cubre el saldo (dentro de la tolerancia) se aplica el saldo exacto y el préstamo queda cancelado
              montoAplicado: Math.abs(saldoItem - item.monto) <= TOLERANCIA ? r2(saldoItem) : item.monto,
              monedaId: BigInt(monedaId),
              tipoCambio: tc,
              medioPagoId: BigInt(medioPago.id),
              movimientoCajaId: principal.movimiento.id,
              observaciones: datos.observaciones || null,
              refOperacionEspecializadaMovCaja: correlativo,
              fechaContable,
              periodoContableId: periodo.id,
              ...(usuarioId ? { creadoPor: BigInt(usuarioId) } : {}),
            },
          });
          pagosCreados.push(pagoItem);
        }
        pago = pagosCreados[0];
        await tx.movimientoCaja.update({ where: { id: principal.movimiento.id }, data: { origenMotivoOperacionId: pago.id } });
        for (const item of prestamosPago) await prestamoEntidadService.recalcularPrestamo(tx, item.prestamo.id);
      }

      // ── 8. Asientos (libro CAJA_BANCOS) ──
      const planPrestamo = cuentaPlan(codigoCuentaPrestamo);
      // Una línea por préstamo (con su número de documento de origen); el banco lleva el total para que el asiento cuadre siempre
      const lineasPrestamo = (prestamosPago.length > 0 ? prestamosPago : [{ prestamo, monto }]).map(({ prestamo: p, monto: importe }) => ({
        planCuentaId: planPrestamo.id,
        debe: loanEnDebe ? aSoles(importe) : 0,
        haber: loanEnDebe ? 0 : aSoles(importe),
        debeME: loanEnDebe && extranjera ? importe : null,
        haberME: !loanEnDebe && extranjera ? importe : null,
        entidadComercialId: contraparte.id,
        numeroDocumentoOrigen: p.numeroPrestamo,
        fechaDocumentoOrigen: p.fechaDesembolso,
        fechaVenceDocumentoOrigen: p.fechaVencimiento,
      }));
      const totalSoles = r2(lineasPrestamo.reduce((suma, l) => suma + l.debe + l.haber, 0));
      const lineaBanco = {
        planCuentaId: cuenta.cuentaContableId,
        debe: loanEnDebe ? 0 : totalSoles,
        haber: loanEnDebe ? totalSoles : 0,
        debeME: !loanEnDebe && extranjera ? monto : null,
        haberME: loanEnDebe && extranjera ? monto : null,
        entidadComercialId: null,
      };
      const paramsAsiento = { empresaId, periodo, fecha: fechaContable, tipoLibroId: TIPO_LIBRO.CAJA_BANCOS, submodulo: submoduloMovCaja, tipoCambio: tcMovimiento, usuarioId, esGerencial };
      const asientos = [
        await crearAsientoLetra(tx, {
          ...paramsAsiento,
          glosa: descripcionMovimiento,
          procesoOrigenId: principal.movimiento.id,
          monedaId: cuenta.monedaId,
          totalCabecera: monto,
          lineas: loanEnDebe ? [...lineasPrestamo, lineaBanco] : [lineaBanco, ...lineasPrestamo],
        }),
      ];
      const asientoGasto = async (registro, importe, codigo, glosa) => {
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
      const referencia = `${etiquetaPrestamos} - ${cuenta.banco?.nombre || "BANCO"} CTA. ${cuenta.numeroCuenta || cuenta.id} - OP. N° ${correlativo}`;
      if (itfRegistro) asientos.push(await asientoGasto(itfRegistro, itf, CODIGOS_CUENTAS_ITF_COMISION.ITF, `POR EL ITF - ${referencia}`));
      if (comisionRegistro) asientos.push(await asientoGasto(comisionRegistro, comision, CODIGOS_CUENTAS_ITF_COMISION.COMISIONES_BANCARIAS, `POR LA COMISIÓN BANCARIA - ${referencia}`));

      const movimientos = [principal.movimiento, itfRegistro?.movimiento, comisionRegistro?.movimiento].filter(Boolean);
      await tx.movimientoCaja.updateMany({ where: { id: { in: movimientos.map((m) => m.id) } }, data: { asientosGenerados: true } });

      // ── 9. Respuesta (misma forma que el resto de operaciones especializadas) ──
      const movimientosCompletos = await tx.movimientoCaja.findMany({
        where: { id: { in: movimientos.map((m) => m.id) } },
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
      const movimientosMap = Object.fromEntries(movimientosCompletos.map((m) => [m.id.toString(), m]));
      const etiquetas = {
        [principal.movimiento.id]: esIngreso ? "Ingreso" : "Egreso",
        ...(itfRegistro && { [itfRegistro.movimiento.id]: "ITF" }),
        ...(comisionRegistro && { [comisionRegistro.movimiento.id]: "Comisión" }),
      };
      const saldos = await tx.saldoCuentaCorriente.findMany({
        where: { movimientoCajaId: { in: movimientos.map((m) => m.id) } },
        orderBy: { id: "asc" },
      });
      const prestamoFinal = await tx.prestamoEntidad.findUnique({ where: { id: prestamo.id } });
      // Pago múltiple: la confirmación muestra los números de todos los préstamos y la suma de sus saldos finales
      const prestamosFinales =
        prestamosPago.length > 1
          ? await tx.prestamoEntidad.findMany({ where: { id: { in: prestamosPago.map((p) => p.prestamo.id) } }, orderBy: { id: "asc" } })
          : [prestamoFinal];
      const numerosPrestamos = prestamosFinales.map((p) => p.numeroPrestamo).join(", ");
      const accion = operacion === TIPOS_OPERACION.DESEMBOLSO ? "Desembolso" : "Devolución";

      return {
        success: true,
        message: prestamosPago.length > 1 ? `${accion} de los préstamos ${numerosPrestamos} registrada exitosamente` : `${accion} del préstamo ${prestamo.numeroPrestamo} registrado exitosamente`,
        data: {
          operacion,
          sentido,
          esAccionista,
          prestamo: {
            id: prestamo.id,
            numeroPrestamo: prestamo.numeroPrestamo,
            contraparte: contraparte.razonSocial,
            tipoContraparte,
            montoDesembolsado: prestamosFinales.reduce((suma, p) => suma + num(p.montoDesembolsado), 0),
            saldoCapital: prestamosFinales.reduce((suma, p) => suma + num(p.saldoCapital), 0),
            simbolo: cuenta.moneda.simbolo,
          },
          pagosPrestamoEntidadIds: pagosCreados.map((p) => p.id),
          prestamosPagados: prestamosPago.map((p) => ({ id: p.prestamo.id, numeroPrestamo: p.prestamo.numeroPrestamo, monto: p.monto })),
          correlativo: Number(correlativo),
          prestamoEntidadId: prestamo.id,
          pagoPrestamoEntidadId: pago?.id || null,
          numeroPrestamo: prestamosPago.length > 1 ? numerosPrestamos : prestamo.numeroPrestamo,
          movimientoPrincipalId: principal.movimiento.id,
          movimientoITFId: itfRegistro?.movimiento.id || null,
          movimientoComisionId: comisionRegistro?.movimiento.id || null,
          movimientos: {
            principal: movimientosMap[principal.movimiento.id.toString()] || null,
            itf: itfRegistro ? movimientosMap[itfRegistro.movimiento.id.toString()] : null,
            comision: comisionRegistro ? movimientosMap[comisionRegistro.movimiento.id.toString()] : null,
          },
          saldosCuentaCorriente: saldos
            .filter((s) => etiquetas[s.movimientoCajaId.toString()])
            .map((s) => ({
              tipo: etiquetas[s.movimientoCajaId.toString()],
              movimientoCajaId: s.movimientoCajaId,
              saldoAnterior: Number(s.saldoAnterior),
              ingresos: Number(s.ingresos),
              egresos: Number(s.egresos),
              saldoActual: Number(s.saldoActual),
            })),
          asientosContables: asientos.map((a) => ({
            id: a.id,
            numeroAsiento: a.numeroAsiento,
            procesoOrigenId: a.procesoOrigenId,
            glosa: a.glosa,
            totalDebe: Number(a.totalDebe),
            totalHaber: Number(a.totalHaber),
            moneda: { id: cuenta.moneda.id, simbolo: cuenta.moneda.simbolo },
          })),
          resumen: {
            operacion,
            sentido,
            esAccionista,
            monto,
            itf,
            comision,
            saldoCapital: prestamosFinales.reduce((suma, p) => suma + num(p.saldoCapital), 0),
            estadoId: prestamoFinal.estadoId,
            prestamoCancelado: prestamosFinales.every((p) => num(p.saldoCapital) <= 0),
          },
        },
      };
    }, { timeout: 60000 });
  } catch (err) {
    if (err instanceof ValidationError || err instanceof NotFoundError) throw err;
    if (err.code && String(err.code).startsWith("P")) throw new DatabaseError("Error de base de datos al procesar la operación del préstamo", err.message);
    throw err;
  }
}

/** Desembolso de un préstamo nuevo (ingreso si es recibido, egreso si es otorgado). */
export const procesarDesembolso = (datos) => procesar(datos, TIPOS_OPERACION.DESEMBOLSO);

/** Pago (préstamo recibido: egreso) o cobro (préstamo otorgado: ingreso) del capital de un préstamo vigente. */
export const procesarPago = (datos) => procesar(datos, TIPOS_OPERACION.PAGO);

export default { procesarDesembolso, procesarPago };
