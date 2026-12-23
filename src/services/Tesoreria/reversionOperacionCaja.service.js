import prisma from "../../config/prismaClient.js";
import { analizarGastoDirecto, revertirOrdenCompra } from "../Pesca/revertirDocumentosRendicion.service.js";
import { NotFoundError, ValidationError, DatabaseError } from "../../utils/errors.js";
import {
  ESTADO_CUENTA_POR_COBRAR,
  ESTADO_CUENTA_POR_PAGAR,
  ESTADO_DETRACCION,
  ESTADO_RETENCION,
  ESTADO_PERCEPCION,
  ESTADO_PERIODO_CONTABLE,
  ESTADO_PRESTAMO_BANCARIO,
} from "../../utils/estados.constants.js";
import { SUBMODULO_ORIGEN } from "../../utils/submodulos.constants.js";
import cuotaPrestamoService from "./cuotaPrestamo.service.js";
import { importeEnSoles } from "../CuentasPorCobrarPagar/retencionPercepcionPago.helper.js";
import periodoContableService from "../Contabilidad/periodoContable.service.js";
import prestamoRelacionadoService from "./prestamoRelacionado.service.js";
import prestamoEntidadService from "./prestamoEntidad.service.js";
import { listarCobrosCruce } from "./prestamoPersonalTesoreria.service.js";
import { recalcularLetra } from "./pagoLetraCambioEspecializado.service.js";
import cesionFactoringService from "./cesionFactoringRelacionada.service.js";
import { revertirRefinanciacion } from "./letraCambioRefinanciacion.service.js";
import { obtenerIdTipoPorRolSinValidar } from "./tipoMovimientoSistema.service.js";
import { recalcularPrestamo as recalcularPrestamoPersonal } from "./prestamoPersonalTesoreria.service.js";
import { estadoPorDescripcion as estadoPrestamoPersonal } from "../RecursosHumanos/prestamoPersonal.service.js";
import { ESTADO_PRESTAMO_PERSONAL } from "../../utils/prestamoPersonal.constants.js";
import { liberarRetencionesDeclaracion } from "./declaracionRetencion.service.js";

/**
 * ════════════════════════════════════════════════════════════════════════════
 * SERVICIO: REVERSIÓN DE OPERACIONES ESPECIALIZADAS DE CAJA
 * ════════════════════════════════════════════════════════════════════════════
 *
 * Una operación de Tesorería (pago/cobro especializado, pagos múltiples, deudas, préstamos,
 * entrega de fondos, transferencia) se identifica por su número de operación
 * (MovimientoCaja.refOperacionEspecializadaMovCaja) dentro de una empresa.
 *
 * Funciones:
 *   - listarOperaciones : operaciones realizadas (agrupadas por número de operación)
 *   - obtenerPlan       : simulación de solo lectura (qué se elimina, qué se restaura, avisos y bloqueos)
 *   - revertirOperacion : ejecuta la reversión en UNA transacción (todo o nada)
 *
 * Qué deshace (cada punto es el inverso exacto de lo que escribió la operación):
 *   - Pagos aplicados a deudas (CxC, CxP, personal, tributaria, cuotas de préstamo) y las deudas
 *     vuelven a su saldo y estado (misma regla de estados que los servicios de pago).
 *   - Detracción / retención / percepción: importe pagado, saldo y estado (patrón de la detracción).
 *   - Préstamo: cuotas y saldos con las funciones del propio préstamo; desembolso vuelve a APROBADO.
 *   - Entrega a rendir (DetMovsEntregaRendir): solo se limpian los campos de validación de Tesorería.
 *     El monto NO se toca, por eso no hay saldos del responsable que recalcular.
 *   - Asientos contables de los movimientos.
 *   - Operaciones SIN CAJA: el desembolso de un factoring indirecto (compras) no tiene movimiento de caja; se identifica por el
 *     número de operación de sus pagos de canje (PagoCuentaPorPagar con medio FACTORING ligados a un préstamo, sin movimiento).
 *     Se revierte completo: elimina los asientos y los pagos de canje, reabre cada factura y devuelve el préstamo a APROBADO.
 *   - Filas de saldo de cuenta corriente y recálculo en cascada de las filas posteriores.
 *   - Movimientos de caja.
 *
 * Reglas de seguridad:
 *   - El período contable de los asientos y pagos debe estar ABIERTO.
 *   - Si alguna fila de saldo (de la operación o posterior) está conciliada, se bloquea.
 *   - Movimientos ya revertidos, pagos de letras, inversiones o conciliaciones asociadas: se bloquea.
 *   - No se borra ningún archivo físico: los archivos que queden sin uso se informan en la respuesta
 *     (algunos comprobantes apuntan al PDF de la PreFactura/OC, que es de otro documento).
 *   - El número de operación (contador de la empresa) no se devuelve: queda un hueco en la numeración.
 */

// ════════════════════════════════════════════════════════════
// CONSTANTES
// ════════════════════════════════════════════════════════════
const SUBMODULO_MOVIMIENTOS_CAJA_DEFECTO = SUBMODULO_ORIGEN.MOVIMIENTOS_CAJA; // 54
const SUBMODULO_TRANSFERENCIAS = SUBMODULO_ORIGEN.TESORERIA_PENDIENTES; // 135 (TRANSFERENCIAS_INTERNAS)
const VENTANA_CONTRAPARTE_MS = 120000; // movimientos de la otra empresa creados en la misma transacción
const CLAVE_BLOQUEO_BASE = 710100000000n;

const ESTADOS_DEUDA_PERSONAL = { PENDIENTE: 114, PAGO_PARCIAL: 115, PAGADO: 116, VENCIDO: 117 };
const ESTADOS_DEUDA_TRIBUTARIA = { PENDIENTE: 120, PAGO_PARCIAL: 121, PAGADO: 122, VENCIDO: 123 };

const ESTADOS_CXC = {
  PENDIENTE: ESTADO_CUENTA_POR_COBRAR.PENDIENTE,
  PAGO_PARCIAL: ESTADO_CUENTA_POR_COBRAR.PAGO_PARCIAL,
  PAGADO: ESTADO_CUENTA_POR_COBRAR.PAGADO,
  VENCIDO: ESTADO_CUENTA_POR_COBRAR.VENCIDO,
};
const ESTADOS_CXP = {
  PENDIENTE: ESTADO_CUENTA_POR_PAGAR.PENDIENTE,
  PAGO_PARCIAL: ESTADO_CUENTA_POR_PAGAR.PAGO_PARCIAL,
  PAGADO: ESTADO_CUENTA_POR_PAGAR.PAGADO,
  VENCIDO: ESTADO_CUENTA_POR_PAGAR.VENCIDO,
};

const IMPUESTOS = {
  detraccion: {
    etiqueta: "Detracción",
    campoMovimiento: "detraccionId",
    delegado: "detraccion",
    estados: { PENDIENTE: ESTADO_DETRACCION.PENDIENTE, PAGADO: ESTADO_DETRACCION.VALIDADO },
  },
  retencion: {
    etiqueta: "Retención",
    campoMovimiento: "retencionId",
    porPagos: true,
    campoPago: "montoRetencion",
    delegado: "retencion",
    estados: { PENDIENTE: ESTADO_RETENCION.PENDIENTE, PAGADO: ESTADO_RETENCION.VALIDADO },
  },
  percepcion: {
    etiqueta: "Percepción",
    campoMovimiento: "percepcionId",
    porPagos: true,
    campoPago: "montoPercepcion",
    delegado: "percepcion",
    estados: { PENDIENTE: ESTADO_PERCEPCION.PENDIENTE, PAGADO: ESTADO_PERCEPCION.VALIDADO },
  },
};

// ════════════════════════════════════════════════════════════
// UTILIDADES
// ════════════════════════════════════════════════════════════
const num = (valor) => Number(valor ?? 0);
const r2 = (valor) => Math.round((Number(valor || 0) + Number.EPSILON) * 100) / 100;
const unicos = (lista) => [...new Set(lista.map((x) => String(x)))].map((x) => BigInt(x));
const clave = (valor) => String(valor);

/**
 * La letra fue renovada en ESTA misma operación (renovación guiada): su refinanciación nace con la fecha exacta del pago. Esa renovación se revierte junto
 * con el pago; una refinanciación posterior o independiente sigue exigiendo revertirla primero.
 */
const esRenovacionDeLaOperacion = (letra, pagos) =>
  Boolean(letra?.renovada && letra.fechaRefinanciacion) && pagos.some((p) => new Date(p.fechaPago).getTime() === new Date(letra.fechaRefinanciacion).getTime());

const etiquetaDocumento = (objeto) => {
  if (!objeto) return "-";
  const campo = ["numeroDocumento", "numeroPreFactura", "numeroOrdenCompra", "numeroDeclaracion", "numero", "descripcion"].find(
    (c) => objeto[c],
  );
  return campo ? String(objeto[campo]) : `#${objeto.id}`;
};

// estadosLegados: ids de OTRO catalogo que pagos antiguos dejaron en la deuda (p. ej. CxP con 102 "PAGADO" de Cuentas por Cobrar en vez de
// 108). Se tratan como gestionables para que la reversion los recalcule y los deje en el catalogo correcto; antes conservaban el estado
// viejo y la deuda quedaba con saldo pero con la etiqueta PAGADO.
const estadoDeuda = (estados, estadoActual, saldo, pagado, fechaVencimiento, estadosLegados = []) => {
  const gestionables = [estados.PENDIENTE, estados.PAGO_PARCIAL, estados.PAGADO, estados.VENCIDO, ...estadosLegados];
  // Un documento anulado o canjeado conserva su estado
  if (!gestionables.includes(Number(estadoActual))) return Number(estadoActual);
  if (saldo <= 0) return estados.PAGADO;
  if (pagado > 0) return estados.PAGO_PARCIAL;
  if (fechaVencimiento && new Date(fechaVencimiento) < new Date()) return estados.VENCIDO;
  return estados.PENDIENTE;
};

const nombreCuenta = (cuenta) =>
  cuenta ? `${cuenta.banco?.nombre || "Banco"} ${cuenta.numeroCuenta || `#${cuenta.id}`}` : "-";

