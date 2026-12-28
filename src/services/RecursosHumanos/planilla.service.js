import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';
import { normalizarTexto } from '../../utils/texto.util.js';
import { ESTADO_PERIODO_CONTABLE, ESTADO_ASIENTO_CONTABLE } from '../../utils/estados.constants.js';
import {
  ESTADO_PLANILLA,
  ESTADO_DEUDA_PERSONAL_PENDIENTE,
  MODULO_RECURSOS_HUMANOS_ID,
  MODELO_ORIGEN_PLANILLA,
  CODIGOS_AJUSTE_PAGO,
  codigosAjustePago,
  MAXIMO_AJUSTE_PAGO_PLANILLA,
} from '../../utils/planilla.constants.js';
import periodoContableService from '../Contabilidad/periodoContable.service.js';
import provisionBeneficioService from './provisionBeneficio.service.js';
import { aplicarDescuentoLiquidacion } from '../Tesoreria/prestamoPersonalTesoreria.service.js';
import aprobacionGerenteService from '../Usuarios/aprobacionGerente.service.js';
import { calcularPlanilla } from './planilla/planillaCalculo.js';
import {
  acumularLineas,
  esRetencionAlTrabajador,
  incluirTrabajadoresParaContabilidad,
} from './planilla/planillaConceptosMensuales.js';

/**
 * Servicio de Planillas.
 *
 * Flujo (decisión del propietario, sin simulación):
 *  1. GENERAR: crea la planilla en PENDIENTE y calcula las boletas. Si está mal, REGENERAR borra y recalcula.
 *  2. La jefa de personal aprueba (APROBADO_JEFE_PERSONAL) y luego el gerente general (APROBADO_GERENCIA).
 *  3. Con la aprobación de gerencia se crean las deudas con el personal (Caja ya puede pagar). NO se crea asiento: toda la planilla del
 *     mes se asienta en UN solo asiento consolidado al cerrar el mes (cierrePlanilla.service.js).
 */

const PERIODICIDADES_VALIDAS = [7, 15, 30];

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith('P')) {
    throw new DatabaseError(`Error de base de datos al ${contexto}`, err.message);
  }
  throw err;
};

/**
 * Deudas con el personal de UN trabajador: agrupa sus conceptos por tipo de deuda (ingresos menos descuentos del mismo tipo).
 *  - Las retenciones (AFP/ONP y 5ta) y los ingresos negativos (ajuste por días reales de vacaciones) no tienen deuda propia: reducen la deuda principal
 *    (la de mayor monto, su remuneración principal).
 *  - Un grupo cuyos descuentos superan a sus ingresos (p. ej. un adelanto o un ajuste de pago del tipo SUELDOS en una semana completa de vacaciones, sin
 *    sueldo pero con ingreso VACACIONES) NO es un error mientras el neto del trabajador sea positivo: su déficit se compensa con la deuda principal, igual
 *    que una retención. Solo si el neto total queda negativo se rechaza, indicando los descuentos que lo causan.
 * @returns {Map<number,{centimos:number, filas:Array}>} tipoDeudaId -> monto en céntimos y filas de la boleta que lo forman
 */
export const agruparConceptosEnDeudas = (trabajador) => {
  const porTipo = new Map();
  let retencionesCentimos = 0;
  const filasRetencion = [];
  const nombre = `${trabajador.personal.apellidos} ${trabajador.personal.nombres}`;
  for (const fila of trabajador.conceptos) {
    const { tipoDeudaId, pasivoEsDelTrabajador } = fila.conceptoPlanilla;
    const centimos = Math.round(Number(fila.monto) * 100);
    // Retenciones de AFP/ONP y 5ta: no tienen tipo de deuda propio (su deuda es con la AFP/SUNAT y nace en el cierre mensual),
    // pero SÍ reducen lo que se le debe pagar al trabajador: la deuda con el personal es por el neto.
    if (fila.naturaleza === 'DESCUENTO' && esRetencionAlTrabajador(fila.conceptoPlanilla)) {
      retencionesCentimos += centimos;
      filasRetencion.push(fila);
      continue;
    }
    // Ingreso NEGATIVO (ajuste por días reales de vacaciones): es una reducción de lo que se le debe, igual que una retención. Se descuenta de la
    // deuda principal y no de su propio tipo de deuda (el del sueldo), que puede quedar sin ingresos en la quincena (todo el periodo de vacaciones).
    if (fila.naturaleza === 'INGRESO' && centimos < 0) {
      retencionesCentimos += -centimos;
      filasRetencion.push(fila);
      continue;
    }
    if (!tipoDeudaId || !pasivoEsDelTrabajador) continue;
    const grupo = porTipo.get(Number(tipoDeudaId)) || { centimos: 0, filas: [] };
    if (fila.naturaleza === 'INGRESO') grupo.centimos += centimos;
    else if (fila.naturaleza === 'DESCUENTO') grupo.centimos -= centimos;
    grupo.filas.push(fila);
    porTipo.set(Number(tipoDeudaId), grupo);
  }

  // Déficit de los grupos con más descuentos que ingresos: se compensa con la deuda principal (la de mayor monto positivo)
  const deficitarios = [...porTipo.values()].filter((g) => g.centimos < 0);
  if (deficitarios.length > 0) {
    const deficit = deficitarios.reduce((acc, g) => acc - g.centimos, 0);
    const principalPositivo = [...porTipo.values()].filter((g) => g.centimos > 0).sort((a, b) => b.centimos - a.centimos)[0];
    if (!principalPositivo || principalPositivo.centimos - retencionesCentimos < deficit) {
      const descuentos = deficitarios.flatMap((g) => g.filas.filter((f) => f.naturaleza === 'DESCUENTO')).map((f) => `${f.conceptoPlanilla.codigo} ${Number(f.monto).toFixed(2)}`);
      throw new ValidationError(
        `Los descuentos de ${nombre} superan sus ingresos (neto negativo)${descuentos.length > 0 ? `: ${descuentos.join(', ')}` : ''}. Corrija la boleta antes de aprobar.`,
      );
    }
    for (const g of deficitarios) {
      principalPositivo.centimos += g.centimos;
      principalPositivo.filas.push(...g.filas);
      g.centimos = 0;
      g.filas = [];
    }
  }

  // Las retenciones se descuentan de la deuda de mayor monto del trabajador (su remuneración principal: sueldo o salario)
  if (retencionesCentimos > 0) {
    const principal = [...porTipo.values()].sort((a, b) => b.centimos - a.centimos)[0];
    if (!principal || principal.centimos <= 0) {
      throw new ValidationError(
        `${nombre} tiene retenciones (AFP/ONP o 5ta) pero ningún ingreso con tipo de deuda al que descontarlas: revise su boleta.`,
      );
    }
    principal.centimos -= retencionesCentimos;
    principal.filas.push(...filasRetencion);
  }
  return porTipo;
};

const redondear = (valor) => Math.round((valor + Number.EPSILON) * 100) / 100;
const aFecha = (valor, etiqueta) => {
  const fecha = new Date(valor);
  if (Number.isNaN(fecha.getTime())) throw new ValidationError(`${etiqueta} no es una fecha válida.`);
  return fecha;
};

const incluirListado = {
  empresa: { select: { id: true, razonSocial: true } },
  estado: { select: { id: true, descripcion: true, severityColor: true } },
  _count: { select: { trabajadores: true } },
};

