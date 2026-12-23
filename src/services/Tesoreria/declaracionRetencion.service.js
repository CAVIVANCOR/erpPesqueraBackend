import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, ConflictError, DatabaseError } from "../../utils/errors.js";
import { ESTADO_DEUDA_TRIBUTARIA_PENDIENTE } from "../../utils/planilla.constants.js";
import { ESTADO_DEUDA_TRIBUTARIA_ANULADA } from "../../utils/liquidacionImpuesto.constants.js";

/**
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * DECLARACIÓN MENSUAL DE RETENCIONES DEL IGV (PDT 626)
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * La empresa (agente de retención) paga al proveedor el NETO y emite el comprobante de retención (p. ej. E001-168). La retención es una deuda con SUNAT que se
 * declara en el PDT 626 UNA VEZ AL MES, por todos los comprobantes emitidos en ese mes, y se paga con un solo importe.
 *
 * Esta declaración NO crea un documento nuevo: agrupa los comprobantes de retención ya registrados (Retencion VALIDADA, con importePagado > 0) cuya
 * fecha de emisión cae en el mes y crea UNA DeudaTributaria con la cuenta 401141 (IGV - régimen de retenciones). Esa deuda aparece en Tesorería Pendientes
 * y se paga con el flujo normal de deudas tributarias (DEBE 401141 / HABER banco, un solo egreso). La compra ya acreditó 401141 al registrarse, por eso
 * crear la deuda NO genera asiento: solo el pago.
 *
 * Retencion.importePagado / saldoPendiente NO se tocan: en una retención de compra significan "comprobante registrado en el pago al proveedor"
 * (ver retencionPercepcionPago.helper.js), no "pagado a SUNAT". Lo declarado se marca con declarado / periodoDeclaracion (AAAAMM) / fechaDeclaracion.
 *
 * El periodo se agrupa por la FECHA DE EMISIÓN DEL COMPROBANTE DE RETENCIÓN (criterio del propietario). La retención de compra está siempre en soles
 * (importeRequerido y importePagado se calculan sobre el total en soles), aunque la factura sea en dólares.
 * Sin interés moratorio: la deuda se paga por su importe; una multa por declarar tarde se registra aparte.
 */

const CUENTA_DEUDA_RETENCION_IGV = "401141";
const PERIODO = /^(\d{4})-(0[1-9]|1[0-2])$/;
const TOLERANCIA_DIFERENCIA_PDT = 1; // el PDT puede redondear a soles enteros: se admite hasta 1 sol de diferencia
const MODULO_TESORERIA = "TESORERIA";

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

/** Declaración vigente (no anulada) de la empresa y el periodo: es la deuda del tipo 401141 con ese periodo. */
const buscarDeclaracion = async (empresaId, periodoTexto, tipoDeudaId) =>
  prisma.deudaTributaria.findFirst({
    where: { empresaId: BigInt(empresaId), tipoDeudaId, periodo: periodoTexto, estadoId: { not: ESTADO_DEUDA_TRIBUTARIA_ANULADA } },
    orderBy: { id: "desc" },
  });

const validarEmpresa = (empresaId) => {
  if (!empresaId) throw new ValidationError("Seleccione la empresa de la declaración de retenciones.");
};

const incluirRetencion = {
  entidadComercial: { select: { razonSocial: true, numeroDocumento: true } },
  ordenCompra: { select: { numeroDocumento: true, numeroDocumentoFinal: true } },
};

const filaRetencion = (r) => ({
  id: r.id,
  comprobante: r.numeroDocumento,
  fechaEmision: r.fechaEmision,
  proveedor: r.entidadComercial?.razonSocial || null,
  rucProveedor: r.entidadComercial?.numeroDocumento || null,
  documentoCompra: r.ordenCompra?.numeroDocumentoFinal || r.ordenCompra?.numeroDocumento || null,
  importe: r2(r.importePagado),
});

/**
 * Lo que entraría en la declaración del periodo: comprobantes de retención emitidos en el mes y aún sin declarar. Informa también las retenciones de
 * compras que todavía no tienen comprobante registrado (no se pueden declarar) y la declaración ya existente del periodo, si la hay.
 */