/** Delta que una operación sumó al importe pagado de una detracción/retención/percepción. */
const deltaImpuesto = (movimientos, campo, id, { tipoSunatId, tipoItfComisionId }) => {
  const etiquetados = movimientos.filter((m) => m[campo] && clave(m[campo]) === clave(id));
  if (etiquetados.length === 0) return 0;
  const sunat = etiquetados.filter((m) => Number(m.tipoMovimientoId) === tipoSunatId);
  const base = sunat.length > 0 ? sunat : etiquetados.filter((m) => Number(m.tipoMovimientoId) !== tipoItfComisionId);
  const montos = (base.length > 0 ? base : etiquetados).map((m) => num(m.monto));
  return r2(Math.max(...montos));
};

// ════════════════════════════════════════════════════════════
// LOCALIZACIÓN DE LA OPERACIÓN
// ════════════════════════════════════════════════════════════
const incluirMovimiento = {
  tipoMovimiento: { select: { id: true, nombre: true, esIngreso: true } },
  moneda: { select: { id: true, simbolo: true, codigoSunat: true } },
  empresa: { select: { id: true, razonSocial: true } },
  entidadComercial: { select: { id: true, razonSocial: true } },
};

async function resolverClave(db, { empresaId, correlativo, movimientoId }) {
  if (movimientoId) {
    const movimiento = await db.movimientoCaja.findUnique({
      where: { id: BigInt(movimientoId) },
      select: { id: true, empresaId: true, refOperacionEspecializadaMovCaja: true },
    });
    if (!movimiento) throw new NotFoundError("Movimiento de caja no encontrado.");
    if (!movimiento.refOperacionEspecializadaMovCaja) {
      throw new ValidationError(
        "Este movimiento no pertenece a una operación especializada (no tiene número de operación): no se puede revertir con esta herramienta.",
      );
    }
    return { empresaId: movimiento.empresaId, correlativo: movimiento.refOperacionEspecializadaMovCaja };
  }
  if (!empresaId || !correlativo) {
    throw new ValidationError("Debe indicar la empresa y el número de operación.");
  }
  return { empresaId: BigInt(empresaId), correlativo: BigInt(correlativo) };
}

/**
 * Carga TODO lo que pertenece a la operación. Se usa tanto para el plan (solo lectura)
 * como dentro de la transacción de reversión.
 */
async function cargarOperacion(db, parametros) {
  const { empresaId, correlativo } = await resolverClave(db, parametros);

  const movimientos = await db.movimientoCaja.findMany({
    where: { refOperacionEspecializadaMovCaja: correlativo, empresaId },
    include: incluirMovimiento,
    orderBy: { id: "asc" },
  });
  // Operación sin caja: el desembolso de un factoring indirecto solo tiene pagos de canje (medio FACTORING) y sus asientos
  const hayPagosCanjeSinCaja =
    movimientos.length === 0
      ? (await db.pagoCuentaPorPagar.count({
          where: { refOperacionEspecializadaMovCaja: correlativo, empresaId, movimientoCajaId: null, prestamoBancarioId: { not: null } },
        })) > 0
      : false;
  if (movimientos.length === 0 && !hayPagosCanjeSinCaja) {
    throw new NotFoundError(`No existe la operación #${correlativo} en la empresa indicada.`);
  }
  const empresaOperacion = movimientos.length === 0 ? await db.empresa.findUnique({ where: { id: empresaId }, select: { id: true, razonSocial: true } }) : null;

  // Transferencia entre empresas: los movimientos de la otra empresa comparten el número de operación.
  // El número se repite entre empresas, así que solo se incluyen los creados en la misma transacción.
  const avisosLocalizacion = [];
  if (movimientos.some((m) => Number(m.moduloOrigenMotivoOperacionId) === SUBMODULO_TRANSFERENCIAS)) {
    const tiempos = movimientos.map((m) => m.fechaCreacion?.getTime()).filter(Boolean);
    if (tiempos.length > 0) {
      const contrapartes = await db.movimientoCaja.findMany({
        where: {
          refOperacionEspecializadaMovCaja: correlativo,
          empresaId: { not: empresaId },
          moduloOrigenMotivoOperacionId: SUBMODULO_TRANSFERENCIAS,
          usuarioId: movimientos[0].usuarioId,
          fechaCreacion: {
            gte: new Date(Math.min(...tiempos) - VENTANA_CONTRAPARTE_MS),
            lte: new Date(Math.max(...tiempos) + VENTANA_CONTRAPARTE_MS),
          },
        },
        include: incluirMovimiento,
        orderBy: { id: "asc" },
      });
      if (contrapartes.length > 0) {
        movimientos.push(...contrapartes);
        avisosLocalizacion.push("La operación incluye movimientos de otra empresa (transferencia entre empresas).");
      }
    }
  }

  const movIds = movimientos.map((m) => m.id);
  const enMovimientos = { in: movIds };

  const submoduloCaja = await db.submoduloSistema.findFirst({
    where: { nombreModeloOrigen: "MovimientoCaja", activo: true },
    select: { id: true },
  });

  const [
    pagosCxC,
    pagosCxP,
    pagosPersonal,
    pagosTributaria,
    pagosCuota,
    pagosLetra,
    detMovs,
    prestamosDesembolso,
    pagosPrestamoRel,
    prestamosRelDesembolso,
    pagosPrestamoEnt,
    prestamosEntDesembolso,
    prestamosPersonalDesembolso,
    cobrosPrestamoPersonal,
    asientos,
    saldos,
    conciliaciones,
    inversiones,
    movimientosInversion,
    reversionesPrevias,
  ] = await Promise.all([
    db.pagoCuentaPorCobrar.findMany({
      where: { OR: [{ movimientoCajaId: enMovimientos }, { refOperacionEspecializadaMovCaja: correlativo, empresaId }] },
      include: { cuentaPorCobrar: true },
    }),
    db.pagoCuentaPorPagar.findMany({
      where: { OR: [{ movimientoCajaId: enMovimientos }, { refOperacionEspecializadaMovCaja: correlativo, empresaId }] },
      include: { cuentaPorPagar: true },
    }),
    db.pagoDeudaPersonal.findMany({
      where: {
        OR: [
          { movimientoCajaId: enMovimientos },
          { refOperacionEspecializadaMovCaja: correlativo, deudaConPersonal: { empresaId } },
        ],
      },
      include: { deudaConPersonal: true },
    }),
    db.pagoDeudaTributaria.findMany({
      where: {
        OR: [
          { movimientoCajaId: enMovimientos },
          { refOperacionEspecializadaMovCaja: correlativo, deudaTributaria: { empresaId } },
        ],
      },
      include: { deudaTributaria: true },
    }),
    db.pagoCuotaPrestamo.findMany({
      where: {
        OR: [
          { movimientoCajaId: enMovimientos },
          { refOperacionEspecializadaMovCaja: correlativo, cuotaPrestamo: { prestamo: { empresaId } } },
        ],
      },
      include: { cuotaPrestamo: { include: { prestamo: true } } },
    }),
    db.pagoLetraCambio.findMany({
      where: {
        OR: [
          { movimientoCajaId: enMovimientos },
          { refOperacionEspecializadaMovCaja: correlativo, letraCambio: { empresaId } },
        ],
      },
      include: { letraCambio: { include: { estado: true } } },
    }),
    db.detMovsEntregaRendir.findMany({
      where: { OR: [{ operacionMovCajaId: enMovimientos }, { refOperacionEspecializadaMovCaja: correlativo, empresaId }] },
    }),
    db.prestamoBancario.findMany({ where: { movimientoCajaDesembolsoId: enMovimientos } }),
    db.pagoPrestamoRelacionado.findMany({
      where: { OR: [{ movimientoCajaPrestatariaId: enMovimientos }, { movimientoCajaPrestamistaId: enMovimientos }] },
      include: { prestamoRelacionado: true },
    }),
    db.prestamoRelacionado.findMany({
      where: {
        OR: [{ movimientoCajaDesembolsoPrestamistaId: enMovimientos }, { movimientoCajaDesembolsoPrestatariaId: enMovimientos }],
      },
    }),
    db.pagoPrestamoEntidad.findMany({
      where: { movimientoCajaId: enMovimientos },
      include: { prestamoEntidad: true },
    }),
    db.prestamoEntidad.findMany({ where: { movimientoCajaDesembolsoId: enMovimientos } }),
    // Préstamos al personal: el desembolso y los cobros por pago al banco (los cruces contra el sueldo no tienen caja y se revierten aparte)
    db.prestamoPersonal.findMany({ where: { movimientoCajaDesembolsoId: enMovimientos } }),
    db.cobroCuotaPrestamoPersonal.findMany({ where: { movimientoCajaId: enMovimientos, revertido: false }, include: { cuota: { include: { prestamo: true } } } }),
    db.asientoContable.findMany({
      where: { submoduloOrigenId: submoduloCaja?.id ?? BigInt(SUBMODULO_MOVIMIENTOS_CAJA_DEFECTO), procesoOrigenId: enMovimientos },
      include: { periodoContable: { select: { id: true, estadoId: true, nombrePeriodo: true } } },
      orderBy: { id: "asc" },
    }),
    db.saldoCuentaCorriente.findMany({
      where: { movimientoCajaId: enMovimientos },
      include: { cuentaCorriente: { include: { banco: true, moneda: true } } },
      orderBy: [{ fecha: "asc" }, { id: "asc" }],
    }),
    db.detalleConciliacionBancaria.count({ where: { movimientoCajaId: enMovimientos } }),
    db.inversionFinanciera.count({ where: { movimientoCajaId: enMovimientos } }),
    db.movimientoInversion.count({ where: { movimientoCajaId: enMovimientos } }),
    db.movimientoCaja.count({ where: { movimientoRevertidoId: enMovimientos } }),
  ]);

  // Canje de factoring indirecto (compras): pagos sin caja ligados a un préstamo, sus asientos y el préstamo que se desembolsó
  const pagosCanjeCompras = pagosCxP.filter((p) => !p.movimientoCajaId && p.prestamoBancarioId);
  let prestamosCanje = [];
  if (pagosCanjeCompras.length > 0) {
    const submoduloPagoCxP = await db.submoduloSistema.findFirst({ where: { nombreModeloOrigen: "PagoCuentaPorPagar", activo: true }, select: { id: true } });
    if (submoduloPagoCxP) {
      const asientosCanje = await db.asientoContable.findMany({
        where: { submoduloOrigenId: submoduloPagoCxP.id, procesoOrigenId: { in: pagosCanjeCompras.map((p) => p.id) }, esSaldoInicial: false },
        include: { periodoContable: { select: { id: true, estadoId: true, nombrePeriodo: true } } },
        orderBy: { id: "asc" },
      });
      asientos.push(...asientosCanje);
    }
    prestamosCanje = await db.prestamoBancario.findMany({
      where: { id: { in: unicos(pagosCanjeCompras.map((p) => p.prestamoBancarioId)) }, tipoPrestamo: { esFactoringCompras: true } },
    });
  }

  // Factoring: facturas que volvieron a cartera con esta operación (líneas de sus asientos que apuntan al pago de canje)
  const submoduloPagoCxC = await db.submoduloSistema.findFirst({ where: { ruta: "pagoCuentaPorCobrar", activo: true }, select: { id: true } });
  const lineasRecompra =
    submoduloPagoCxC && asientos.length > 0
      ? await db.detalleAsientoContable.findMany({
          where: { asientoContableId: { in: asientos.map((a) => a.id) }, submoduloOrigenLineaId: submoduloPagoCxC.id },
          select: { procesoOrigenLineaId: true },
        })
      : [];
  const pagosRecompra =
    lineasRecompra.length > 0
      ? await db.pagoCuentaPorCobrar.findMany({
          where: { id: { in: unicos(lineasRecompra.map((l) => l.procesoOrigenLineaId)) } },
          include: { cuentaPorCobrar: true },
        })
      : [];

  return {
    clave: { empresaId, correlativo },
    pagosRecompra,
    movimientos,
    movIds,
    pagosCxC,
    pagosCxP,
    pagosPersonal,
    pagosTributaria,
    pagosCuota,
    pagosLetra,
    detMovs,
    prestamosDesembolso,
    pagosPrestamoRel,
    prestamosRelDesembolso,
    pagosPrestamoEnt,
    prestamosEntDesembolso,
    prestamosPersonalDesembolso,
    cobrosPrestamoPersonal,
    asientos,
    saldos,
    conciliaciones,
    inversiones,
    movimientosInversion,
    reversionesPrevias,
    prestamosCanje,
    empresaOperacion,
    avisosLocalizacion,
  };
}