const incluirDetalle = {
  // logo, dirección y teléfono: los usa el encabezado de la boleta de pago en PDF
  empresa: { select: { id: true, razonSocial: true, ruc: true, logo: true, direccion: true, telefono: true, representantelegalId: true } },
  estado: { select: { id: true, descripcion: true, severityColor: true } },
  aprobadorJefePersonal: { select: { id: true, nombres: true, apellidos: true } },
  aprobadorGerente: { select: { id: true, nombres: true, apellidos: true, urlFirma: true, cargo: { select: { descripcion: true } } } },
  trabajadores: {
    include: {
      personal: {
        select: {
          id: true, nombres: true, apellidos: true, numeroDocumento: true, fechaIngreso: true, cuspp: true, fechaCese: true, motivoCese: true,
          cargo: { select: { descripcion: true } },
          entidadPension: { select: { descripcion: true } },
        },
      },
      contratoPersonal: { select: { id: true, esLocacionServicios: true } },
      conceptos: {
        // codigoPlame: la boleta en formato R08 de PLAME muestra el código de cada concepto
        // codigo: el Excel de la planilla agrupa los conceptos por su código (sueldo, asignación familiar, AFP/ONP, renta de 5ta...)
        include: { conceptoPlanilla: { select: { codigo: true, visibleEnBoleta: true, codigoPlame: true, orden: true } } },
        orderBy: [{ conceptoPlanilla: { orden: 'asc' } }, { id: 'asc' }],
      },
      // Foto de las suspensiones que entraron en la boleta (motivo y días no laborados del R08)
      suspensiones: { include: { tipoSuspensionLaboral: { select: { codigoPlame: true, descripcion: true } } }, orderBy: { fechaInicio: 'asc' } },
    },
    orderBy: [{ personal: { apellidos: 'asc' } }, { id: 'asc' }],
  },
};

const obtenerOFallar = async (id, include = undefined) => {
  const planilla = await prisma.planilla.findUnique({ where: { id }, ...(include && { include }) });
  if (!planilla) throw new NotFoundError('Planilla no encontrada');
  return planilla;
};

/** Guarda las boletas calculadas y actualiza los totales de la planilla. Se usa dentro de una transacción. */
async function guardarBoletas(tx, planillaId, boletas, usuarioId) {
  for (const { conceptos, suspensiones = [], ...boleta } of boletas) {
    await tx.planillaTrabajador.create({
      // Las suspensiones que entraron en la boleta quedan como foto (no cambian si luego se edita la suspensión)
      data: { ...boleta, planillaId, creadoPor: usuarioId, conceptos: { create: conceptos }, suspensiones: { create: suspensiones } },
    });
  }
  await actualizarTotales(tx, planillaId);
}

/** Recalcula los totales de cada boleta y de la planilla a partir de sus conceptos. */
async function actualizarTotales(tx, planillaId) {
  const trabajadores = await tx.planillaTrabajador.findMany({ where: { planillaId }, include: { conceptos: true } });
  const total = { ingresos: 0, descuentos: 0, aportes: 0 };
  for (const trabajador of trabajadores) {
    const suma = (naturaleza) =>
      redondear(trabajador.conceptos.filter((c) => c.naturaleza === naturaleza).reduce((acum, c) => acum + Number(c.monto), 0));
    const ingresos = suma('INGRESO');
    const descuentos = suma('DESCUENTO');
    const aportes = suma('APORTE');
    await tx.planillaTrabajador.update({
      where: { id: trabajador.id },
      data: { totalIngresos: ingresos, totalDescuentos: descuentos, totalAportesEmpleador: aportes, totalNeto: redondear(ingresos - descuentos) },
    });
    total.ingresos += ingresos;
    total.descuentos += descuentos;
    total.aportes += aportes;
  }
  await tx.planilla.update({
    where: { id: planillaId },
    data: {
      totalIngresos: redondear(total.ingresos),
      totalDescuentos: redondear(total.descuentos),
      totalAportesEmpleador: redondear(total.aportes),
      totalNeto: redondear(total.ingresos - total.descuentos),
    },
  });
}

const listar = async (filtros = {}) => {
  try {
    const where = {};
    if (filtros.empresaId) where.empresaId = Number(filtros.empresaId);
    if (filtros.estadoId) where.estadoId = Number(filtros.estadoId);
    return await prisma.planilla.findMany({
      where,
      include: incluirListado,
      orderBy: [{ fechaInicio: 'desc' }, { id: 'desc' }],
    });
  } catch (err) {
    manejarError(err, 'listar las planillas');
  }
};

/** Representante legal de la empresa (gerente general): quien firma la boleta como empleador. Su firma está en su ficha de Personal. */
const representanteDeEmpresa = async (personalId) =>
  personalId
    ? prisma.personal.findUnique({
        where: { id: Number(personalId) },
        select: { id: true, nombres: true, apellidos: true, urlFirma: true, cargo: { select: { descripcion: true } } },
      })
    : null;

const obtenerPorId = async (id) => {
  try {
    const planilla = await obtenerOFallar(id, incluirDetalle);
    return { ...planilla, representante: await representanteDeEmpresa(planilla.empresa?.representantelegalId) };
  } catch (err) {
    manejarError(err, 'obtener la planilla');
  }
};

/** Crea la planilla en PENDIENTE y calcula las boletas. Si no hay nada que calcular, no se crea nada. */
const generar = async (data) => {
  try {
    const empresaId = Number(data.empresaId);
    if (!empresaId) throw new ValidationError('Seleccione la empresa de la planilla.');
    const descripcion = normalizarTexto(data.descripcion || '');
    if (!descripcion) throw new ValidationError('La descripción de la planilla es obligatoria (ej. "Semana 44 - noviembre 2026").');
    if (descripcion.length > 150) throw new ValidationError('La descripción no puede exceder 150 caracteres.');
    if (!data.fechaInicio) throw new ValidationError('La fecha de inicio del periodo es obligatoria.');
    if (!data.fechaFin) throw new ValidationError('La fecha de fin del periodo es obligatoria.');
    const fechaInicio = aFecha(data.fechaInicio, 'La fecha de inicio del periodo');
    const fechaFin = aFecha(data.fechaFin, 'La fecha de fin del periodo');
    if (fechaFin < fechaInicio) throw new ValidationError('La fecha de fin del periodo no puede ser anterior a la de inicio.');
    const periodicidadDias = data.periodicidadDias ? Number(data.periodicidadDias) : null;
    if (periodicidadDias !== null && !PERIODICIDADES_VALIDAS.includes(periodicidadDias)) {
      throw new ValidationError('La periodicidad debe ser 7, 15 o 30 días, o vacía para una planilla por temporada o faena.');
    }

    // GERENCIAL: planilla de los trabajadores a prueba (tipo de contrato gerencial), sin retenciones ni aportes; la normal es ORDINARIA
    const tipoPlanilla = data.tipoPlanilla === 'GERENCIAL' ? 'GERENCIAL' : 'ORDINARIA';
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { id: true, razonSocial: true, procesaPlanilla: true } });
    if (!empresa) throw new ValidationError('La empresa indicada no existe.');
    if (!empresa.procesaPlanilla) {
      throw new ValidationError(`La empresa ${empresa.razonSocial} no está marcada como "procesa planilla". Actívelo en Empresas, sección Recursos Humanos - Planilla.`);
    }

    const duplicada = await prisma.planilla.findFirst({
      where: { empresaId, periodicidadDias, fechaInicio, fechaFin, tipoPlanilla },
    });
    if (duplicada) {
      throw new ConflictError(`Ya existe la planilla "${duplicada.descripcion}" con el mismo periodo y periodicidad. Regenérela en lugar de crear otra.`);
    }

    const usuarioId = data.creadoPor ? Number(data.creadoPor) : null;
    const id = await prisma.$transaction(
      async (tx) => {
        const boletas = await calcularPlanilla(tx, { empresaId, fechaInicio, fechaFin, periodicidadDias, tipoPlanilla });
        const planilla = await tx.planilla.create({
          data: {
            empresaId, descripcion, periodicidadDias, fechaInicio, fechaFin, tipoPlanilla,
            fechaPago: data.fechaPago ? aFecha(data.fechaPago, 'La fecha de pago') : null,
            estadoId: ESTADO_PLANILLA.PENDIENTE,
            generadaEn: new Date(),
            generadaPor: usuarioId,
            creadoPor: usuarioId,
          },
        });
        await guardarBoletas(tx, planilla.id, boletas, usuarioId);
        return planilla.id;
      },
      { timeout: 120000 },
    );
    return await obtenerOFallar(id, incluirDetalle);
  } catch (err) {
    manejarError(err, 'generar la planilla');
  }
};

const MS_DIA = 24 * 60 * 60 * 1000;

/**
 * Planilla de LIQUIDACIÓN de un trabajador cesado: su sueldo desde la última planilla hasta la fecha de cese más los beneficios truncos
 * (vacaciones, gratificación con su bonificación y CTS). Cada beneficio trunco = lo ya provisionado + la parte del mes que no se provisionó
 * (conceptos *_TRUNCA). Se aprueba como cualquier planilla y entra en el asiento consolidado del mes del cese, donde el gasto se netea contra
 * las provisiones (ver cierrePlanilla.service.js). Requiere el cese registrado en la ficha de Personal.
 */