export async function previsualizar({ empresaId, periodo }) {
  try {
    validarEmpresa(empresaId);
    const p = parsearPeriodo(periodo);
    const tipo = await buscarTipoDeuda();
    const [retenciones, sinComprobante, declaracion, cronograma] = await Promise.all([
      prisma.retencion.findMany({
        where: { empresaId: BigInt(empresaId), origenOperacionComprasVentas: true, declarado: false, importePagado: { gt: 0 }, fechaEmision: { gte: p.desde, lt: p.hasta } },
        include: incluirRetencion,
        orderBy: [{ fechaEmision: "asc" }, { id: "asc" }],
      }),
      prisma.retencion.count({ where: { empresaId: BigInt(empresaId), origenOperacionComprasVentas: true, importePagado: { equals: 0 }, saldoPendiente: { gt: 0 } } }),
      buscarDeclaracion(empresaId, p.texto, tipo.id),
      prisma.cronogramaVencimiento.findUnique({ where: { empresaId_anio_mes: { empresaId: BigInt(empresaId), anio: p.anio, mes: p.mes } } }),
    ]);
    const filas = retenciones.map(filaRetencion);
    return {
      periodo: p.texto,
      retenciones: filas,
      total: r2(filas.reduce((a, f) => a + f.importe, 0)),
      retencionesSinComprobante: sinComprobante,
      fechaVencimientoCronograma: cronograma?.fechaVencimiento ?? null,
      declaracionExistente: declaracion ? await resumenDeclaracion(declaracion) : null,
    };
  } catch (err) {
    manejarError(err, "consultar las retenciones del periodo");
  }
}

const resumenDeclaracion = async (deuda) => {
  const retenciones = await prisma.retencion.count({ where: { empresaId: deuda.empresaId, origenOperacionComprasVentas: true, declarado: true, periodoDeclaracion: deuda.periodo.replace("-", "") } });
  return {
    id: deuda.id,
    periodo: deuda.periodo,
    numeroDeclaracion: deuda.numeroDeclaracion,
    fechaVencimiento: deuda.fechaVencimiento,
    montoOriginal: num(deuda.montoOriginal),
    montoPagado: num(deuda.montoPagado),
    saldoPendiente: num(deuda.saldoPendiente),
    estadoId: deuda.estadoId,
    cantidadRetenciones: retenciones,
  };
};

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
 * Declarar: congela las retenciones del mes y crea la deuda tributaria que se paga en Tesorería. Todo en una transacción.
 * montoDeclarado es opcional (el total que muestra el PDT 626 si el formulario redondea): no puede apartarse más de 1 sol de la suma de comprobantes.
 */