// ════════════════════════════════════════════════════════════
// ANÁLISIS: PLAN, BLOQUEOS, AVISOS Y EFECTOS
// ════════════════════════════════════════════════════════════
/** Agrupa pagos por deuda y suma lo aplicado a cada una. */
function agruparPorDeuda(pagos, campoDeudaId, campoDeuda, campoMonto) {
  const grupos = new Map();
  for (const pago of pagos) {
    const id = clave(pago[campoDeudaId]);
    if (!grupos.has(id)) grupos.set(id, { deuda: pago[campoDeuda], aplicado: 0, pagos: [] });
    const grupo = grupos.get(id);
    grupo.aplicado = r2(grupo.aplicado + num(pago[campoMonto]));
    grupo.pagos.push(pago);
  }
  return grupos;
}

/** Calcula cómo quedaría cada deuda (sin escribir nada). */
function proyectarDeuda({ tipo, deuda, aplicado, estados, maximoSaldo, pagadoAnterior = 0, revierteCanje = false, estadoCanje = ESTADO_CUENTA_POR_COBRAR.CANJEADO, estadosLegados = [] }) {
  const pagadoDespues = r2(Math.max(0, num(deuda.montoPagado) - aplicado));
  const saldoDespues = r2(Math.min(maximoSaldo, num(deuda.saldoPendiente) + aplicado));
  // Si lo que se revierte es el canje que dejó la factura en CANJEADA (factoring), vuelve a calcularse como pendiente
  const estadoActual = revierteCanje && Number(deuda.estadoId) === Number(estadoCanje) ? estados.PENDIENTE : deuda.estadoId;
  const estadoDespues = estadoDeuda(estados, estadoActual, saldoDespues, pagadoDespues + pagadoAnterior, deuda.fechaVencimiento, estadosLegados);
  return {
    tipo,
    id: deuda.id,
    documento: etiquetaDocumento(deuda),
    aplicado,
    pagadoAntes: num(deuda.montoPagado),
    saldoAntes: num(deuda.saldoPendiente),
    estadoAntes: Number(deuda.estadoId),
    pagadoDespues,
    saldoDespues,
    estadoDespues,
  };
}