const generarLiquidacion = async (data) => {
  try {
    const empresaId = Number(data.empresaId);
    const personalId = Number(data.personalId);
    if (!empresaId || !personalId) throw new ValidationError('Seleccione la empresa y el trabajador que se va a liquidar.');
    const personal = await prisma.personal.findFirst({
      where: { id: personalId, empresaId },
      select: { id: true, nombres: true, apellidos: true, cesado: true, fechaCese: true },
    });
    if (!personal) throw new ValidationError('El trabajador indicado no pertenece a la empresa.');
    const nombre = `${personal.apellidos} ${personal.nombres}`.trim();
    if (!personal.cesado || !personal.fechaCese) {
      throw new ValidationError(`${nombre} no tiene registrado su cese: marque "Cesado" y la fecha de cese en su ficha de Personal antes de liquidarlo.`);
    }
    const yaLiquidado = await prisma.planilla.findFirst({
      where: { empresaId, tipoPlanilla: 'LIQUIDACION', trabajadores: { some: { personalId } } },
      select: { descripcion: true },
    });
    if (yaLiquidado) throw new ConflictError(`${nombre} ya tiene la planilla de liquidación "${yaLiquidado.descripcion}". Regenérela en lugar de crear otra.`);

    const cese = new Date(personal.fechaCese);
    const fechaFin = new Date(Date.UTC(cese.getUTCFullYear(), cese.getUTCMonth(), cese.getUTCDate()));
    const inicioMes = new Date(Date.UTC(cese.getUTCFullYear(), cese.getUTCMonth(), 1));
    // La liquidación solo paga beneficios truncos: el sueldo hasta el cese lo paga la planilla ordinaria del periodo (limita los días a la fecha de
    // cese). Por eso no importa si el cese cae en el último día ya pagado. El periodo es del primer día del mes del cese hasta el cese.
    const fechaInicio = inicioMes;

    const usuarioId = data.creadoPor ? Number(data.creadoPor) : null;
    const descripcion = `LIQUIDACION ${nombre}`.slice(0, 150);
    const id = await prisma.$transaction(
      async (tx) => {
        const boletas = await calcularPlanilla(tx, { empresaId, fechaInicio, fechaFin, periodicidadDias: 30, tipoPlanilla: 'LIQUIDACION', soloPersonalId: personalId });
        if (boletas.length === 0) throw new ValidationError(`${nombre} no tiene un contrato de planilla vigente en el periodo de su liquidación (${fechaInicio.toISOString().slice(0, 10)} al ${fechaFin.toISOString().slice(0, 10)}).`);
        const planilla = await tx.planilla.create({
          data: {
            empresaId, descripcion, periodicidadDias: 30, fechaInicio, fechaFin, tipoPlanilla: 'LIQUIDACION',
            fechaPago: data.fechaPago ? aFecha(data.fechaPago, 'La fecha de pago') : null,
            estadoId: ESTADO_PLANILLA.PENDIENTE, generadaEn: new Date(), generadaPor: usuarioId, creadoPor: usuarioId,
          },
        });
        await guardarBoletas(tx, planilla.id, boletas, usuarioId);
        return planilla.id;
      },
      { timeout: 120000 },
    );
    return await obtenerOFallar(id, incluirDetalle);
  } catch (err) {
    manejarError(err, 'generar la planilla de liquidación');
  }
};

/** Borra y recalcula las boletas. Permitido en PENDIENTE y en APROBADO_JEFE_PERSONAL (que vuelve a PENDIENTE). */
const regenerar = async (id, usuarioId = null) => {
  try {
    let planilla = await obtenerOFallar(id);
    if (Number(planilla.estadoId) === ESTADO_PLANILLA.APROBADO_GERENCIA) {
      throw new ConflictError('La planilla ya fue aprobada por gerencia y tiene deudas y asiento contable: no se puede regenerar.');
    }
    // Una liquidación se recalcula solo para su trabajador
    if (planilla.tipoPlanilla === 'LIQUIDACION') {
      const boleta = await prisma.planillaTrabajador.findFirst({ where: { planillaId: id }, select: { personalId: true } });
      planilla = { ...planilla, soloPersonalId: boleta?.personalId };
    }
    await prisma.$transaction(
      async (tx) => {
        const boletas = await calcularPlanilla(tx, planilla);
        await tx.planillaTrabajador.deleteMany({ where: { planillaId: id } });
        await guardarBoletas(tx, id, boletas, usuarioId);
        await tx.planilla.update({
          where: { id },
          data: {
            estadoId: ESTADO_PLANILLA.PENDIENTE,
            generadaEn: new Date(),
            generadaPor: usuarioId,
            // Una planilla regenerada vuelve a pasar por las aprobaciones
            aprobadaJefePersonalPor: null,
            aprobadaJefePersonalEn: null,
            actualizadoPor: usuarioId,
          },
        });
      },
      { timeout: 120000 },
    );
    return await obtenerOFallar(id, incluirDetalle);
  } catch (err) {
    manejarError(err, 'regenerar la planilla');
  }
};

/** Corrige a mano el monto de un concepto de una boleta; queda registrado quién, cuándo y por qué. */
const corregirConcepto = async (conceptoId, data) => {
  try {
    const monto = Number(data.monto);
    if (data.monto === undefined || data.monto === null || data.monto === '' || Number.isNaN(monto) || monto < 0) {
      throw new ValidationError('Ingrese el nuevo monto del concepto (cero o mayor).');
    }
    const motivo = String(data.motivoCorreccion || '').trim();
    if (!motivo) throw new ValidationError('El motivo de la corrección es obligatorio.');
    if (motivo.length > 300) throw new ValidationError('El motivo no puede exceder 300 caracteres.');

    const concepto = await prisma.planillaTrabajadorConcepto.findUnique({
      where: { id: conceptoId },
      include: { planillaTrabajador: { select: { planillaId: true, planilla: { select: { estadoId: true } } } } },
    });
    if (!concepto) throw new NotFoundError('Concepto de la boleta no encontrado');
    if (Number(concepto.planillaTrabajador.planilla.estadoId) !== ESTADO_PLANILLA.PENDIENTE) {
      throw new ConflictError('Solo se pueden corregir conceptos de una planilla PENDIENTE. Regenere la planilla para volver a ese estado.');
    }

    await prisma.$transaction(async (tx) => {
      await tx.planillaTrabajadorConcepto.update({
        where: { id: conceptoId },
        data: {
          monto: redondear(monto),
          // Conserva el monto original del sistema aunque se corrija más de una vez
          montoCalculado: concepto.corregidoManual ? concepto.montoCalculado : concepto.monto,
          corregidoManual: true,
          motivoCorreccion: motivo,
          corregidoPor: data.corregidoPor ? Number(data.corregidoPor) : null,
          corregidoEn: new Date(),
        },
      });
      await actualizarTotales(tx, concepto.planillaTrabajador.planillaId);
    });
    return await obtenerOFallar(concepto.planillaTrabajador.planillaId, incluirDetalle);
  } catch (err) {
    manejarError(err, 'corregir el concepto de la boleta');
  }
};

/**
 * Carga de AJUSTES DE PAGO (uno o masivo desde Excel) en una planilla PENDIENTE. Cada fila: documento del trabajador e importe con signo
 * (+ se pagó de más → concepto AJUSTE_PAGO_DE_MAS; - se pagó de menos → AJUSTE_PAGO_DE_MENOS; 0 quita el ajuste que tuviera). El importe se escribe como corrección manual del concepto
 * (queda registrado quién, cuándo y por qué) y el concepto opuesto del mismo trabajador queda en cero. Todo o nada: si una fila falla no se guarda ninguna.
 * Al regenerar la planilla las correcciones manuales se pierden, por eso se cargan cuando la planilla ya está definitiva.
 *
 * @param {number} planillaId
 * @param {{filas: Array<{documento: string, importe: number, motivo?: string}>, motivo?: string, corregidoPor?: number}} data
 */