export async function declarar({ empresaId, periodo, numeroDeclaracion, fechaVencimiento, montoDeclarado, usuarioId }) {
  try {
    validarEmpresa(empresaId);
    const p = parsearPeriodo(periodo);
    const numero = String(numeroDeclaracion || "").trim().toUpperCase();
    if (!numero) throw new ValidationError("Escriba el número de orden de la declaración (PDT 626) que obtuvo en SUNAT.");
    const tipo = await buscarTipoDeuda();
    const existente = await buscarDeclaracion(empresaId, p.texto, tipo.id);
    if (existente) {
      throw new ConflictError(`El periodo ${p.texto} ya tiene una declaración de retenciones (deuda ${existente.id}, N° ${existente.numeroDeclaracion || "sin número"}). Anúlela primero si debe rehacerla.`);
    }

    const [retenciones, cronograma, moneda, modulo, periodoContable] = await Promise.all([
      prisma.retencion.findMany({
        where: { empresaId: BigInt(empresaId), origenOperacionComprasVentas: true, declarado: false, importePagado: { gt: 0 }, fechaEmision: { gte: p.desde, lt: p.hasta } },
        select: { id: true, importePagado: true },
      }),
      prisma.cronogramaVencimiento.findUnique({ where: { empresaId_anio_mes: { empresaId: BigInt(empresaId), anio: p.anio, mes: p.mes } } }),
      prisma.moneda.findFirst({ where: { codigoSunat: "PEN" } }),
      prisma.moduloSistema.findFirst({ where: { nombre: MODULO_TESORERIA }, select: { id: true } }),
      prisma.periodoContable.findFirst({ where: { empresaId: BigInt(empresaId), anio: p.anio, mes: p.mes }, select: { id: true } }),
    ]);
    if (retenciones.length === 0) {
      throw new ValidationError(`No hay comprobantes de retención emitidos en ${p.texto} pendientes de declarar. Registre primero los comprobantes (número y fecha de emisión) al pagar a los proveedores.`);
    }
    if (!moneda) throw new ValidationError("No existe la moneda PEN (soles) en el catálogo de monedas.");

    const total = r2(retenciones.reduce((a, r) => a + num(r.importePagado), 0));
    const monto = montoDeclarado !== undefined && montoDeclarado !== null && montoDeclarado !== "" ? r2(montoDeclarado) : total;
    if (!(monto > 0)) throw new ValidationError("El importe de la declaración debe ser mayor a cero.");
    if (Math.abs(monto - total) > TOLERANCIA_DIFERENCIA_PDT) {
      throw new ValidationError(`El importe del PDT 626 (${monto.toFixed(2)}) no coincide con la suma de los comprobantes de retención de ${p.texto} (${total.toFixed(2)}): la diferencia máxima admitida es ${TOLERANCIA_DIFERENCIA_PDT.toFixed(2)}. Revise los comprobantes del mes o el importe digitado.`);
    }

    // El vencimiento sale del cronograma tributario de la empresa; si no está cargado, el usuario lo escribe
    const vencimiento = fechaVencimiento ? new Date(fechaVencimiento) : cronograma?.fechaVencimiento;
    if (!vencimiento || Number.isNaN(vencimiento.getTime())) {
      throw new ValidationError(`No hay fecha de vencimiento cargada para ${String(p.mes).padStart(2, "0")}/${p.anio} en el cronograma tributario de la empresa: regístrela en Empresas > Vencimientos tributarios o escríbala en la declaración.`);
    }

    const ahora = new Date();
    const deuda = await prisma.$transaction(async (tx) => {
      const creada = await tx.deudaTributaria.create({
        data: {
          empresaId: BigInt(empresaId), tipoDeudaId: tipo.id, moduloOrigenId: modulo?.id ?? null, origenId: null, periodo: p.texto,
          fechaGeneracion: ahora, fechaVencimiento: vencimiento, numeroDeclaracion: numero, montoPagadoAnterior: 0, montoOriginal: monto, montoPagado: 0, saldoPendiente: monto,
          monedaId: moneda.id, estadoId: ESTADO_DEUDA_TRIBUTARIA_PENDIENTE, esSaldoInicial: false, fechaContable: ahora, periodoContableId: periodoContable?.id ?? null,
          observaciones: `DECLARACION DE RETENCIONES IGV (PDT 626) ${p.texto} - ${retenciones.length} COMPROBANTE(S) POR ${total.toFixed(2)}${monto !== total ? ` - IMPORTE DEL PDT ${monto.toFixed(2)}` : ""}`,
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

/** Anular: solo una declaración sin pagos. La deuda queda ANULADA con saldo 0 (no aparece en Tesorería) y los comprobantes vuelven a estar sin declarar. */
export async function anular({ deudaId, motivo, usuarioId }) {
  try {
    if (!String(motivo || "").trim()) throw new ValidationError("Indique el motivo de la anulación de la declaración.");
    const deuda = await prisma.deudaTributaria.findUnique({ where: { id: BigInt(deudaId) }, include: { tipoDeuda: { include: { cuentaContable: { select: { codigoCuenta: true } } } } } });
    if (!deuda) throw new NotFoundError("La declaración de retenciones no existe.");
    if (deuda.tipoDeuda?.cuentaContable?.codigoCuenta !== CUENTA_DEUDA_RETENCION_IGV) throw new ValidationError(`La deuda ${deuda.id} no es una declaración de retenciones (cuenta ${CUENTA_DEUDA_RETENCION_IGV}).`);
    if (deuda.esSaldoInicial || !PERIODO.test(deuda.periodo)) throw new ValidationError(`La deuda ${deuda.id} (periodo ${deuda.periodo}) no fue generada por la declaración de retenciones: no se puede anular desde aquí.`);
    if (Number(deuda.estadoId) === ESTADO_DEUDA_TRIBUTARIA_ANULADA) throw new ConflictError("La declaración ya está anulada.");
    const pagos = await prisma.pagoDeudaTributaria.count({ where: { deudaTributariaId: deuda.id } });
    if (pagos > 0 || num(deuda.montoPagado) > 0 || num(deuda.saldoPendiente) !== num(deuda.montoOriginal)) {
      throw new ConflictError(`La declaración ${deuda.periodo} ya tiene pagos registrados: revierta primero esos pagos en Tesorería para anularla.`);
    }
    const clave = deuda.periodo.replace("-", "");
    await prisma.$transaction(async (tx) => {
      await tx.deudaTributaria.update({
        where: { id: deuda.id },
        data: {
          estadoId: ESTADO_DEUDA_TRIBUTARIA_ANULADA,
          saldoPendiente: 0,
          observaciones: `${deuda.observaciones || ""} | ANULADA: ${String(motivo).trim().toUpperCase()}`.slice(0, 2000),
          actualizadoPor: usuarioId ? BigInt(usuarioId) : null,
        },
      });
      // Los comprobantes de ese periodo vuelven a quedar disponibles para una nueva declaración
      await tx.retencion.updateMany({
        where: { empresaId: deuda.empresaId, origenOperacionComprasVentas: true, declarado: true, periodoDeclaracion: clave },
        data: { declarado: false, periodoDeclaracion: null, fechaDeclaracion: null },
      });
    });
    return { id: deuda.id, anulada: true };
  } catch (err) {
    manejarError(err, "anular la declaración de retenciones");
  }
}

export default { previsualizar, listar, declarar, anular };