async function analizar(db, ctx) {
  const bloqueos = [];
  const avisos = [...ctx.avisosLocalizacion];
  const { movimientos, movIds } = ctx;
  // Tipos de movimiento que identifican a SUNAT y a ITF/comisión (por rol, no por id)
  const tiposRol = {
    tipoSunatId: await obtenerIdTipoPorRolSinValidar("SUNAT", db),
    tipoItfComisionId: await obtenerIdTipoPorRolSinValidar("ITF_COMISION", db),
  };

  // ── Bloqueos estructurales ──────────────────────────────────────────────
  if (movimientos.some((m) => m.esReversion)) {
    bloqueos.push("La operación contiene movimientos de reversión creados con la función antigua de reversión.");
  }
  if (ctx.reversionesPrevias > 0) {
    bloqueos.push("Alguno de los movimientos ya fue revertido con la función antigua de reversión.");
  }
  if (ctx.conciliaciones > 0) {
    bloqueos.push("La operación tiene movimientos incluidos en una conciliación bancaria.");
  }
  if (ctx.inversiones > 0 || ctx.movimientosInversion > 0) {
    bloqueos.push("La operación tiene movimientos asociados a inversiones financieras.");
  }

  // ── Período contable abierto ────────────────────────────────────────────
  const periodos = new Map();
  for (const asiento of ctx.asientos) {
    if (asiento.periodoContable) periodos.set(clave(asiento.periodoContable.id), asiento.periodoContable);
  }
  const idsPeriodoPagos = unicos(
    [...ctx.pagosCxC, ...ctx.pagosCxP, ...ctx.pagosPersonal, ...ctx.pagosTributaria]
      .map((p) => p.periodoContableId)
      .filter(Boolean),
  ).filter((id) => !periodos.has(clave(id)));
  if (idsPeriodoPagos.length > 0) {
    const extra = await db.periodoContable.findMany({
      where: { id: { in: idsPeriodoPagos } },
      select: { id: true, estadoId: true, nombrePeriodo: true },
    });
    extra.forEach((p) => periodos.set(clave(p.id), p));
  }
  if (periodos.size === 0 && movimientos.length > 0) {
    try {
      const fecha = movimientos[0].fechaOperacionMovCaja;
      const periodo = fecha ? await periodoContableService.obtenerPeriodoPorFecha(Number(ctx.clave.empresaId), fecha) : null;
      if (periodo) periodos.set(clave(periodo.id), periodo);
    } catch (error) {
      avisos.push("No se pudo comprobar el período contable de la operación.");
    }
  }
  for (const periodo of periodos.values()) {
    if (Number(periodo.estadoId) !== ESTADO_PERIODO_CONTABLE.ABIERTO) {
      bloqueos.push(`El período contable ${periodo.nombrePeriodo || `#${periodo.id}`} no está abierto: no se puede revertir.`);
    }
  }

  // ── Cuentas corrientes: cadena de saldos ────────────────────────────────
  const porCuenta = new Map();
  for (const saldo of ctx.saldos) {
    const id = clave(saldo.cuentaCorrienteId);
    if (!porCuenta.has(id)) porCuenta.set(id, { cuenta: saldo.cuentaCorriente, filas: [] });
    porCuenta.get(id).filas.push(saldo);
  }
  if (ctx.saldos.some((s) => s.conciliado)) {
    bloqueos.push("Alguna fila de saldo de la operación ya está conciliada.");
  }
  const cuentas = [];
  for (const [cuentaId, { cuenta, filas }] of porCuenta) {
    const inicio = filas[0];
    const idsSaldosOperacion = ctx.saldos.map((s) => s.id);
    const [previa, filasPosteriores, ultima] = await Promise.all([
      db.saldoCuentaCorriente.findFirst({
        where: {
          cuentaCorrienteId: BigInt(cuentaId),
          id: { notIn: idsSaldosOperacion },
          OR: [{ fecha: { lt: inicio.fecha } }, { fecha: inicio.fecha, id: { lt: inicio.id } }],
        },
        orderBy: [{ fecha: "desc" }, { id: "desc" }],
      }),
      db.saldoCuentaCorriente.findMany({
        where: {
          cuentaCorrienteId: BigInt(cuentaId),
          id: { notIn: idsSaldosOperacion },
          OR: [{ fecha: { gt: inicio.fecha } }, { fecha: inicio.fecha, id: { gt: inicio.id } }],
        },
        orderBy: [{ fecha: "asc" }, { id: "asc" }],
      }),
      db.saldoCuentaCorriente.findFirst({
        where: { cuentaCorrienteId: BigInt(cuentaId) },
        orderBy: [{ fecha: "desc" }, { id: "desc" }],
      }),
    ]);
    if (filasPosteriores.some((f) => f.conciliado)) {
      bloqueos.push(`La cuenta ${nombreCuenta(cuenta)} tiene saldos posteriores ya conciliados.`);
    }

    // Simulación de la misma cadena que recalculará la reversión (saldo final exacto y filas que cambian)
    let corriente = previa ? num(previa.saldoActual) : num(inicio.saldoAnterior);
    let filasQueCambian = 0;
    for (const fila of filasPosteriores) {
      const anterior = r2(corriente);
      const actual = r2(anterior + num(fila.ingresos) - num(fila.egresos));
      if (r2(fila.saldoAnterior) !== anterior || r2(fila.saldoActual) !== actual) filasQueCambian++;
      corriente = actual;
    }
    if (filasPosteriores.length > 0) {
      avisos.push(
        `La cuenta ${nombreCuenta(cuenta)} tiene ${filasPosteriores.length} registro(s) de saldo posterior(es) que se recalcularán (${filasQueCambian} cambian de valor).`,
      );
    }
    cuentas.push({
      cuentaCorrienteId: Number(cuentaId),
      cuenta: nombreCuenta(cuenta),
      simbolo: cuenta?.moneda?.simbolo || "",
      saldoAntes: ultima ? num(ultima.saldoActual) : 0,
      saldoDespues: r2(corriente),
      posteriores: filasPosteriores.length,
    });
  }

  // ── Deudas ──────────────────────────────────────────────────────────────
  const deudas = [];
  for (const g of agruparPorDeuda(ctx.pagosCxC, "cuentaPorCobrarId", "cuentaPorCobrar", "montoAplicadoDeuda").values()) {
    // Un pago ligado a un préstamo de factoring (prestamoBancarioId, sin caja) es el canje de la factura
    const revierteCanje = g.pagos.some((p) => p.prestamoBancarioId);
    deudas.push(proyectarDeuda({ tipo: "Cuenta por cobrar", deuda: g.deuda, aplicado: g.aplicado, estados: ESTADOS_CXC, maximoSaldo: num(g.deuda.montoTotal), revierteCanje }));
  }
  for (const g of agruparPorDeuda(ctx.pagosCxP, "cuentaPorPagarId", "cuentaPorPagar", "montoAplicadoDeuda").values()) {
    // Un pago sin caja ligado a un préstamo de factoring indirecto es el canje de la factura (la dejó CANJEADA)
    const revierteCanje = g.pagos.some((p) => p.prestamoBancarioId && !p.movimientoCajaId);
    deudas.push(
      proyectarDeuda({
        tipo: "Cuenta por pagar",
        deuda: g.deuda,
        aplicado: g.aplicado,
        estados: ESTADOS_CXP,
        maximoSaldo: num(g.deuda.montoTotal),
        revierteCanje,
        estadoCanje: ESTADO_CUENTA_POR_PAGAR.CANJEADO,
        // 100-103 (pendiente, parcial, pagado, vencido de Cuentas por Cobrar): los dejaban los servicios de pago antes de usar el catalogo 106-111
        estadosLegados: [100, 101, 102, 103],
      }),
    );
  }
  for (const g of agruparPorDeuda(ctx.pagosPersonal, "deudaConPersonalId", "deudaConPersonal", "montoPago").values()) {
    deudas.push(
      proyectarDeuda({
        tipo: "Deuda con personal",
        deuda: g.deuda,
        aplicado: g.aplicado,
        estados: ESTADOS_DEUDA_PERSONAL,
        maximoSaldo: r2(num(g.deuda.montoOriginal) - num(g.deuda.montoPagadoAnterior)),
        pagadoAnterior: num(g.deuda.montoPagadoAnterior),
      }),
    );
  }
  for (const g of agruparPorDeuda(ctx.pagosTributaria, "deudaTributariaId", "deudaTributaria", "montoPago").values()) {
    deudas.push(
      proyectarDeuda({
        tipo: "Deuda tributaria",
        deuda: g.deuda,
        aplicado: g.aplicado,
        estados: ESTADOS_DEUDA_TRIBUTARIA,
        maximoSaldo: r2(num(g.deuda.montoOriginal) - num(g.deuda.montoPagadoAnterior)),
        pagadoAnterior: num(g.deuda.montoPagadoAnterior),
      }),
    );
  }

  // ── Detracción / retención / percepción ─────────────────────────────────
  const impuestos = [];
  for (const [llave, config] of Object.entries(IMPUESTOS)) {
    // Detracción: lo que sumó la operación sale de sus movimientos de caja (tienen detraccionId).
    // Retención y percepción: no mueven dinero propio; lo que sumó la operación sale de sus pagos
    // (montoRetencion / montoPercepcion), con la misma conversión a soles que usó el registro.
    const candidatos = [];
    if (!config.porPagos) {
      for (const id of unicos(movimientos.map((m) => m[config.campoMovimiento]).filter(Boolean))) {
        const documento = await db[config.delegado].findUnique({ where: { id } });
        if (documento) candidatos.push({ documento, delta: deltaImpuesto(movimientos, config.campoMovimiento, id, tiposRol) });
      }
    } else {
      const acumulados = new Map();
      const acumular = (pagos, campoDeuda, campoDocumento) => {
        for (const pago of pagos) {
          const documentoId = pago[campoDeuda]?.[campoDocumento];
          const monto = num(pago[config.campoPago]);
          if (!documentoId || !(monto > 0)) continue;
          const llaveDocumento = `${campoDocumento}:${documentoId}`;
          const previo = acumulados.get(llaveDocumento) || { campoDocumento, documentoId, total: 0 };
          previo.total += importeEnSoles(monto, pago.monedaDeudaId, pago.tipoCambio);
          acumulados.set(llaveDocumento, previo);
        }
      };
      acumular(ctx.pagosCxC, "cuentaPorCobrar", "preFacturaId");
      acumular(ctx.pagosCxP, "cuentaPorPagar", "ordenCompraId");
      for (const { campoDocumento, documentoId, total } of acumulados.values()) {
        const documento = await db[config.delegado].findUnique({ where: { [campoDocumento]: documentoId } });
        if (documento) candidatos.push({ documento, delta: r2(Math.min(total, num(documento.importePagado))) });
      }
    }

    for (const { documento, delta } of candidatos) {
      const pagadoDespues = r2(Math.max(0, num(documento.importePagado) - delta));
      const saldoDespues = r2(num(documento.importeRequerido) - pagadoDespues);
      impuestos.push({
        llave,
        tipo: config.etiqueta,
        id: documento.id,
        documento: etiquetaDocumento(documento),
        delta,
        pagadoAntes: num(documento.importePagado),
        saldoAntes: num(documento.saldoPendiente),
        estadoAntes: Number(documento.estadoPagoId),
        pagadoDespues,
        saldoDespues,
        estadoDespues: saldoDespues <= 0 ? config.estados.PAGADO : config.estados.PENDIENTE,
      });
    }
  }

  // ── Préstamos ───────────────────────────────────────────────────────────
  const prestamos = [];

  // Pagos de letras de cambio: se anula el pago y el capital, intereses y mora vuelven a la letra
  const gruposLetra = new Map();
  for (const pago of ctx.pagosLetra) {
    const id = clave(pago.letraCambioId);
    if (!gruposLetra.has(id)) gruposLetra.set(id, { letra: pago.letraCambio, capital: 0, pagos: [] });
    gruposLetra.get(id).capital = r2(gruposLetra.get(id).capital + num(pago.montoCapital));
    gruposLetra.get(id).pagos.push(pago);
  }
  for (const { letra, capital, pagos } of gruposLetra.values()) {
    const descripcionEstado = letra.estado?.descripcion;
    let textoRenovacion = "";
    if (descripcionEstado === "REFINANCIADA" && esRenovacionDeLaOperacion(letra, pagos)) {
      // Renovación guiada de esta operación: se revierte con el pago si sus letras nuevas siguen intactas
      const nuevas = await db.letraCambio.findMany({ where: { letraRenovadaId: letra.id }, include: { pagos: { select: { id: true } } } });
      const intacta = nuevas.find((n) => n.pagos.length > 0 || n.renovada || n.protestada);
      if (intacta) {
        bloqueos.push(`La letra ${intacta.numeroDocumento}, nacida de la renovación de ${letra.numeroDocumento}, ya tiene pagos, fue refinanciada o está protestada: revierta primero eso.`);
      } else {
        textoRenovacion = ` y se eliminan las letras nuevas de su renovación (${nuevas.map((n) => n.numeroDocumento).join(", ")})`;
      }
    } else if (["REFINANCIADA", "ANULADA"].includes(descripcionEstado)) {
      bloqueos.push(`La letra ${letra.numeroDocumento} está ${descripcionEstado}: ${descripcionEstado === "REFINANCIADA" ? "primero revierta su refinanciación" : "no admite reversiones"}.`);
    }
    prestamos.push({
      id: letra.id,
      etiqueta: "Letra",
      numeroPrestamo: letra.numeroDocumento,
      accion: `Se anula el pago: el saldo de capital de la letra sube de ${num(letra.saldoCapital).toFixed(2)} a ${r2(num(letra.saldoCapital) + capital).toFixed(2)} y se descuentan los intereses y la mora pagados${textoRenovacion}`,
    });
  }
  const prestamosCuotas = new Map();
  for (const pago of ctx.pagosCuota) {
    const prestamo = pago.cuotaPrestamo?.prestamo;
    if (prestamo) prestamosCuotas.set(clave(prestamo.id), prestamo);
  }
  for (const prestamo of prestamosCuotas.values()) {
    const cuotas = ctx.pagosCuota
      .filter((p) => clave(p.cuotaPrestamo?.prestamoBancarioId) === clave(prestamo.id))
      .map((p) => p.cuotaPrestamo.numeroCuota)
      .sort((a, b) => a - b);
    prestamos.push({
      id: prestamo.id,
      numeroPrestamo: prestamo.numeroPrestamo,
      accion: `Se anulan los pagos de la(s) cuota(s) ${cuotas.join(", ")} y se recalculan cuotas, saldos y estado del préstamo`,
    });
  }
  for (const prestamo of ctx.prestamosDesembolso) {
    const pagos = await db.pagoCuotaPrestamo.count({ where: { cuotaPrestamo: { prestamoBancarioId: prestamo.id } } });
    if (pagos > 0) {
      bloqueos.push(`El préstamo ${prestamo.numeroPrestamo} ya tiene cuotas pagadas: primero revierta esos pagos.`);
    }
    prestamos.push({
      id: prestamo.id,
      numeroPrestamo: prestamo.numeroPrestamo,
      accion: "El desembolso se anula: el préstamo vuelve a APROBADO y reaparece como desembolso pendiente",
    });
    // Factoring con facturas a una empresa del grupo: si la deudora ya aceptó la cesión, hay que revertir primero esa aceptación
    bloqueos.push(...(await cesionFactoringService.bloqueosReversionCedente(db, prestamo)));
  }
  avisos.push(...(await cesionFactoringService.avisosReversion(db, { prestamosCedente: ctx.prestamosDesembolso, prestamosDeudor: ctx.prestamosCanje })));

  // ── Factoring indirecto (compras): el desembolso sin caja se revierte completo y solo si no hay pagos de cuotas ──
  for (const prestamo of ctx.prestamosCanje) {
    const pagos = await db.pagoCuotaPrestamo.count({ where: { cuotaPrestamo: { prestamoBancarioId: prestamo.id } } });
    if (pagos > 0) {
      bloqueos.push(`El préstamo ${prestamo.numeroPrestamo} ya tiene cuotas pagadas: primero revierta esos pagos.`);
    }
    prestamos.push({
      id: prestamo.id,
      numeroPrestamo: prestamo.numeroPrestamo,
      accion: "El desembolso del factoring indirecto se anula: las facturas de compra vuelven a estar por pagar al proveedor y el préstamo vuelve a APROBADO",
    });
  }

  // ── Factoring: facturas que vuelven a estar canjeadas (el pago de la cuota las había devuelto a cartera) ──
  for (const pago of ctx.pagosRecompra) {
    const factura = pago.cuentaPorCobrar;
    const aplicado = num(pago.montoAplicadoDeuda);
    // La factura pudo conservar un saldo (detracción pendiente): basta con que el capital reabierto siga sin cobrarse
    if (num(factura.saldoPendiente) + 0.01 < aplicado) {
      bloqueos.push(
        `La factura ${etiquetaDocumento(factura)} ya tiene cobros o cambios después de volver a cartera: revierta primero esos cobros para poder revertir el pago de la cuota.`,
      );
    }
    prestamos.push({
      id: pago.id,
      etiqueta: "Factura",
      numeroPrestamo: etiquetaDocumento(factura),
      accion: `Vuelve a estar en descuento (CANJEADA): su saldo ${aplicado.toFixed(2)} se cancela otra vez y se elimina su asiento de recompra`,
    });
  }

  // ── Préstamos entre empresas relacionadas ───────────────────────────────
  const gruposDevolucion = new Map();
  for (const pago of ctx.pagosPrestamoRel) {
    const id = clave(pago.prestamoRelacionadoId);
    if (!gruposDevolucion.has(id)) gruposDevolucion.set(id, { prestamo: pago.prestamoRelacionado, aplicado: 0 });
    gruposDevolucion.get(id).aplicado = r2(gruposDevolucion.get(id).aplicado + num(pago.montoAplicado));
  }
  for (const { prestamo, aplicado } of gruposDevolucion.values()) {
    prestamos.push({
      id: prestamo.id,
      numeroPrestamo: prestamo.numeroPrestamo,
      accion: `Se anula la devolución de ${aplicado.toFixed(2)}: el saldo pendiente del préstamo entre relacionadas sube de ${num(prestamo.saldoCapital).toFixed(2)} a ${r2(num(prestamo.saldoCapital) + aplicado).toFixed(2)} y vuelve a estar vigente`,
    });
  }
  for (const prestamo of ctx.prestamosRelDesembolso) {
    const devoluciones = await db.pagoPrestamoRelacionado.count({
      where: { prestamoRelacionadoId: prestamo.id, id: { notIn: ctx.pagosPrestamoRel.map((p) => p.id) } },
    });
    if (devoluciones > 0) {
      bloqueos.push(
        `El préstamo entre relacionadas N° ${prestamo.numeroPrestamo} ya tiene ${devoluciones} devolución(es) registrada(s): primero revierta esas devoluciones.`,
      );
    }
    prestamos.push({
      id: prestamo.id,
      numeroPrestamo: prestamo.numeroPrestamo,
      accion: "El préstamo entre relacionadas se elimina junto con su desembolso",
    });
  }

  // ── Préstamos con accionistas y terceros ────────────────────────────────
  const gruposPagoEnt = new Map();
  for (const pago of ctx.pagosPrestamoEnt) {
    const id = clave(pago.prestamoEntidadId);
    if (!gruposPagoEnt.has(id)) gruposPagoEnt.set(id, { prestamo: pago.prestamoEntidad, aplicado: 0 });
    gruposPagoEnt.get(id).aplicado = r2(gruposPagoEnt.get(id).aplicado + num(pago.montoAplicado));
  }
  for (const { prestamo, aplicado } of gruposPagoEnt.values()) {
    prestamos.push({
      id: prestamo.id,
      etiqueta: "Préstamo",
      numeroPrestamo: prestamo.numeroPrestamo,
      accion: `Se anula la devolución de ${aplicado.toFixed(2)}: el saldo pendiente del préstamo sube de ${num(prestamo.saldoCapital).toFixed(2)} a ${r2(num(prestamo.saldoCapital) + aplicado).toFixed(2)} y vuelve a estar vigente`,
    });
  }
  for (const prestamo of ctx.prestamosEntDesembolso) {
    const pagos = await db.pagoPrestamoEntidad.count({
      where: { prestamoEntidadId: prestamo.id, id: { notIn: ctx.pagosPrestamoEnt.map((p) => p.id) } },
    });
    if (pagos > 0) {
      bloqueos.push(
        `El préstamo N° ${prestamo.numeroPrestamo} ya tiene ${pagos} devolución(es) registrada(s): primero revierta esas operaciones.`,
      );
    }
    prestamos.push({
      id: prestamo.id,
      etiqueta: "Préstamo",
      numeroPrestamo: prestamo.numeroPrestamo,
      accion: "El préstamo con accionista o tercero se elimina junto con su desembolso",
    });
  }

  // ── Préstamos al personal ───────────────────────────────────────────────
  const gruposCobroPersonal = new Map();
  for (const cobro of ctx.cobrosPrestamoPersonal) {
    const id = clave(cobro.cuota.prestamoPersonalId);
    if (!gruposCobroPersonal.has(id)) gruposCobroPersonal.set(id, { prestamo: cobro.cuota.prestamo, aplicado: 0 });
    gruposCobroPersonal.get(id).aplicado = r2(gruposCobroPersonal.get(id).aplicado + num(cobro.monto));
  }
  for (const { prestamo, aplicado } of gruposCobroPersonal.values()) {
    prestamos.push({
      id: prestamo.id,
      etiqueta: "Préstamo al personal",
      numeroPrestamo: prestamo.numeroPrestamo,
      accion: `Se anula el cobro de ${aplicado.toFixed(2)}: las cuotas vuelven a estar pendientes y el saldo del préstamo sube en ese importe`,
    });
  }
  for (const prestamo of ctx.prestamosPersonalDesembolso) {
    const cobros = await db.cobroCuotaPrestamoPersonal.count({
      where: { cuota: { prestamoPersonalId: prestamo.id }, revertido: false, id: { notIn: ctx.cobrosPrestamoPersonal.map((c) => c.id) } },
    });
    if (cobros > 0) {
      bloqueos.push(`El préstamo al personal N° ${prestamo.numeroPrestamo} ya tiene ${cobros} cobro(s) de cuotas: primero revierta esos cobros.`);
    }
    prestamos.push({
      id: prestamo.id,
      etiqueta: "Préstamo al personal",
      numeroPrestamo: prestamo.numeroPrestamo,
      accion: "El préstamo vuelve a APROBADO (sin desembolso) y puede desembolsarse de nuevo",
    });
  }

  // ── Entregas a rendir (asignaciones) ────────────────────────────────────
  const asignaciones = [];
  for (const detMov of ctx.detMovs) {
    const hijos = await db.detMovsEntregaRendir.aggregate({
      where: { asignacionOrigenId: detMov.id },
      _count: { id: true },
      _sum: { monto: true },
    });
    const gastos = hijos._count.id;
    if (gastos > 0) {
      avisos.push(
        `La asignación #${detMov.id} tiene ${gastos} gasto(s) rendido(s) por ${r2(num(hijos._sum.monto))}. Seguirán registrados; solo la asignación vuelve a "por entregar".`,
      );
    }
    asignaciones.push({ id: detMov.id, descripcion: detMov.descripcion || `Asignación #${detMov.id}`, monto: num(detMov.monto), gastosRendidos: gastos });
  }

  // ── Gastos directos (Gasto Urgente o solicitado por el responsable) ─────
  // Un gasto directo nace de UNA acción (se genera el gasto y Caja lo paga). Si solo se revirtiera el pago, el gasto quedaría como cuenta
  // por pagar pendiente y, al registrarlo de nuevo, aparecerían duplicados. Por eso, cuando la OC del pago es un gasto directo y tras
  // revertir el pago queda sin otros pagos ni asientos ajenos, se revierte también el gasto (OC, CxP y asiento de destino) y su
  // movimiento vuelve a "pendiente de procesar". Si algo lo impide, solo se revierte el pago y se avisa.
  const documentosGasto = [];
  const pagosIgnorados = ctx.pagosCxP.map((p) => p.id);
  const asientosIgnorados = ctx.asientos.map((a) => a.id);
  for (const ocId of unicos(ctx.pagosCxP.map((p) => p.cuentaPorPagar?.ordenCompraId).filter(Boolean))) {
    const doc = await analizarGastoDirecto(db, ocId, { pagosIgnorados, asientosIgnorados, movimientosIgnorados: ctx.movIds });
    if (!doc) continue;
    // Ids como número: el plan viaja por la API (JSON no admite BigInt)
    documentosGasto.push({
      ...doc,
      ordenCompraId: Number(doc.ordenCompraId),
      movimientoId: Number(doc.movimientoId),
      total: num(doc.total),
      saldoPendiente: num(doc.saldoPendiente),
      movimientosApuntando: doc.movimientosApuntando.map(Number),
    });
    avisos.push(
      doc.bloqueos.length === 0
        ? `Gasto directo MOV-${doc.movimientoId} (orden de compra ${doc.numeroDocumento}): se eliminarán también su orden de compra, su cuenta por pagar y su asiento de destino; el movimiento vuelve a quedar pendiente de procesar.`
        : `El gasto directo MOV-${doc.movimientoId} (orden de compra ${doc.numeroDocumento}) NO se eliminará, solo se revierte su pago: ${doc.bloqueos.join(" ")}`,
    );
  }

  const aprobados = ctx.asientos.filter((a) => Number(a.estadoId) === 77).length;
  if (aprobados > 0) avisos.push(`${aprobados} asiento(s) contable(s) está(n) aprobado(s) y se eliminará(n).`);

  if (ctx.movimientos.some((m) => !m.refOperacionEspecializadaMovCaja)) {
    bloqueos.push("Hay movimientos sin número de operación.");
  }

  return {
    operacion: {
      empresaId: Number(ctx.clave.empresaId),
      correlativo: Number(ctx.clave.correlativo),
      empresa: movimientos[0]?.empresa?.razonSocial || ctx.empresaOperacion?.razonSocial || "",
      fecha: movimientos[0]?.fechaOperacionMovCaja || ctx.pagosCxP[0]?.fechaPago || null,
    },
    movimientos: movimientos.map((m) => ({
      id: Number(m.id),
      tipo: m.tipoMovimiento?.nombre || "-",
      empresa: m.empresa?.razonSocial || "",
      monto: num(m.monto),
      simbolo: m.moneda?.simbolo || "",
      descripcion: m.descripcion || "",
      entidad: m.entidadComercial?.razonSocial || "",
    })),
    asientos: ctx.asientos.map((a) => ({
      id: Number(a.id),
      numeroAsiento: a.numeroAsiento,
      glosa: a.glosa,
      totalDebe: num(a.totalDebe),
      estadoId: Number(a.estadoId),
    })),
    cuentas,
    deudas,
    impuestos,
    prestamos,
    asignaciones,
    documentosGasto,
    avisos,
    bloqueos,
    puedeRevertir: bloqueos.length === 0,
  };
}

// ════════════════════════════════════════════════════════════
// RECÁLCULO DE LA CADENA DE SALDOS DE UNA CUENTA
// ════════════════════════════════════════════════════════════
/**
 * Recalcula (saldoAnterior / saldoActual) las filas posteriores a la primera fila eliminada.
 * Orden de la cadena: fecha e id. Solo escribe las filas que cambian.
 */
async function recalcularCadenaCuenta(tx, cuentaCorrienteId, inicio) {
  const previa = await tx.saldoCuentaCorriente.findFirst({
    where: {
      cuentaCorrienteId,
      OR: [{ fecha: { lt: inicio.fecha } }, { fecha: inicio.fecha, id: { lt: inicio.id } }],
    },
    orderBy: [{ fecha: "desc" }, { id: "desc" }],
  });
  let corriente = previa ? num(previa.saldoActual) : num(inicio.saldoAnterior);

  const posteriores = await tx.saldoCuentaCorriente.findMany({
    where: {
      cuentaCorrienteId,
      OR: [{ fecha: { gt: inicio.fecha } }, { fecha: inicio.fecha, id: { gt: inicio.id } }],
    },
    orderBy: [{ fecha: "asc" }, { id: "asc" }],
  });

  let actualizadas = 0;
  for (const fila of posteriores) {
    const anterior = r2(corriente);
    const actual = r2(anterior + num(fila.ingresos) - num(fila.egresos));
    if (r2(fila.saldoAnterior) !== anterior || r2(fila.saldoActual) !== actual) {
      await tx.saldoCuentaCorriente.update({
        where: { id: fila.id },
        data: { saldoAnterior: anterior, saldoActual: actual },
      });
      actualizadas++;
    }
    corriente = actual;
  }
  return actualizadas;
}

// ════════════════════════════════════════════════════════════
// API DEL SERVICIO
// ════════════════════════════════════════════════════════════
export async function obtenerPlan(parametros) {
  try {
    const ctx = await cargarOperacion(prisma, parametros);
    return await analizar(prisma, ctx);
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos al analizar la operación", err.message);
    }
    throw err;
  }
}