const cargarAjustes = async (planillaId, data) => {
  try {
    const filas = Array.isArray(data?.filas) ? data.filas : [];
    if (filas.length === 0) throw new ValidationError('No hay ajustes para cargar: el archivo no tiene filas con importe.');
    const planilla = await obtenerOFallar(planillaId);
    if (Number(planilla.estadoId) !== ESTADO_PLANILLA.PENDIENTE) {
      throw new ConflictError('Los ajustes solo se cargan en una planilla PENDIENTE. Si ya fue aprobada, ábrala de nuevo (reabrir o revertir la aprobación) y vuelva a intentar.');
    }
    // La planilla gerencial usa sus propios conceptos de ajuste (la ordinaria y la gerencial no comparten conceptos)
    const { mas: codigoMas, menos: codigoMenos } = codigosAjustePago(planilla.tipoPlanilla);
    const codigosPlanilla = [codigoMas, codigoMenos];
    const conceptos = await prisma.conceptoPlanilla.findMany({ where: { codigo: { in: codigosPlanilla }, activo: true } });
    const faltantes = codigosPlanilla.filter((codigo) => !conceptos.some((c) => c.codigo === codigo));
    if (faltantes.length > 0) {
      throw new ValidationError(`Faltan los conceptos de ajuste de pago (${faltantes.join(', ')}) o están inactivos. Créelos y actívelos en Conceptos de Planilla y regenere la planilla para que aparezcan en las boletas.`);
    }
    const idMas = conceptos.find((c) => c.codigo === codigoMas).id;
    const idMenos = conceptos.find((c) => c.codigo === codigoMenos).id;

    const boletas = await prisma.planillaTrabajador.findMany({
      where: { planillaId },
      include: { personal: { select: { numeroDocumento: true, nombres: true, apellidos: true } }, conceptos: { where: { conceptoPlanillaId: { in: [idMas, idMenos] } } } },
    });
    const boletaPorDocumento = new Map(boletas.map((b) => [String(b.personal.numeroDocumento).trim(), b]));

    const errores = [];
    const aplicar = new Map();
    filas.forEach((fila, i) => {
      const numeroFila = i + 1;
      const documento = String(fila.documento ?? '').trim();
      const importe = redondear(Number(fila.importe));
      if (!documento) return errores.push(`Fila ${numeroFila}: falta el documento del trabajador.`);
      if (!Number.isFinite(importe)) return errores.push(`Fila ${numeroFila} (${documento}): el importe no es un número.`);
      if (Math.abs(importe) > MAXIMO_AJUSTE_PAGO_PLANILLA) {
        return errores.push(`Fila ${numeroFila} (${documento}): el ajuste de ${importe.toFixed(2)} supera el máximo permitido de ${MAXIMO_AJUSTE_PAGO_PLANILLA.toFixed(2)}.`);
      }
      const boleta = boletaPorDocumento.get(documento);
      if (!boleta) return errores.push(`Fila ${numeroFila}: el documento ${documento} no tiene boleta en esta planilla.`);
      if (aplicar.has(documento)) return errores.push(`Fila ${numeroFila}: el documento ${documento} está repetido en el archivo.`);
      const nombre = `${boleta.personal.apellidos} ${boleta.personal.nombres}`.trim();
      const filaMas = boleta.conceptos.find((c) => String(c.conceptoPlanillaId) === String(idMas));
      const filaMenos = boleta.conceptos.find((c) => String(c.conceptoPlanillaId) === String(idMenos));
      if (!filaMas || !filaMenos) {
        return errores.push(`Fila ${numeroFila}: la boleta de ${nombre} (${documento}) no tiene los conceptos de ajuste. Regenere la planilla para que aparezcan.`);
      }
      aplicar.set(documento, { importe, nombre, filaMas, filaMenos, motivo: String(fila.motivo || data.motivo || '').trim() });
    });
    if (errores.length > 0) {
      throw new ValidationError(`No se cargó ningún ajuste. Corrija el archivo: ${errores.slice(0, 15).join(' ')}${errores.length > 15 ? ` (y ${errores.length - 15} observaciones más)` : ''}`);
    }

    const ahora = new Date();
    const corregidoPor = data.corregidoPor ? Number(data.corregidoPor) : null;
    const resumen = [];
    await prisma.$transaction(async (tx) => {
      for (const [documento, { importe, nombre, filaMas, filaMenos, motivo }] of aplicar) {
        // El signo decide el concepto; el opuesto queda en cero para que no queden los dos al mismo tiempo
        const destinos = [
          [filaMas, importe > 0 ? importe : 0],
          [filaMenos, importe < 0 ? -importe : 0],
        ];
        for (const [fila, monto] of destinos) {
          await tx.planillaTrabajadorConcepto.update({
            where: { id: fila.id },
            data: {
              monto,
              montoCalculado: fila.corregidoManual ? fila.montoCalculado : fila.monto,
              corregidoManual: true,
              motivoCorreccion: (motivo || 'AJUSTE DE PAGO DE PLANILLA').slice(0, 300),
              corregidoPor,
              corregidoEn: ahora,
            },
          });
        }
        resumen.push({ documento, trabajador: nombre, importe, concepto: importe > 0 ? codigoMas : codigoMenos });
      }
      await actualizarTotales(tx, planillaId);
    });
    return { cargados: resumen.length, ajustes: resumen };
  } catch (err) {
    manejarError(err, 'cargar los ajustes de pago de la planilla');
  }
};

const aprobarJefePersonal = async (id, usuarioId) => {
  try {
    if (!usuarioId) throw new ValidationError('No se pudo identificar al usuario que aprueba: su usuario no está asociado a un personal.');
    const planilla = await obtenerOFallar(id);
    if (Number(planilla.estadoId) !== ESTADO_PLANILLA.PENDIENTE) {
      throw new ConflictError('Solo se puede aprobar como jefa de personal una planilla PENDIENTE.');
    }
    await prisma.planilla.update({
      where: { id },
      data: {
        estadoId: ESTADO_PLANILLA.APROBADO_JEFE_PERSONAL,
        aprobadaJefePersonalPor: usuarioId,
        aprobadaJefePersonalEn: new Date(),
        actualizadoPor: usuarioId,
      },
    });
    return await obtenerOFallar(id, incluirDetalle);
  } catch (err) {
    manejarError(err, 'aprobar la planilla como jefa de personal');
  }
};

/** Vuelve a PENDIENTE una planilla aprobada solo por la jefa de personal (sin deudas ni asiento). */
const reabrir = async (id, usuarioId = null) => {
  try {
    const planilla = await obtenerOFallar(id);
    if (Number(planilla.estadoId) === ESTADO_PLANILLA.APROBADO_GERENCIA) {
      throw new ConflictError('La planilla ya fue aprobada por gerencia y tiene deudas y asiento contable: primero deben anularse esos documentos.');
    }
    if (Number(planilla.estadoId) === ESTADO_PLANILLA.PENDIENTE) {
      throw new ConflictError('La planilla ya está PENDIENTE.');
    }
    await prisma.planilla.update({
      where: { id },
      data: { estadoId: ESTADO_PLANILLA.PENDIENTE, aprobadaJefePersonalPor: null, aprobadaJefePersonalEn: null, actualizadoPor: usuarioId },
    });
    return await obtenerOFallar(id, incluirDetalle);
  } catch (err) {
    manejarError(err, 'reabrir la planilla');
  }
};

/**
 * Aprobación del gerente general de UNA PERIODICIDAD (quincena o mes pagado): en una sola transacción crea las deudas con el
 * personal (una por trabajador y tipo de deuda, por el NETO a pagar), el asiento contable de la remuneración y pasa la planilla
 * a APROBADO_GERENCIA. Si algo falla, no queda nada a medias.
 *
 * Asiento: solo los conceptos propios del trabajador (Debe = gasto, Haber = remuneraciones por pagar). Las retenciones de
 * AFP/ONP y 5ta, los aportes del empleador y las provisiones se contabilizan UNA SOLA VEZ en el cierre mensual
 * (cierrePlanilla.service.js), con todas las planillas cuya fecha fin cae en el mes. Ver planillaConceptosMensuales.js.
 */