/**
 * Núcleo de la reversión. Debe ejecutarse DENTRO de una transacción: toma los bloqueos, vuelve a leer y
 * analizar la operación, y recién entonces escribe. Se exporta para poder probarlo con rollback.
 */
export async function ejecutarReversion(tx, { motivo, usuarioId, ...parametros }) {
  // Serializa reversiones concurrentes de la misma operación y de las mismas cuentas
  const previo = await cargarOperacion(tx, parametros);
  const llaves = new Set([
    CLAVE_BLOQUEO_BASE + BigInt(previo.clave.correlativo),
    ...previo.saldos.map((s) => CLAVE_BLOQUEO_BASE + 1000000000n + BigInt(s.cuentaCorrienteId)),
  ]);
  for (const llave of [...llaves].sort((a, b) => (a < b ? -1 : 1))) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${llave})`;
  }

  // Se vuelve a leer y analizar con los bloqueos tomados: lo que se ejecuta es lo que se valida
  const ctx = await cargarOperacion(tx, parametros);
  const plan = await analizar(tx, ctx);
  if (!plan.puedeRevertir) {
    throw new ValidationError(`No se puede revertir la operación #${plan.operacion.correlativo}:\n- ${plan.bloqueos.join("\n- ")}`);
  }

  const { movIds, movimientos } = ctx;
  const ahora = new Date();

  // 1. Enlaces entre movimientos (transferencias vinculadas)
  await tx.movimientoCaja.updateMany({ where: { movimientoRelacionadoId: { in: movIds } }, data: { movimientoRelacionadoId: null } });
  await tx.movimientoCaja.updateMany({ where: { id: { in: movIds } }, data: { movimientoRelacionadoId: null } });

  // 2. Asientos contables (sus detalles se eliminan en cascada)
  if (ctx.asientos.length > 0) {
    await tx.asientoContable.deleteMany({ where: { id: { in: ctx.asientos.map((a) => a.id) } } });
  }

  // 3. Pagos aplicados a deudas y recálculo de cada deuda
  const actualizarDeuda = async (delegado, proyeccion, datosExtra = {}) => {
    await tx[delegado].update({
      where: { id: proyeccion.id },
      data: {
        montoPagado: proyeccion.pagadoDespues,
        saldoPendiente: proyeccion.saldoDespues,
        estadoId: proyeccion.estadoDespues,
        ...datosExtra,
      },
    });
  };
  const porDelegado = {
    "Cuenta por cobrar": "cuentaPorCobrar",
    "Cuenta por pagar": "cuentaPorPagar",
    "Deuda con personal": "deudaConPersonal",
    "Deuda tributaria": "deudaTributaria",
  };

  if (ctx.pagosCxC.length > 0) await tx.pagoCuentaPorCobrar.deleteMany({ where: { id: { in: ctx.pagosCxC.map((p) => p.id) } } });
  if (ctx.pagosCxP.length > 0) await tx.pagoCuentaPorPagar.deleteMany({ where: { id: { in: ctx.pagosCxP.map((p) => p.id) } } });
  if (ctx.pagosPersonal.length > 0) await tx.pagoDeudaPersonal.deleteMany({ where: { id: { in: ctx.pagosPersonal.map((p) => p.id) } } });
  if (ctx.pagosTributaria.length > 0) {
    await tx.pagoDeudaTributaria.deleteMany({ where: { id: { in: ctx.pagosTributaria.map((p) => p.id) } } });
    // Declaración de retenciones: sus retenciones pierden el comprobante y el PDF y vuelven a quedar pendientes
    for (const deudaId of new Set(ctx.pagosTributaria.map((p) => String(p.deudaTributariaId)))) {
      await liberarRetencionesDeclaracion(tx, deudaId);
    }
  }
  if (ctx.pagosCuota.length > 0) await tx.pagoCuotaPrestamo.deleteMany({ where: { id: { in: ctx.pagosCuota.map((p) => p.id) } } });
  // Pagos de letras: se eliminan y cada letra se recalcula desde los pagos que quedan
  if (ctx.pagosLetra.length > 0) {
    // Renovaciones hechas en esta operación: se eliminan las letras nuevas y la letra origen vuelve a tener su capital pendiente
    const pagosDeLetra = new Map();
    for (const p of ctx.pagosLetra) pagosDeLetra.set(clave(p.letraCambioId), [...(pagosDeLetra.get(clave(p.letraCambioId)) || []), p]);
    for (const pagosLetraGrupo of pagosDeLetra.values()) {
      const letra = pagosLetraGrupo[0].letraCambio;
      if (letra.estado?.descripcion === "REFINANCIADA" && esRenovacionDeLaOperacion(letra, pagosLetraGrupo)) {
        await revertirRefinanciacion({ letraId: letra.id, usuarioId }, tx);
      }
    }
    await tx.pagoLetraCambio.deleteMany({ where: { id: { in: ctx.pagosLetra.map((p) => p.id) } } });
    for (const letraId of unicos(ctx.pagosLetra.map((p) => p.letraCambioId))) {
      await recalcularLetra(tx, letraId);
    }
  }

  for (const proyeccion of plan.deudas) {
    await actualizarDeuda(porDelegado[proyeccion.tipo], proyeccion, { actualizadoPor: usuarioId ? BigInt(usuarioId) : null });
  }

  // 3b. Factoring: las facturas devueltas a cartera por el pago de la cuota vuelven a quedar canjeadas
  for (const pago of ctx.pagosRecompra) {
    const saldoTrasRecompra = r2(Math.max(0, num(pago.cuentaPorCobrar.saldoPendiente) - num(pago.montoAplicadoDeuda)));
    await tx.cuentaPorCobrar.update({
      where: { id: pago.cuentaPorCobrarId },
      data: {
        montoPagado: r2(num(pago.cuentaPorCobrar.montoPagado) + num(pago.montoAplicadoDeuda)),
        saldoPendiente: saldoTrasRecompra,
        estadoId: saldoTrasRecompra > 0.001 ? ESTADO_CUENTA_POR_COBRAR.PAGO_PARCIAL : ESTADO_CUENTA_POR_COBRAR.CANJEADO,
      },
    });
  }

  // 4. Detracción / retención / percepción (patrón de la detracción)
  for (const impuesto of plan.impuestos) {
    await tx[IMPUESTOS[impuesto.llave].delegado].update({
      where: { id: impuesto.id },
      data: {
        importePagado: impuesto.pagadoDespues,
        saldoPendiente: impuesto.saldoDespues,
        estadoPagoId: impuesto.estadoDespues,
      },
    });
  }

  // 5. Préstamos: cuotas y saldos recalculados desde los pagos que quedan
  const prestamosRecalcular = unicos(
    ctx.pagosCuota.map((p) => p.cuotaPrestamo?.prestamoBancarioId).filter(Boolean),
  );
  for (const prestamoId of prestamosRecalcular) {
    await cuotaPrestamoService.actualizarSaldosPrestamo(prestamoId, tx);
    await cuotaPrestamoService.recalcularEstadoPrestamo(prestamoId, tx);
  }
  for (const prestamo of ctx.prestamosDesembolso) {
    await tx.prestamoBancario.update({
      where: { id: prestamo.id },
      data: { movimientoCajaDesembolsoId: null, estadoId: ESTADO_PRESTAMO_BANCARIO.APROBADO },
    });
  }

  // 5a. Factoring indirecto (compras): el préstamo desembolsado sin caja vuelve a APROBADO y sus saldos se recalculan
  for (const prestamo of ctx.prestamosCanje) {
    await tx.prestamoBancario.update({ where: { id: prestamo.id }, data: { estadoId: ESTADO_PRESTAMO_BANCARIO.APROBADO } });
    await cuotaPrestamoService.actualizarSaldosPrestamo(prestamo.id, tx);
  }

  // 5b. Préstamos entre relacionadas: se eliminan las devoluciones y los desembolsos de la operación
  //     y el saldo y estado de los préstamos con devoluciones se recalcula desde los pagos que quedan
  if (ctx.pagosPrestamoRel.length > 0) {
    await tx.pagoPrestamoRelacionado.deleteMany({ where: { id: { in: ctx.pagosPrestamoRel.map((p) => p.id) } } });
    for (const prestamoId of unicos(ctx.pagosPrestamoRel.map((p) => p.prestamoRelacionadoId))) {
      await prestamoRelacionadoService.recalcularPrestamo(tx, prestamoId);
    }
  }
  if (ctx.prestamosRelDesembolso.length > 0) {
    await tx.prestamoRelacionado.deleteMany({ where: { id: { in: ctx.prestamosRelDesembolso.map((p) => p.id) } } });
  }

  // 5c. Préstamos con accionistas y terceros: igual que los relacionados
  if (ctx.pagosPrestamoEnt.length > 0) {
    await tx.pagoPrestamoEntidad.deleteMany({ where: { id: { in: ctx.pagosPrestamoEnt.map((p) => p.id) } } });
    for (const prestamoId of unicos(ctx.pagosPrestamoEnt.map((p) => p.prestamoEntidadId))) {
      await prestamoEntidadService.recalcularPrestamo(tx, prestamoId);
    }
  }
  if (ctx.prestamosEntDesembolso.length > 0) {
    await tx.prestamoEntidad.deleteMany({ where: { id: { in: ctx.prestamosEntDesembolso.map((p) => p.id) } } });
  }

  // 5d. Préstamos al personal: se eliminan los cobros al banco y se recalculan cuotas y saldo; el desembolso devuelve el préstamo a APROBADO
  if (ctx.cobrosPrestamoPersonal.length > 0) {
    await tx.cobroCuotaPrestamoPersonal.deleteMany({ where: { id: { in: ctx.cobrosPrestamoPersonal.map((c) => c.id) } } });
    for (const prestamoId of unicos(ctx.cobrosPrestamoPersonal.map((c) => c.cuota.prestamoPersonalId))) {
      await recalcularPrestamoPersonal(tx, prestamoId);
    }
  }
  for (const prestamo of ctx.prestamosPersonalDesembolso) {
    await tx.prestamoPersonal.update({
      where: { id: prestamo.id },
      data: {
        estadoId: await estadoPrestamoPersonal(ESTADO_PRESTAMO_PERSONAL.APROBADO, tx),
        fechaDesembolso: null,
        movimientoCajaDesembolsoId: null,
        asientoDesembolsoId: null,
        saldoPendiente: 0,
      },
    });
  }

  // 6. Entregas a rendir: solo se limpian los campos de validación (el monto no se toca)
  const urlsDePagos = [...ctx.pagosCxC, ...ctx.pagosCxP, ...ctx.pagosPersonal, ...ctx.pagosTributaria, ...ctx.pagosCuota].flatMap((pago) =>
    Object.entries(pago)
      .filter(([campo, valor]) => /^url/i.test(campo) && typeof valor === "string" && valor)
      .map(([, valor]) => valor),
  );
  const urlsOperacion = new Set(
    [
      ...movimientos.flatMap((m) => [m.urlComprobanteOperacionMovCaja, m.urlOperacionIndividualOperacionCaja, m.urlDocumentoMovCaja]),
      ...urlsDePagos,
    ].filter(Boolean),
  );
  for (const detMov of ctx.detMovs) {
    await tx.detMovsEntregaRendir.update({
      where: { id: detMov.id },
      data: {
        validadoTesoreria: false,
        fechaValidacionTesoreria: null,
        operacionMovCajaId: null,
        fechaOperacionMovCaja: null,
        refOperacionEspecializadaMovCaja: null,
        ...(detMov.urlComprobanteOperacionMovCaja && urlsOperacion.has(detMov.urlComprobanteOperacionMovCaja)
          ? { urlComprobanteOperacionMovCaja: null }
          : {}),
        actualizadoPorId: usuarioId ? BigInt(usuarioId) : null,
      },
    });
  }

  // 7. Saldos de cuenta corriente: se eliminan las filas de la operación y se recalcula la cadena
  const inicios = new Map();
  for (const saldo of ctx.saldos) {
    const id = clave(saldo.cuentaCorrienteId);
    if (!inicios.has(id)) inicios.set(id, saldo); // ya vienen ordenadas por fecha e id
  }
  if (ctx.saldos.length > 0) {
    await tx.saldoCuentaCorriente.deleteMany({ where: { id: { in: ctx.saldos.map((s) => s.id) } } });
  }
  let filasRecalculadas = 0;
  for (const [cuentaId, inicio] of inicios) {
    filasRecalculadas += await recalcularCadenaCuenta(tx, BigInt(cuentaId), inicio);
  }

  // 8. Movimientos de caja
  await tx.movimientoCaja.deleteMany({ where: { id: { in: movIds } } });

  // 9. Gastos directos cuyo pago se acaba de revertir: se revierte también el gasto (OC, CxP, asientos de destino y restauración del
  //    movimiento). Va DESPUES de borrar los movimientos de caja porque estos referencian la CxP y bloquearían la reversión del gasto.
  //    Misma transacción: si algo falla, no se revierte nada.
  const documentosGastoRevertidos = [];
  for (const doc of plan.documentosGasto || []) {
    if (doc.bloqueos.length > 0) continue;
    documentosGastoRevertidos.push(await revertirOrdenCompra(doc.ordenCompraId, usuarioId, tx));
  }

  // 10. Cesiones de factoring entre empresas relacionadas: se anulan las pendientes de la cedente y la cesión de la deudora vuelve a PENDIENTE.
  //     Va al final: el préstamo que creó la aceptación solo se puede eliminar cuando ya no tiene pagos de canje ni asientos.
  for (const prestamo of ctx.prestamosDesembolso) {
    await cesionFactoringService.anularPorReversionCedente(tx, prestamo.id, motivo, usuarioId);
  }
  for (const prestamo of ctx.prestamosCanje) {
    await cesionFactoringService.devolverAPendientePorReversionDeudora(tx, prestamo.id);
  }

  // Informativo: no se borra ningún archivo (algunos comprobantes son el PDF de la PreFactura u OC)
  const archivosAsociados = [...urlsOperacion];
  const auditoria = {
    operacion: plan.operacion.correlativo,
    empresaId: plan.operacion.empresaId,
    usuarioId: usuarioId ? Number(usuarioId) : null,
    motivo: motivo || null,
    fecha: ahora.toISOString(),
    movimientos: movIds.map(Number),
    asientos: ctx.asientos.map((a) => a.numeroAsiento),
    deudas: plan.deudas.map((d) => `${d.tipo} ${d.documento}`),
    gastosDirectosRevertidos: documentosGastoRevertidos.map((d) => d.numeroDocumento),
    filasSaldoRecalculadas: filasRecalculadas,
  };
  console.log("[REVERSION_OPERACION]", JSON.stringify(auditoria));

  return {
    correlativo: plan.operacion.correlativo,
    empresaId: plan.operacion.empresaId,
    movimientosEliminados: movIds.length,
    asientosEliminados: ctx.asientos.length,
    pagosEliminados:
      ctx.pagosCxC.length + ctx.pagosCxP.length + ctx.pagosPersonal.length + ctx.pagosTributaria.length + ctx.pagosCuota.length +
      ctx.pagosPrestamoRel.length + ctx.pagosLetra.length + ctx.pagosPrestamoEnt.length,
    deudasRestauradas: plan.deudas.length,
    gastosDirectosRevertidos: documentosGastoRevertidos.length,
    impuestosRestaurados: plan.impuestos.length,
    asignacionesRestauradas: ctx.detMovs.length,
    cuentasRecalculadas: inicios.size,
    filasSaldoRecalculadas: filasRecalculadas,
    avisos: plan.avisos,
    archivosAsociados,
  };
}