const aprobarGerencia = async (id, sesionUsuarioId, claveGerente) => {
  try {
    const planilla = await obtenerOFallar(id);
    if (Number(planilla.estadoId) !== ESTADO_PLANILLA.APROBADO_JEFE_PERSONAL) {
      throw new ConflictError('La planilla debe estar aprobada por la jefa de personal antes de la aprobación de gerencia.');
    }
    // La aprobación se firma con la clave del Gerente General de la empresa; el aprobador registrado es él, no quien tiene la sesión abierta
    const gerente = await aprobacionGerenteService.verificarClave(planilla.empresaId, claveGerente);
    const usuarioId = gerente.personalId;

    const trabajadores = await prisma.planillaTrabajador.findMany({
      where: { planillaId: id },
      include: incluirTrabajadoresParaContabilidad,
    });
    if (trabajadores.length === 0) throw new ValidationError('La planilla no tiene boletas. Regenérela antes de aprobarla.');

    const fechaContable = new Date(planilla.fechaFin);
    const periodo = await periodoContableService.obtenerPeriodoPorFecha(planilla.empresaId, fechaContable);
    if (Number(periodo.estadoId) !== ESTADO_PERIODO_CONTABLE.ABIERTO) {
      throw new ValidationError(`El período contable ${periodo.nombrePeriodo} no está abierto: no se pueden crear las deudas con el personal de la planilla.`);
    }

    // Criterio de la contadora: la planilla NO genera asiento al aprobarse. Todo (sueldos, liquidaciones, retenciones, aportes) se asienta
    // en UN SOLO asiento consolidado al cerrar el mes (cierrePlanilla.service.js). Aquí solo se valida que todos los conceptos tengan sus
    // cuentas, para que el error aparezca ahora y no recién al cerrar el mes, y se crean las deudas con el personal para que Caja pueda pagar.
    // La planilla GERENCIAL no entra al asiento del cierre mensual (cierrePlanilla.service.js la excluye) y su deuda se paga directamente a la cuenta del tipo de deuda
    // (SUELDOS EXTRAORDINARIOS, 621104), por eso sus conceptos no llevan cuentas del Debe y del Haber y no se exigen aquí.
    if (planilla.tipoPlanilla !== 'GERENCIAL') {
      const { sinCuentas } = acumularLineas(trabajadores, () => true);
      if (sinCuentas.size > 0) {
        throw new ValidationError(
          `Faltan las cuentas del Debe y del Haber para: ${[...sinCuentas].join(', ')}. Cree el concepto con sus cuentas en Conceptos de Planilla y regenere la planilla.`,
        );
      }
    }

    const moneda = await prisma.moneda.findFirst({ where: { codigoSunat: 'PEN' } });
    if (!moneda) throw new ValidationError('No se encontró la moneda PEN (soles).');
    const fechaVencimiento = planilla.fechaPago ? new Date(planilla.fechaPago) : fechaContable;

    await prisma.$transaction(
      async (tx) => {
        // 1. Deudas con el personal: por trabajador y tipo de deuda, ingresos menos descuentos del mismo tipo
        const deudasCreadas = [];
        for (const trabajador of trabajadores) {
          const porTipo = agruparConceptosEnDeudas(trabajador);
          for (const [tipoDeudaId, grupo] of porTipo) {
            if (grupo.centimos === 0) continue;
            const monto = grupo.centimos / 100;
            const deuda = await tx.deudaConPersonal.create({
              data: {
                empresaId: planilla.empresaId,
                personalId: trabajador.personalId,
                tipoDeudaId,
                moduloOrigenId: MODULO_RECURSOS_HUMANOS_ID,
                origenId: planilla.id,
                fecha: fechaContable,
                fechaVencimiento,
                numeroDocumento: `PLN-${planilla.id}`,
                montoPagadoAnterior: 0,
                montoOriginal: monto,
                montoPagado: 0,
                saldoPendiente: monto,
                monedaId: moneda.id,
                estadoId: ESTADO_DEUDA_PERSONAL_PENDIENTE,
                // La planilla gerencial genera deudas gerenciales: su asiento nace al pagar (DEBE gasto del tipo de deuda / HABER banco), en el libro gerencial
                esGerencial: planilla.tipoPlanilla === 'GERENCIAL',
                esSaldoInicial: false,
                fechaContable,
                periodoContableId: periodo.id,
                observaciones: planilla.descripcion,
                creadoPor: usuarioId,
              },
            });
            deudasCreadas.push(deuda.id);
            await tx.planillaTrabajadorConcepto.updateMany({
              where: { id: { in: grupo.filas.map((f) => f.id) } },
              data: { deudaConPersonalId: deuda.id },
            });
          }
        }

        // 2. Sin asiento: se contabiliza en el cierre mensual (un solo asiento consolidado)

        // Liquidación: la liquidación ya incluye lo provisionado, así que las deudas iniciales de CTS y vacaciones del trabajador se canjean
        // por la nueva deuda; si no, Caja vería (y podría pagar) dos veces el mismo beneficio.
        if (planilla.tipoPlanilla === 'LIQUIDACION') {
          for (const trabajador of trabajadores) {
            await provisionBeneficioService.canjearDeudasInicialesPorLiquidacion(tx, { personalId: trabajador.personalId, planillaId: planilla.id }, usuarioId);
            // El descuento del saldo de préstamos al personal cancela sus cuotas
            const descuentoPrestamo = trabajador.conceptos.find((c) => c.conceptoPlanilla?.codigo === 'PRESTAMO_PERSONAL_LIQUIDACION');
            if (descuentoPrestamo) {
              await aplicarDescuentoLiquidacion(tx, { personalId: trabajador.personalId, planillaId: planilla.id, monto: Number(descuentoPrestamo.monto), fecha: planilla.fechaFin }, usuarioId);
            }
          }
        }

        // 3. La planilla queda aprobada por gerencia
        await tx.planilla.update({
          where: { id },
          data: {
            estadoId: ESTADO_PLANILLA.APROBADO_GERENCIA,
            aprobadaGerentePor: usuarioId,
            aprobadaGerenteEn: new Date(),
            actualizadoPor: usuarioId,
          },
        });
      },
      { timeout: 120000 },
    );
    return await obtenerOFallar(id, incluirDetalle);
  } catch (err) {
    manejarError(err, 'aprobar la planilla como gerencia');
  }
};

/**
 * Revierte la aprobación de gerencia: elimina las deudas con el personal y el asiento contable que creó la planilla y la
 * deja APROBADA POR LA JEFA DE PERSONAL. Solo es posible si ninguna deuda tiene pagos y el asiento sigue PENDIENTE
 * (no aprobado) en un período contable abierto; si no, el mensaje dice qué hay que deshacer primero.
 */
const revertirAprobacionGerencia = async (id, usuarioId = null) => {
  try {
    const planilla = await obtenerOFallar(id);
    if (Number(planilla.estadoId) !== ESTADO_PLANILLA.APROBADO_GERENCIA) {
      throw new ConflictError('Solo se puede revertir una planilla APROBADA POR GERENCIA.');
    }
    // Una planilla cubierta por un cierre mensual no se puede deshacer sin antes revertir el cierre (sus retenciones y aportes ya se contabilizaron)
    if (planilla.cierrePlanillaId) {
      const cierre = await prisma.cierrePlanilla.findUnique({ where: { id: planilla.cierrePlanillaId }, select: { anio: true, mes: true } });
      throw new ConflictError(
        `No se puede revertir: la planilla pertenece al cierre mensual ${String(cierre?.mes).padStart(2, '0')}/${cierre?.anio}. Revierta primero ese cierre en Cierre mensual de planillas.`,
      );
    }

    const filas = await prisma.planillaTrabajadorConcepto.findMany({
      where: { planillaTrabajador: { planillaId: id }, deudaConPersonalId: { not: null } },
      select: { deudaConPersonalId: true },
    });
    const deudaIds = [...new Set(filas.map((f) => Number(f.deudaConPersonalId)))];
    const deudas = await prisma.deudaConPersonal.findMany({
      where: { id: { in: deudaIds } },
      include: { personal: { select: { nombres: true, apellidos: true } }, _count: { select: { pagos: true } } },
    });
    const conPagos = deudas.filter((d) => Number(d.montoPagado) > 0 || d._count.pagos > 0);
    if (conPagos.length > 0) {
      throw new ConflictError(
        `No se puede revertir: ya se pagó ${conPagos.length} deuda(s) generada(s) por la planilla (${conPagos
          .slice(0, 5)
          .map((d) => `${d.personal.apellidos} ${d.personal.nombres}`)
          .join(', ')}${conPagos.length > 5 ? '...' : ''}). Revierta primero esos pagos.`,
      );
    }

    const submodulo = await prisma.submoduloSistema.findFirst({ where: { nombreModeloOrigen: MODELO_ORIGEN_PLANILLA, activo: true } });
    const asientos = submodulo
      ? await prisma.asientoContable.findMany({
          where: { submoduloOrigenId: submodulo.id, procesoOrigenId: id },
          include: { periodoContable: { select: { estadoId: true, nombrePeriodo: true } } },
        })
      : [];
    const asientoAprobado = asientos.find((a) => Number(a.estadoId) !== ESTADO_ASIENTO_CONTABLE.PENDIENTE);
    if (asientoAprobado) {
      throw new ConflictError(`No se puede revertir: el asiento ${asientoAprobado.numeroAsiento} de la planilla ya no está PENDIENTE. Anúlelo primero en Contabilidad.`);
    }
    const periodoCerrado = asientos.find((a) => Number(a.periodoContable.estadoId) !== ESTADO_PERIODO_CONTABLE.ABIERTO);
    if (periodoCerrado) {
      throw new ConflictError(`No se puede revertir: el período contable ${periodoCerrado.periodoContable.nombrePeriodo} del asiento no está abierto.`);
    }

    await prisma.$transaction(
      async (tx) => {
        await tx.planillaTrabajadorConcepto.updateMany({
          where: { planillaTrabajador: { planillaId: id }, deudaConPersonalId: { not: null } },
          data: { deudaConPersonalId: null },
        });
        const asientoIds = asientos.map((a) => a.id);
        await tx.detalleAsientoContable.deleteMany({ where: { asientoContableId: { in: asientoIds } } });
        await tx.asientoContable.deleteMany({ where: { id: { in: asientoIds } } });
        await tx.deudaConPersonal.deleteMany({ where: { id: { in: deudaIds } } });
        // Una liquidación había canjeado las deudas iniciales de CTS y vacaciones del trabajador: vuelven a su saldo
        if (planilla.tipoPlanilla === 'LIQUIDACION') await provisionBeneficioService.restaurarDeudasInicialesDeLiquidacion(tx, id, usuarioId);
        await tx.planilla.update({
          where: { id },
          data: {
            estadoId: ESTADO_PLANILLA.APROBADO_JEFE_PERSONAL,
            aprobadaGerentePor: null,
            aprobadaGerenteEn: null,
            actualizadoPor: usuarioId,
          },
        });
      },
      { timeout: 60000 },
    );
    return await obtenerOFallar(id, incluirDetalle);
  } catch (err) {
    manejarError(err, 'revertir la aprobación de la planilla');
  }
};

// Tipos de documento de SUNAT (TiposDocIdentidad.codSunat) → código de AFPnet
const TIPO_DOCUMENTO_AFPNET = { 1: 0, 4: 1, 7: 4 };

const indiceDia = (fecha) => Math.floor(new Date(fecha).getTime() / (24 * 60 * 60 * 1000));

/**
 * Filas del archivo "Declarar aportes" de AFPnet (17 columnas del modelo oficial, sin las filas de instrucciones).
 * AFPnet se declara UNA vez al mes (hasta el 5.º día del mes siguiente) aunque la planilla sea semanal o quincenal:
 * se consolidan todas las planillas de la empresa cuyo periodo termina en el mes y se suma la remuneración asegurable
 * por trabajador y tipo de trabajo (N normal, P pesquero). La ONP y las locaciones no van en este archivo.
 * La AFP se deja en blanco: AFPnet la deduce del CUSPP.
 */
/**
 * Planillas de una empresa que terminan en el mes: los archivos de AFPnet y PLAME son mensuales aunque la planilla
 * sea semanal o quincenal. Todas deben estar aprobadas por gerencia para no declarar un mes incompleto.
 */
const planillasAprobadasDelMes = async (empresaId, anio, mes, archivo) => {
  empresaId = Number(empresaId);
  anio = Number(anio);
  mes = Number(mes);
  if (!empresaId) throw new ValidationError(`Seleccione la empresa del archivo de ${archivo}.`);
  if (!Number.isInteger(anio) || !Number.isInteger(mes) || mes < 1 || mes > 12) {
    throw new ValidationError(`Indique un año y un mes válidos para el archivo de ${archivo}.`);
  }
  const inicioMes = new Date(Date.UTC(anio, mes - 1, 1));
  const finMes = new Date(Date.UTC(anio, mes, 0));
  const planillas = await prisma.planilla.findMany({
    // La planilla gerencial no se declara (PLAME/AFPnet): no entra en estos archivos ni exige su aprobación
    where: { empresaId, tipoPlanilla: { not: 'GERENCIAL' }, fechaFin: { gte: inicioMes, lt: new Date(Date.UTC(anio, mes, 1)) } },
    select: { id: true, descripcion: true, estadoId: true },
  });
  if (planillas.length === 0) throw new ValidationError(`La empresa no tiene planillas que terminen en ${String(mes).padStart(2, '0')}/${anio}.`);
  const sinAprobar = planillas.filter((p) => Number(p.estadoId) !== ESTADO_PLANILLA.APROBADO_GERENCIA);
  if (sinAprobar.length > 0) {
    throw new ConflictError(
      `Hay planillas del mes sin aprobar por gerencia: ${sinAprobar.map((p) => p.descripcion).join(', ')}. Apruébelas antes de generar el archivo de ${archivo}.`,
    );
  }
  return { empresaId, anio, mes, inicioMes, finMes, planillas };
};

const obtenerDatosAfpnet = async (empresaIdParam, anioParam, mesParam) => {
  try {
    const { empresaId, anio, mes, inicioMes, finMes, planillas } = await planillasAprobadasDelMes(empresaIdParam, anioParam, mesParam, 'AFPnet');

    const trabajadores = await prisma.planillaTrabajador.findMany({
      where: { planillaId: { in: planillas.map((p) => p.id) }, contratoPersonal: { esLocacionServicios: false } },
      include: {
        personal: {
          select: {
            id: true, nombres: true, apellidos: true, apellidoPaterno: true, apellidoMaterno: true, numeroDocumento: true, cuspp: true,
            fechaIngreso: true, fechaCese: true,
            tipoDocIdentidad: { select: { codSunat: true, nombre: true } },
            entidadPension: { select: { esOnp: true } },
          },
        },
        conceptos: { include: { conceptoPlanilla: { select: { afectaAfpOnp: true } } } },
      },
    });

    const agrupado = new Map();
    const sinCuspp = new Set();
    for (const t of trabajadores) {
      if (!t.personal.entidadPension || t.personal.entidadPension.esOnp) continue;
      if (!t.personal.cuspp) {
        sinCuspp.add(`${t.personal.apellidos} ${t.personal.nombres}`);
        continue;
      }
      const tipoTrabajo = t.esPescador ? 'P' : 'N';
      const clave = `${t.personalId}-${tipoTrabajo}`;
      const remuneracion = t.conceptos
        .filter((c) => c.naturaleza === 'INGRESO' && c.conceptoPlanilla.afectaAfpOnp)
        .reduce((suma, c) => suma + Number(c.monto), 0);
      const fila = agrupado.get(clave) || { personal: t.personal, tipoTrabajo, remuneracion: 0 };
      fila.remuneracion += remuneracion;
      agrupado.set(clave, fila);
    }
    if (sinCuspp.size > 0) {
      throw new ValidationError(`Faltan el CUSPP de: ${[...sinCuspp].join(', ')}. Regístrelo en Personal, datos laborales y de planilla.`);
    }

    const inicio = indiceDia(inicioMes);
    const fin = indiceDia(finMes);
    const enPeriodo = (fecha) => Boolean(fecha) && indiceDia(fecha) >= inicio && indiceDia(fecha) <= fin;

    const filas = [...agrupado.values()]
      .sort((a, b) => a.personal.apellidos.localeCompare(b.personal.apellidos))
      .map(({ personal, tipoTrabajo, remuneracion }, indice) => {
        const codigoSunat = Number(personal.tipoDocIdentidad?.codSunat);
        if (!(codigoSunat in TIPO_DOCUMENTO_AFPNET)) {
          throw new ValidationError(
            `El tipo de documento ${personal.tipoDocIdentidad?.nombre || 'sin tipo'} de ${personal.apellidos} ${personal.nombres} no tiene equivalencia en AFPnet (se admiten DNI, carnet de extranjería y pasaporte).`,
          );
        }
        // Registros anteriores a los apellidos separados: se parte en el primer espacio
        const [paterno, ...resto] = personal.apellidos.trim().split(/\s+/);
        return {
          secuencia: indice + 1,
          cuspp: personal.cuspp,
          tipoDocumento: TIPO_DOCUMENTO_AFPNET[codigoSunat],
          numeroDocumento: personal.numeroDocumento,
          apellidoPaterno: personal.apellidoPaterno || paterno,
          apellidoMaterno: personal.apellidoMaterno ?? resto.join(' '),
          nombres: personal.nombres,
          // N = pago posterior al cese: el trabajador cesó antes de que empezara el mes declarado
          relacionLaboral: personal.fechaCese && indiceDia(personal.fechaCese) < inicio ? 'N' : 'S',
          inicioRelacionLaboral: enPeriodo(personal.fechaIngreso) ? 'S' : 'N',
          ceseRelacionLaboral: enPeriodo(personal.fechaCese) ? 'S' : 'N',
          excepcionAportar: '',
          remuneracionAsegurable: Math.round((remuneracion + Number.EPSILON) * 100) / 100,
          aporteVoluntarioConFinPrevisional: 0,
          aporteVoluntarioSinFinPrevisional: 0,
          aporteVoluntarioEmpleador: 0,
          tipoTrabajo,
          afp: '',
        };
      });
    if (filas.length === 0) throw new ValidationError('Las planillas del mes no tienen trabajadores afiliados a una AFP para declarar en AFPnet.');

    return { periodo: { empresaId, anio, mes, planillas: planillas.map((p) => p.descripcion) }, filas };
  } catch (err) {
    manejarError(err, 'preparar el archivo de AFPnet');
  }
};