export async function revertirOperacion({ motivo, usuarioId, ...parametros }) {
  // La confirmación del usuario es el diálogo que detalla lo que se eliminará y restaurará.
  try {
    const resultado = await prisma.$transaction(
      (tx) => ejecutarReversion(tx, { motivo, usuarioId, ...parametros }),
      { maxWait: 15000, timeout: 120000 },
    );
    return resultado;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos al revertir la operación", err.message);
    }
    throw err;
  }
}

// ════════════════════════════════════════════════════════════
// LISTADO DE OPERACIONES REALIZADAS
// ════════════════════════════════════════════════════════════
/** Operaciones sin movimiento de caja: desembolsos de factoring indirecto (pagos de canje con medio FACTORING). */
async function operacionesSinCaja({ empresaId, rango, texto }) {
  const where = {
    movimientoCajaId: null,
    prestamoBancarioId: { not: null },
    refOperacionEspecializadaMovCaja: { not: null },
    medioPago: { nombre: "FACTORING" },
    prestamoBancario: { tipoPrestamo: { esFactoringCompras: true } },
  };
  if (empresaId) where.empresaId = BigInt(empresaId);
  if (Object.keys(rango).length > 0) where.fechaPago = rango;
  if (texto) {
    if (/^\d+$/.test(texto)) where.refOperacionEspecializadaMovCaja = BigInt(texto);
    else where.observaciones = { contains: texto, mode: "insensitive" };
  }
  const pagos = await prisma.pagoCuentaPorPagar.findMany({
    where,
    include: {
      empresa: { select: { razonSocial: true } },
      prestamoBancario: { select: { numeroPrestamo: true, banco: { select: { nombre: true } }, moneda: { select: { simbolo: true } } } },
    },
    orderBy: { id: "desc" },
    take: 2000,
  });
  const grupos = new Map();
  for (const p of pagos) {
    const llave = `${p.empresaId}:${p.refOperacionEspecializadaMovCaja}`;
    if (!grupos.has(llave)) grupos.set(llave, { p, monto: 0, facturas: 0, fecha: p.fechaPago });
    const g = grupos.get(llave);
    g.monto = r2(g.monto + num(p.montoAplicadoDeuda));
    g.facturas += 1;
    if (p.fechaPago > g.fecha) g.fecha = p.fechaPago;
  }
  return [...grupos.values()].map(({ p, monto, facturas, fecha }) => ({
    empresaId: Number(p.empresaId),
    empresa: p.empresa?.razonSocial || "",
    correlativo: Number(p.refOperacionEspecializadaMovCaja),
    fecha,
    tipo: "Desembolso de factoring indirecto (sin caja)",
    detalle: `${p.prestamoBancario?.banco?.nombre || ""} - préstamo ${p.prestamoBancario?.numeroPrestamo || ""} (${facturas} factura(s))`,
    monto,
    simbolo: p.prestamoBancario?.moneda?.simbolo || "",
    movimientos: 0,
  }));
}