// Tabla 3 de PLAME: tipos de documento admitidos en los archivos de importación (Anexo 3, estructura 18)
const TIPOS_DOCUMENTO_PLAME = ['01', '04', '07', '09', '22', '23', '24', '26'];

// Totales de la tabla 22 que PLAME calcula solo: el Anexo 3 prohíbe incluirlos en el .rem
const CODIGOS_PLAME_PROHIBIDOS = ['0100', '0200', '0300', '0400', '0500', '0600', '0603', '0604', '0607', '0610', '0612', '0616', '0800', '0802', '0804', '0806', '0808'];

/**
 * Líneas del archivo PLAME de remuneraciones (.rem, estructura 18 del Anexo 3): por trabajador y concepto de la
 * tabla 22, con el monto devengado y el pagado/descontado del mes. Consolida todas las planillas del mes.
 * Solo van ingresos y descuentos; los aportes del empleador y las provisiones los calcula PLAME o no se declaran.
 * Las locaciones de servicio (4ta categoría) no van en este archivo.
 */
const obtenerDatosPlame = async (empresaIdParam, anioParam, mesParam) => {
  try {
    const { empresaId, anio, mes, planillas } = await planillasAprobadasDelMes(empresaIdParam, anioParam, mesParam, 'PLAME');
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { ruc: true, razonSocial: true } });
    if (!empresa?.ruc) throw new ValidationError('La empresa no tiene RUC registrado; el nombre del archivo de PLAME lo necesita.');

    const trabajadores = await prisma.planillaTrabajador.findMany({
      where: { planillaId: { in: planillas.map((p) => p.id) }, contratoPersonal: { esLocacionServicios: false } },
      include: {
        personal: {
          select: { nombres: true, apellidos: true, numeroDocumento: true, tipoDocIdentidad: { select: { codSunat: true, nombre: true } } },
        },
        conceptos: { include: { conceptoPlanilla: { select: { codigo: true, descripcion: true, codigoPlame: true } } } },
      },
    });

    const acumulado = new Map();
    const sinCodigo = new Set();
    for (const t of trabajadores) {
      const tipoDocumento = String(t.personal.tipoDocIdentidad?.codSunat ?? '').padStart(2, '0');
      if (!TIPOS_DOCUMENTO_PLAME.includes(tipoDocumento)) {
        throw new ValidationError(
          `El tipo de documento ${t.personal.tipoDocIdentidad?.nombre || 'sin tipo'} de ${t.personal.apellidos} ${t.personal.nombres} no es admitido por PLAME (01, 04, 07, 09, 22, 23, 24 y 26).`,
        );
      }
      for (const c of t.conceptos) {
        if (c.naturaleza !== 'INGRESO' && c.naturaleza !== 'DESCUENTO') continue;
        if (Number(c.monto) === 0) continue;
        // El ajuste de pago corrige lo pagado, no la remuneración: PLAME declara lo calculado
        if (CODIGOS_AJUSTE_PAGO.includes(c.conceptoPlanilla.codigo)) continue;
        const codigo = String(c.conceptoPlanilla.codigoPlame || '').trim().padStart(4, '0');
        if (!c.conceptoPlanilla.codigoPlame) {
          sinCodigo.add(`${c.conceptoPlanilla.codigo} - ${c.conceptoPlanilla.descripcion}`);
          continue;
        }
        // Códigos que PLAME calcula por su cuenta (p. ej. 0607 SNP/ONP): el concepto es correcto en la planilla, pero no se declara
        if (CODIGOS_PLAME_PROHIBIDOS.includes(codigo)) continue;
        const clave = `${t.personalId}-${codigo}`;
        const fila = acumulado.get(clave) || { tipoDocumento, numeroDocumento: t.personal.numeroDocumento, codigo, monto: 0, apellidos: t.personal.apellidos };
        fila.monto += Number(c.monto);
        acumulado.set(clave, fila);
      }
    }
    if (sinCodigo.size > 0) {
      throw new ValidationError(`Estos conceptos no tienen código de la tabla 22 de SUNAT: ${[...sinCodigo].join('; ')}. Regístrelo en Conceptos de Planilla.`);
    }
    if (acumulado.size === 0) throw new ValidationError('Las planillas del mes no tienen ingresos ni descuentos para declarar en PLAME.');

    const importe = (valor) => (Math.round((valor + Number.EPSILON) * 100) / 100).toFixed(2);
    // Una línea por trabajador y concepto: tipo|documento|concepto|devengado|pagado|  (campos separados por "|")
    const lineas = [...acumulado.values()]
      .sort((a, b) => a.apellidos.localeCompare(b.apellidos) || a.codigo.localeCompare(b.codigo))
      .map((f) => `${f.tipoDocumento}|${f.numeroDocumento}|${f.codigo}|${importe(f.monto)}|${importe(f.monto)}|`);
    return {
      periodo: { empresaId, anio, mes, planillas: planillas.map((p) => p.descripcion) },
      nombreArchivo: `0601${anio}${String(mes).padStart(2, '0')}${empresa.ruc}.rem`,
      lineas,
    };
  } catch (err) {
    manejarError(err, 'preparar el archivo de PLAME');
  }
};

/** Solo se elimina una planilla PENDIENTE (sin deudas ni asientos). */
const eliminar = async (id) => {
  try {
    const planilla = await obtenerOFallar(id);
    if (Number(planilla.estadoId) !== ESTADO_PLANILLA.PENDIENTE) {
      throw new ConflictError('Solo se puede eliminar una planilla PENDIENTE. Reábrala primero si está aprobada por la jefa de personal.');
    }
    await prisma.planilla.delete({ where: { id } });
    return true;
  } catch (err) {
    manejarError(err, 'eliminar la planilla');
  }
};

/**
 * Boleta mensual de un trabajador (formato R08 de PLAME, que es mensual): consolida todas las boletas del mes de la empresa,
 * por ejemplo las dos quincenas. Suma conceptos, totales y días; el periodo del mes se toma por la fecha fin de cada planilla,
 * igual que el historial de quinta categoría. Si el mes tiene una sola planilla, es esa misma boleta.
 */