export async function listarOperaciones({ empresaId, desde, hasta, busqueda, limite = 100 } = {}) {
  try {
    const tipoItfComisionId = await obtenerIdTipoPorRolSinValidar("ITF_COMISION");
    const where = { refOperacionEspecializadaMovCaja: { not: null } };
    if (empresaId) where.empresaId = BigInt(empresaId);

    const rango = {};
    if (desde) rango.gte = new Date(desde);
    if (hasta) {
      const fin = new Date(hasta);
      fin.setHours(23, 59, 59, 999);
      rango.lte = fin;
    }
    if (Object.keys(rango).length > 0) where.fechaOperacionMovCaja = rango;

    const texto = String(busqueda || "").trim().replace(/^#/, "");
    if (texto) {
      if (/^\d+$/.test(texto)) where.refOperacionEspecializadaMovCaja = BigInt(texto);
      else where.descripcion = { contains: texto, mode: "insensitive" };
    }

    const movimientos = await prisma.movimientoCaja.findMany({
      where,
      include: incluirMovimiento,
      orderBy: [{ refOperacionEspecializadaMovCaja: "desc" }, { id: "desc" }],
      take: 2000,
    });

    // Agrupa por empresa + número de operación y une las transferencias entre empresas
    const grupos = [];
    const indice = new Map();
    for (const m of movimientos) {
      const llave = `${m.empresaId}:${m.refOperacionEspecializadaMovCaja}`;
      if (!indice.has(llave)) {
        const grupo = { llave, movimientos: [] };
        indice.set(llave, grupo);
        grupos.push(grupo);
      }
      indice.get(llave).movimientos.push(m);
    }
    const operaciones = [];
    for (const grupo of grupos) {
      const primero = grupo.movimientos[0];
      const esTransferencia = grupo.movimientos.some((m) => Number(m.moduloOrigenMotivoOperacionId) === SUBMODULO_TRANSFERENCIAS);
      const hermano = esTransferencia
        ? operaciones.find(
            (o) =>
              o.esTransferencia &&
              clave(o.correlativo) === clave(primero.refOperacionEspecializadaMovCaja) &&
              clave(o.empresaId) !== clave(primero.empresaId) &&
              clave(o.usuarioId) === clave(primero.usuarioId) &&
              Math.abs((o.creadoEn || 0) - (primero.fechaCreacion?.getTime() || 0)) <= VENTANA_CONTRAPARTE_MS,
          )
        : null;
      if (hermano) {
        hermano.movimientos.push(...grupo.movimientos);
        continue;
      }
      operaciones.push({
        esTransferencia,
        empresaId: primero.empresaId,
        correlativo: primero.refOperacionEspecializadaMovCaja,
        usuarioId: primero.usuarioId,
        creadoEn: primero.fechaCreacion?.getTime() || 0,
        movimientos: [...grupo.movimientos],
      });
    }

    // Clasificación de cada operación por los pagos asociados a sus movimientos
    const todosLosIds = movimientos.map((m) => m.id);
    const enTodos = { in: todosLosIds };
    const [cxc, cxp, personal, tributaria, cuotas, desembolsos, asignaciones, letras, pagosEnt, desembolsosEnt] = await Promise.all([
      prisma.pagoCuentaPorCobrar.findMany({ where: { movimientoCajaId: enTodos }, select: { movimientoCajaId: true, cuentaPorCobrarId: true } }),
      prisma.pagoCuentaPorPagar.findMany({ where: { movimientoCajaId: enTodos }, select: { movimientoCajaId: true, cuentaPorPagarId: true } }),
      prisma.pagoDeudaPersonal.findMany({ where: { movimientoCajaId: enTodos }, select: { movimientoCajaId: true } }),
      prisma.pagoDeudaTributaria.findMany({ where: { movimientoCajaId: enTodos }, select: { movimientoCajaId: true } }),
      prisma.pagoCuotaPrestamo.findMany({ where: { movimientoCajaId: enTodos }, select: { movimientoCajaId: true } }),
      prisma.prestamoBancario.findMany({ where: { movimientoCajaDesembolsoId: enTodos }, select: { movimientoCajaDesembolsoId: true } }),
      prisma.detMovsEntregaRendir.findMany({ where: { operacionMovCajaId: enTodos }, select: { operacionMovCajaId: true } }),
      prisma.pagoLetraCambio.findMany({ where: { movimientoCajaId: enTodos }, select: { movimientoCajaId: true, letraCambio: { select: { tipoLetra: true } } } }),
      prisma.pagoPrestamoEntidad.findMany({ where: { movimientoCajaId: enTodos }, select: { movimientoCajaId: true, prestamoEntidad: { select: { sentido: true } } } }),
      prisma.prestamoEntidad.findMany({ where: { movimientoCajaDesembolsoId: enTodos }, select: { movimientoCajaDesembolsoId: true, sentido: true } }),
    ]);
    const conjunto = (filas, campo) => new Set(filas.map((f) => clave(f[campo])));
    const idsCxC = conjunto(cxc, "movimientoCajaId");
    const idsCxP = conjunto(cxp, "movimientoCajaId");
    const idsPersonal = conjunto(personal, "movimientoCajaId");
    const idsTributaria = conjunto(tributaria, "movimientoCajaId");
    const idsCuotas = conjunto(cuotas, "movimientoCajaId");
    const idsDesembolsos = conjunto(desembolsos, "movimientoCajaDesembolsoId");
    const idsAsignaciones = conjunto(asignaciones, "operacionMovCajaId");
    const idsLetras = conjunto(letras, "movimientoCajaId");
    const idsPagosEnt = conjunto(pagosEnt, "movimientoCajaId");
    const idsDesembolsosEnt = conjunto(desembolsosEnt, "movimientoCajaDesembolsoId");

    const filas = operaciones.map((op) => {
      const ids = op.movimientos.map((m) => clave(m.id));
      const contiene = (conjuntoIds) => ids.some((id) => conjuntoIds.has(id));
      const documentos = (lista, campo) =>
        new Set(lista.filter((p) => ids.includes(clave(p.movimientoCajaId))).map((p) => clave(p[campo]))).size;

      let tipo = "Operación de caja";
      if (op.esTransferencia) tipo = "Transferencia interna";
      else if (contiene(idsCxC)) tipo = documentos(cxc, "cuentaPorCobrarId") > 1 ? "Cobro múltiple de facturas" : "Cobro de factura";
      else if (contiene(idsCxP)) tipo = documentos(cxp, "cuentaPorPagarId") > 1 ? "Pago múltiple de facturas" : "Pago a proveedor";
      else if (contiene(idsPersonal)) tipo = "Pago de deudas de personal";
      else if (contiene(idsTributaria)) tipo = "Pago de deudas tributarias";
      else if (contiene(idsCuotas)) tipo = "Pago de cuotas de préstamo";
      else if (contiene(idsDesembolsos)) tipo = "Desembolso de préstamo";
      else if (contiene(idsAsignaciones)) tipo = "Entrega de fondos";
      else if (contiene(idsDesembolsosEnt)) tipo = desembolsosEnt.some((d) => ids.includes(clave(d.movimientoCajaDesembolsoId)) && d.sentido === "OTORGADO") ? "Desembolso de préstamo (Prestamista)" : "Desembolso de préstamo (Deudor)";
      else if (contiene(idsPagosEnt)) tipo = pagosEnt.some((p) => ids.includes(clave(p.movimientoCajaId)) && p.prestamoEntidad?.sentido === "OTORGADO") ? "Devolución de préstamo (Prestamista)" : "Devolución de préstamo (Deudor)";
      else if (op.movimientos.every((m) => Number(m.tipoMovimientoId) === tipoItfComisionId)) tipo = "Gastos bancarios";
      else if (contiene(idsLetras)) tipo = letras.some((l) => ids.includes(clave(l.movimientoCajaId)) && l.letraCambio?.tipoLetra === "COBRAR") ? "Cobranza de letra de cambio" : "Pago de letra de cambio";

      const principales = op.movimientos.filter((m) => Number(m.tipoMovimientoId) !== tipoItfComisionId);
      const principal = (principales.length > 0 ? principales : op.movimientos).reduce((a, b) => (num(b.monto) > num(a.monto) ? b : a));
      const fechas = op.movimientos.map((m) => m.fechaOperacionMovCaja?.getTime() || 0);
      return {
        empresaId: Number(op.empresaId),
        empresa: principal.empresa?.razonSocial || "",
        correlativo: Number(op.correlativo),
        fecha: new Date(Math.max(...fechas)),
        tipo,
        detalle: principal.entidadComercial?.razonSocial || principal.descripcion || "",
        monto: num(principal.monto),
        simbolo: principal.moneda?.simbolo || "",
        movimientos: op.movimientos.length,
      };
    });

    const sinCaja = await operacionesSinCaja({ empresaId, rango, texto });
    // Cobros de préstamos al personal por cruce (sin movimiento de caja): también se revierten desde esta lista
    const cruces = await listarCobrosCruce({ empresaId, rango, texto });
    return [...filas, ...sinCaja, ...cruces]
      .map((fila) => ({ ...fila, claveFila: fila.claveFila || `op-${fila.empresaId}-${fila.correlativo}` }))
      .sort((a, b) => b.fecha - a.fecha || (b.correlativo || 0) - (a.correlativo || 0))
      .slice(0, Math.min(Number(limite) || 100, 500));
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos al listar las operaciones", err.message);
    }
    throw err;
  }
}

export default { listarOperaciones, obtenerPlan, revertirOperacion, ejecutarReversion };