const boletaMensual = async ({ empresaId, personalId, anio, mes }) => {
  try {
    const empresa = Number(empresaId);
    const personal = Number(personalId);
    const a = Number(anio);
    const m = Number(mes);
    if (!empresa || !personal || !a || !m || m < 1 || m > 12) {
      throw new ValidationError('Indique empresa, trabajador, año y mes (1 a 12) para armar la boleta mensual.');
    }
    const boletas = await prisma.planillaTrabajador.findMany({
      where: {
        personalId: personal,
        planilla: { empresaId: empresa, fechaFin: { gte: new Date(Date.UTC(a, m - 1, 1)), lt: new Date(Date.UTC(a, m, 1)) } },
      },
      include: {
        planilla: { include: { empresa: { select: { id: true, razonSocial: true, ruc: true, logo: true, direccion: true, telefono: true, representantelegalId: true } } } },
        personal: {
          select: {
            id: true, nombres: true, apellidos: true, numeroDocumento: true, fechaIngreso: true, cuspp: true,
            cargo: { select: { descripcion: true } },
            entidadPension: { select: { descripcion: true } },
          },
        },
        conceptos: { include: { conceptoPlanilla: { select: { codigo: true, visibleEnBoleta: true, codigoPlame: true, orden: true } } } },
        suspensiones: { include: { tipoSuspensionLaboral: { select: { codigoPlame: true, descripcion: true } } }, orderBy: { fechaInicio: 'asc' } },
        contratoPersonal: { select: { remuneracionBasica: true, esJornal: true } },
      },
      orderBy: { id: 'asc' },
    });
    if (boletas.length === 0) {
      throw new NotFoundError(`El trabajador no tiene boletas de planilla en ${String(m).padStart(2, '0')}/${a} para esa empresa.`);
    }

    const suma = (campo) => boletas.reduce((total, b) => total + Number(b[campo] || 0), 0);
    const porConcepto = new Map();
    for (const boleta of boletas) {
      for (const c of boleta.conceptos) {
        const clave = `${c.conceptoPlanillaId}|${c.naturaleza}`;
        const actual = porConcepto.get(clave);
        if (actual) actual.monto = Number(actual.monto) + Number(c.monto);
        else porConcepto.set(clave, { ...c, monto: Number(c.monto) });
      }
    }
    // DÍAS REALES. El importe de cada quincena es fijo (media remuneración sobre 30 días), pero la boleta del mes muestra los días del calendario:
    // la 1ra quincena de enero son 15 días y la 2da (16 al 31) son 16, o sea 31 en el mes. Una boleta cuyo periodo el trabajador cubrió completo
    // cuenta los días calendario de su periodo; si ingresó o cesó a mitad del periodo se respeta lo que cubrió su contrato.
    const MS_DIA = 24 * 60 * 60 * 1000;
    const diasCubiertosReales = (b) => {
      const periodicidad = Number(b.planilla.periodicidadDias || 0);
      const nominales = Number(b.diasTrabajados) + Number(b.diasNoLaborados || 0) + Number(b.diasSubsidiados || 0);
      const calendario = Math.round((new Date(b.planilla.fechaFin).getTime() - new Date(b.planilla.fechaInicio).getTime()) / MS_DIA) + 1;
      return periodicidad > 0 && nominales >= periodicidad ? calendario : nominales;
    };
    const diasTrabajadosReales = boletas.reduce(
      (total, b) => total + Math.max(0, diasCubiertosReales(b) - Number(b.diasNoLaborados || 0) - Number(b.diasSubsidiados || 0)),
      0,
    );
    // VACACIONES EN EL MES (formato R08): la remuneración vacacional vale los días reales de descanso (días × sueldo / 30) y el básico es lo que falta
    // para completar el sueldo del mes, así que básico + vacacional = sueldo del contrato aunque cada quincena se haya pagado fija. Solo cuando el mes
    // se cubrió completo con un mismo contrato mensual; en cualquier otro caso se muestra lo pagado tal cual.
    const CODIGO_PLAME_BASICO = '0121';
    const CODIGO_PLAME_VACACIONAL = '0118';
    let ajusteBasico = 0;
    const mismoContrato = boletas.every((b) => String(b.contratoPersonalId) === String(boletas[0].contratoPersonalId));
    const mesCompleto = boletas.every((b) => diasCubiertosReales(b) >= Number(b.planilla.periodicidadDias || 0) && Number(b.planilla.periodicidadDias || 0) > 0);
    const contrato = boletas[0].contratoPersonal;
    const conceptoBasico = [...porConcepto.values()].find((c) => c.naturaleza === 'INGRESO' && c.conceptoPlanilla?.codigoPlame === CODIGO_PLAME_BASICO);
    const conceptoVacacional = [...porConcepto.values()].find((c) => c.naturaleza === 'INGRESO' && c.conceptoPlanilla?.codigoPlame === CODIGO_PLAME_VACACIONAL);
    // El ajuste por días reales de vacaciones (negativo, de la última quincena) no se muestra como línea aparte: en la boleta del mes forma parte del básico.
    // Los totales no cambian porque ya lo incluyen.
    const [claveAjuste, conceptoAjuste] = [...porConcepto.entries()].find(([, c]) => c.conceptoPlanilla?.codigo === 'AJUSTE_VACACIONES_DIAS') || [];
    if (conceptoAjuste && conceptoBasico) {
      conceptoBasico.monto = Math.round((Number(conceptoBasico.monto) + Number(conceptoAjuste.monto)) * 100) / 100;
      porConcepto.delete(claveAjuste);
    }
    if (conceptoVacacional && Number(conceptoVacacional.monto) > 0 && mismoContrato && mesCompleto && contrato && !contrato.esJornal) {
      const sueldoMes = Number(contrato.remuneracionBasica);
      const basicoAjustado = Math.max(0, Math.round((sueldoMes - Number(conceptoVacacional.monto)) * 100) / 100);
      if (conceptoBasico) {
        ajusteBasico = Math.round((basicoAjustado - Number(conceptoBasico.monto)) * 100) / 100;
        conceptoBasico.monto = basicoAjustado;
      } else {
        ajusteBasico = 0;
      }
    }
    const horas = boletas.map((b) => b.horasJornada);
    const fechas = boletas.map((b) => b.planilla);
    return {
      planilla: {
        empresa: boletas[0].planilla.empresa,
        representante: await representanteDeEmpresa(boletas[0].planilla.empresa?.representantelegalId),
        descripcion: `Boleta mensual ${String(m).padStart(2, '0')}/${a}${boletas.length > 1 ? ` (${boletas.length} planillas)` : ''}`,
        fechaInicio: new Date(Math.min(...fechas.map((p) => new Date(p.fechaInicio).getTime()))),
        fechaFin: new Date(Math.max(...fechas.map((p) => new Date(p.fechaFin).getTime()))),
      },
      trabajador: {
        ...boletas[0],
        // La boleta mensual no es de una sola planilla: no hereda id ni relación de planilla
        id: undefined,
        planillaId: undefined,
        planilla: undefined,
        diasTrabajados: diasTrabajadosReales,
        diasMes: boletas.map((b) => b.diasMes).find((d) => d) || null,
        diasNoLaborados: suma('diasNoLaborados'),
        diasSubsidiados: suma('diasSubsidiados'),
        // Las horas solo se suman si todas las boletas las tienen (periodos mensuales); en quincenas no se calculan
        horasJornada: horas.every((h) => h !== null && h !== undefined) ? horas.reduce((t, h) => t + Number(h), 0) : null,
        remuneracionBasica: suma('remuneracionBasica'),
        totalIngresos: suma('totalIngresos') + ajusteBasico,
        totalDescuentos: suma('totalDescuentos'),
        totalAportesEmpleador: suma('totalAportesEmpleador'),
        totalNeto: suma('totalNeto') + ajusteBasico,
        conceptos: [...porConcepto.values()].sort((x, y) => Number(x.conceptoPlanilla?.orden || 0) - Number(y.conceptoPlanilla?.orden || 0)),
        suspensiones: boletas.flatMap((b) => b.suspensiones),
      },
    };
  } catch (err) {
    manejarError(err, 'armar la boleta mensual');
  }
};

export default {
  boletaMensual, listar, obtenerPorId, generar, generarLiquidacion, regenerar, corregirConcepto, cargarAjustes, aprobarJefePersonal, reabrir, aprobarGerencia,
  revertirAprobacionGerencia, obtenerDatosAfpnet, obtenerDatosPlame, eliminar,
};
