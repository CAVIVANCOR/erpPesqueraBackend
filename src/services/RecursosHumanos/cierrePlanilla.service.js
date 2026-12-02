import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';
import { TIPO_LIBRO } from '../../utils/tiposLibroContable.js';
import { ESTADO_PERIODO_CONTABLE, ESTADO_ASIENTO_CONTABLE } from '../../utils/estados.constants.js';
import {
  ESTADO_PLANILLA,
  ESTADO_DEUDA_TRIBUTARIA_PENDIENTE,
  MODULO_RECURSOS_HUMANOS_ID,
  MODELO_ORIGEN_PLANILLA,
} from '../../utils/planilla.constants.js';
import periodoContableService from '../Contabilidad/periodoContable.service.js';
import cronogramaVencimientoService from './cronogramaVencimiento.service.js';
import { acumularLineas, esConceptoMensual, incluirTrabajadoresParaContabilidad } from './planilla/planillaConceptosMensuales.js';

/**
 * Servicio del CIERRE MENSUAL DE PLANILLAS.
 *
 * Las planillas se pagan por periodicidad (quincena o mes), pero las retenciones de AFP/ONP y renta de 5ta, los aportes del
 * empleador (EsSalud) y las provisiones (CTS, gratificación, vacaciones) se contabilizan UNA SOLA VEZ al mes, consolidando todas
 * las planillas APROBADAS POR GERENCIA cuya FECHA FIN cae en el mes (mismo criterio que PLAME y AFPnet).
 *
 * El cierre, en una sola transacción:
 *  1. Crea el asiento consolidado del mes (fecha = último día del mes).
 *  2. Crea una deuda tributaria por cada retención o aporte (AFP Prima, ONP, EsSalud, 5ta...), que se paga desde Tesorería
 *     Pendientes → Deudas tributarias. El tipo de deuda se reconoce por la cuenta que se acredita (TipoDeudaTributaria.cuentaContableId),
 *     igual que en el pago, para que el pago cancele exactamente esa cuenta. Las provisiones van solo al asiento (sin deuda).
 *  3. Marca las planillas con el cierre (cierrePlanillaId): ya no se pueden revertir sin revertir antes el cierre.
 *
 * Reversión: elimina las deudas tributarias y el asiento y libera las planillas. Solo si las deudas no tienen pagos y el asiento
 * sigue PENDIENTE en un período contable abierto.
 */

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  throw new DatabaseError(`Error al ${contexto}: ${err.message}`);
};

const nombreMes = (mes) => String(mes).padStart(2, '0');

/** Rango UTC del mes: [primer día, primer día del mes siguiente). Las fechas de planilla se guardan a medianoche UTC. */
const rangoMes = (anio, mes) => ({ desde: new Date(Date.UTC(anio, mes - 1, 1)), hasta: new Date(Date.UTC(anio, mes, 1)) });
const ultimoDiaMes = (anio, mes) => new Date(Date.UTC(anio, mes, 0));

const validarMes = ({ empresaId, anio, mes }) => {
  if (!empresaId) throw new ValidationError('Indique la empresa del cierre mensual.');
  if (!Number.isInteger(anio) || anio < 2000 || anio > 2100) throw new ValidationError(`El año ${anio} no es válido.`);
  if (!Number.isInteger(mes) || mes < 1 || mes > 12) throw new ValidationError(`El mes ${mes} no es válido (1 a 12).`);
};

/**
 * Carga lo necesario del mes: planillas (cuya fecha fin cae en el mes), sus trabajadores con los conceptos y las líneas del asiento.
 * Es la base común de la vista previa y de la contabilización.
 */
const cargarMes = async ({ empresaId, anio, mes }) => {
  const { desde, hasta } = rangoMes(anio, mes);
  const planillas = await prisma.planilla.findMany({
    where: { empresaId, fechaFin: { gte: desde, lt: hasta } },
    select: { id: true, descripcion: true, estadoId: true, fechaFin: true, cierrePlanillaId: true },
    orderBy: { fechaFin: 'asc' },
  });
  const aprobadas = planillas.filter((p) => Number(p.estadoId) === ESTADO_PLANILLA.APROBADO_GERENCIA);
  const trabajadores = aprobadas.length
    ? await prisma.planillaTrabajador.findMany({
        where: { planillaId: { in: aprobadas.map((p) => p.id) } },
        include: incluirTrabajadoresParaContabilidad,
      })
    : [];
  const acumulado = acumularLineas(trabajadores, (fila) => esConceptoMensual(fila.conceptoPlanilla));
  return { planillas, aprobadas, trabajadores, ...acumulado };
};

/** Tipos de deuda tributaria activos por cuenta contable que acreditan (un tipo por cuenta). */
const tiposTributariosPorCuenta = async (cuentaIds) => {
  const tipos = await prisma.tipoDeudaTributaria.findMany({
    where: { activo: true, cuentaContableId: { in: cuentaIds } },
    include: { entidadRecaudadora: { select: { id: true, razonSocial: true } } },
  });
  return new Map(tipos.map((t) => [Number(t.cuentaContableId), t]));
};

/** Arma el resumen del mes: líneas del asiento, deudas tributarias a crear y avisos que impiden contabilizar. */
const armarResumen = async (datos, { anio, mes, empresa }) => {
  const { planillas, aprobadas, netoPorCuenta, haberTributario, sinCuentas } = datos;
  const bloqueos = [];

  const sinAprobar = planillas.filter((p) => Number(p.estadoId) !== ESTADO_PLANILLA.APROBADO_GERENCIA);
  if (planillas.length === 0) bloqueos.push(`No hay planillas con fecha fin en ${nombreMes(mes)}/${anio}.`);
  if (sinAprobar.length > 0) {
    bloqueos.push(`Hay ${sinAprobar.length} planilla(s) del mes sin aprobar por gerencia: ${sinAprobar.map((p) => p.descripcion).join('; ')}. Apruébelas antes de cerrar el mes.`);
  }
  if (sinCuentas.size > 0) {
    bloqueos.push(`Faltan las cuentas del Debe y del Haber para: ${[...sinCuentas].join(', ')}. Corrija el concepto en Conceptos de Planilla.`);
  }

  const cuentaIds = [...netoPorCuenta.keys()];
  const cuentasPlan = cuentaIds.length
    ? await prisma.planCuentasContable.findMany({ where: { id: { in: cuentaIds } }, select: { id: true, codigoCuenta: true, nombreCuenta: true } })
    : [];
  const infoCuenta = new Map(cuentasPlan.map((c) => [Number(c.id), c]));

  const lineas = [...netoPorCuenta.entries()]
    .filter(([, neto]) => neto !== 0)
    .map(([cuentaId, neto]) => ({
      cuentaId,
      codigoCuenta: infoCuenta.get(cuentaId)?.codigoCuenta,
      nombreCuenta: infoCuenta.get(cuentaId)?.nombreCuenta,
      debe: neto > 0 ? neto / 100 : 0,
      haber: neto < 0 ? -neto / 100 : 0,
    }))
    .sort((a, b) => Number(a.haber > 0) - Number(b.haber > 0) || String(a.codigoCuenta).localeCompare(String(b.codigoCuenta)));

  // Deudas tributarias: una por cuenta acreditada por retenciones y aportes
  const tipos = await tiposTributariosPorCuenta([...haberTributario.keys()]);
  const deudas = [];
  for (const [cuentaId, centimos] of haberTributario) {
    if (centimos <= 0) continue;
    const tipo = tipos.get(cuentaId);
    const cuenta = infoCuenta.get(cuentaId);
    if (!tipo) {
      bloqueos.push(`No existe un tipo de deuda tributaria activo con la cuenta ${cuenta?.codigoCuenta}. Créelo en Tipos de Deuda Tributaria para poder pagarlo desde Tesorería.`);
      continue;
    }
    // Las cuentas 417xxx son los aportes a las AFP, que vencen el quinto día hábil del mes siguiente (se calcula); el resto de tributos
    // (ONP, EsSalud, renta de 5ta) vence en la fecha que SUNAT publica para el RUC de la empresa, cargada en su ficha.
    const esAfp = String(cuenta?.codigoCuenta || '').startsWith('417');
    let fechaVencimiento = null;
    try {
      fechaVencimiento = await cronogramaVencimientoService.obtenerFecha({ empresaId: Number(empresa.id), anio, mes, esAfp });
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      if (!bloqueos.includes(err.message)) bloqueos.push(err.message);
    }
    deudas.push({ tipoDeudaId: Number(tipo.id), tipo: tipo.nombre, cuentaId, codigoCuenta: cuenta?.codigoCuenta, monto: centimos / 100, fechaVencimiento });
  }

  const totalDebe = lineas.reduce((s, l) => s + Math.round(l.debe * 100), 0) / 100;
  const totalHaber = lineas.reduce((s, l) => s + Math.round(l.haber * 100), 0) / 100;
  if (planillas.length > 0 && aprobadas.length > 0 && lineas.length === 0 && sinCuentas.size === 0) {
    bloqueos.push('Las planillas del mes no tienen retenciones, aportes ni provisiones para contabilizar.');
  }
  return {
    empresaId: Number(empresa.id), anio, mes,
    planillas: planillas.map((p) => ({ id: Number(p.id), descripcion: p.descripcion, estadoId: Number(p.estadoId), cierrePlanillaId: p.cierrePlanillaId ? Number(p.cierrePlanillaId) : null })),
    lineas, deudas, totalDebe, totalHaber, bloqueos, puedeContabilizar: bloqueos.length === 0,
  };
};

const obtenerEmpresa = async (empresaId) => {
  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { id: true, ruc: true, razonSocial: true } });
  if (!empresa) throw new NotFoundError(`No existe la empresa ${empresaId}.`);
  return empresa;
};

/** Vista previa del cierre del mes: lo que se contabilizaría y por qué no se puede, si no se puede. No guarda nada. */
const vistaPrevia = async ({ empresaId, anio, mes }) => {
  try {
    validarMes({ empresaId, anio, mes });
    const existente = await prisma.cierrePlanilla.findUnique({ where: { empresaId_anio_mes: { empresaId, anio, mes } } });
    const empresa = await obtenerEmpresa(empresaId);
    const resumen = await armarResumen(await cargarMes({ empresaId, anio, mes }), { anio, mes, empresa });
    if (existente) {
      resumen.cierre = { id: Number(existente.id), asientoContableId: existente.asientoContableId ? Number(existente.asientoContableId) : null };
      resumen.bloqueos.unshift(`El mes ${nombreMes(mes)}/${anio} ya está cerrado. Para volver a contabilizarlo, revierta primero el cierre.`);
      resumen.puedeContabilizar = false;
    }
    return resumen;
  } catch (err) {
    manejarError(err, 'calcular la vista previa del cierre mensual');
  }
};

/** Contabiliza el mes: asiento consolidado + deudas tributarias + planillas marcadas, todo en una transacción. */
const contabilizar = async ({ empresaId, anio, mes }, usuarioId) => {
  try {
    if (!usuarioId) throw new ValidationError('No se pudo identificar al usuario que cierra el mes: su usuario no está asociado a un personal.');
    validarMes({ empresaId, anio, mes });
    const existente = await prisma.cierrePlanilla.findUnique({ where: { empresaId_anio_mes: { empresaId, anio, mes } } });
    if (existente) throw new ConflictError(`El mes ${nombreMes(mes)}/${anio} ya está cerrado. Revierta el cierre antes de volver a contabilizarlo.`);

    const empresa = await obtenerEmpresa(empresaId);
    const resumen = await armarResumen(await cargarMes({ empresaId, anio, mes }), { anio, mes, empresa });
    if (!resumen.puedeContabilizar) throw new ValidationError(`No se puede cerrar el mes: ${resumen.bloqueos.join(' | ')}`);

    const fechaContable = ultimoDiaMes(anio, mes);
    const periodo = await periodoContableService.obtenerPeriodoPorFecha(empresaId, fechaContable);
    if (Number(periodo.estadoId) !== ESTADO_PERIODO_CONTABLE.ABIERTO) {
      throw new ValidationError(`El período contable ${periodo.nombrePeriodo} no está abierto: no se puede crear el asiento del cierre mensual.`);
    }

    const [moneda, submodulo, estadoAsiento] = await Promise.all([
      prisma.moneda.findFirst({ where: { codigoSunat: 'PEN' } }),
      // El asiento del cierre se origina en el submódulo Planillas: no hay submódulo propio. Se reconoce por CierrePlanilla.asientoContableId
      prisma.submoduloSistema.findFirst({ where: { nombreModeloOrigen: MODELO_ORIGEN_PLANILLA, activo: true } }),
      prisma.estadoMultiFuncion.findUnique({ where: { id: ESTADO_ASIENTO_CONTABLE.PENDIENTE } }),
    ]);
    if (!moneda) throw new ValidationError('No se encontró la moneda PEN (soles).');
    if (!submodulo) {
      throw new ValidationError(
        `No existe el submódulo "Planillas" con modelo origen "${MODELO_ORIGEN_PLANILLA}". Ejecute el script datos_rrhh_9_submodulo_cierre_planilla.sql antes de cerrar el mes.`,
      );
    }
    if (!estadoAsiento) throw new ValidationError('No se encontró el estado PENDIENTE para asientos contables.');

    const glosa = `CIERRE MENSUAL DE PLANILLAS ${nombreMes(mes)}/${anio}`;
    const periodoTributario = `${anio}-${nombreMes(mes)}`;
    const planillaIds = resumen.planillas.map((p) => p.id);

    const cierre = await prisma.$transaction(
      async (tx) => {
        const nuevo = await tx.cierrePlanilla.create({
          data: { empresaId, anio, mes, periodoContableId: periodo.id, creadoPor: usuarioId, actualizadoPor: usuarioId },
        });

        const ultimo = await tx.asientoContable.findFirst({
          where: { empresaId, periodoContableId: periodo.id },
          orderBy: { correlativo: 'desc' },
        });
        const correlativo = ultimo ? Number(ultimo.correlativo) + 1 : 1;
        const asiento = await tx.asientoContable.create({
          data: {
            empresaId,
            periodoContableId: periodo.id,
            numeroAsiento: `ASI-${fechaContable.getUTCFullYear()}-${String(correlativo).padStart(6, '0')}`,
            correlativo,
            fechaAsiento: fechaContable,
            glosa,
            tipoLibro: 'FISCAL',
            tipoLibroId: TIPO_LIBRO.PLANILLAS,
            esGerencial: false,
            esSaldoInicial: false,
            origenAsiento: 'AUTOMATICO',
            // Origen "Planillas" sin id de proceso: el id del cierre chocaría con el de una planilla (ambos son números) y la reversión de
            // una planilla encontraría este asiento. El vínculo real es CierrePlanilla.asientoContableId.
            submoduloOrigenId: submodulo.id,
            procesoOrigenId: null,
            estadoId: estadoAsiento.id,
            totalDebe: resumen.totalDebe,
            totalHaber: resumen.totalHaber,
            diferencia: 0,
            estaCuadrado: resumen.totalDebe === resumen.totalHaber,
            monedaId: moneda.id,
            tipoCambio: 1,
            creadoPor: usuarioId,
            detalles: {
              create: resumen.lineas.map((l, indice) => ({
                numeroLinea: indice + 1,
                planCuentaId: l.cuentaId,
                glosa,
                debe: l.debe,
                haber: l.haber,
                monedaId: moneda.id,
                tipoCambio: 1,
                debeMonedaExtranjera: null,
                haberMonedaExtranjera: null,
                submoduloOrigenLineaId: submodulo.id,
                procesoOrigenLineaId: null,
                creadoPor: usuarioId,
              })),
            },
          },
        });

        // Una deuda tributaria por retención o aporte, ligada al asiento del cierre
        for (const d of resumen.deudas) {
          await tx.deudaTributaria.create({
            data: {
              empresaId,
              tipoDeudaId: d.tipoDeudaId,
              moduloOrigenId: MODULO_RECURSOS_HUMANOS_ID,
              origenId: nuevo.id,
              periodo: periodoTributario,
              fechaGeneracion: fechaContable,
              fechaVencimiento: d.fechaVencimiento,
              montoPagadoAnterior: 0,
              montoOriginal: d.monto,
              montoPagado: 0,
              saldoPendiente: d.monto,
              monedaId: moneda.id,
              estadoId: ESTADO_DEUDA_TRIBUTARIA_PENDIENTE,
              esSaldoInicial: false,
              fechaContable,
              periodoContableId: periodo.id,
              observaciones: glosa,
              creadoPor: usuarioId,
              actualizadoPor: usuarioId,
              asientosContables: { connect: { id: asiento.id } },
            },
          });
        }

        await tx.planilla.updateMany({ where: { id: { in: planillaIds } }, data: { cierrePlanillaId: nuevo.id, actualizadoPor: usuarioId } });
        return tx.cierrePlanilla.update({ where: { id: nuevo.id }, data: { asientoContableId: asiento.id, actualizadoPor: usuarioId } });
      },
      { timeout: 120000 },
    );
    return { cierreId: Number(cierre.id), ...resumen };
  } catch (err) {
    manejarError(err, 'cerrar el mes de planillas');
  }
};

/** Revierte el cierre: elimina deudas tributarias y asiento, y libera las planillas. Explica qué hay que deshacer antes si no se puede. */
const revertir = async (id, usuarioId = null) => {
  try {
    const cierre = await prisma.cierrePlanilla.findUnique({ where: { id } });
    if (!cierre) throw new NotFoundError(`No existe el cierre mensual ${id}.`);
    const etiqueta = `${nombreMes(cierre.mes)}/${cierre.anio}`;

    const deudas = await prisma.deudaTributaria.findMany({
      where: { moduloOrigenId: MODULO_RECURSOS_HUMANOS_ID, origenId: id },
      include: { tipoDeuda: { select: { nombre: true } }, _count: { select: { pagos: true } } },
    });
    const conPagos = deudas.filter((d) => Number(d.montoPagado) > 0 || d._count.pagos > 0);
    if (conPagos.length > 0) {
      throw new ConflictError(
        `No se puede revertir el cierre ${etiqueta}: ya se pagó ${conPagos.length} deuda(s) tributaria(s) (${conPagos.map((d) => `${d.tipoDeuda.nombre} id ${d.id}`).join(', ')}). Revierta primero esos pagos en Tesorería.`,
      );
    }

    const asiento = cierre.asientoContableId
      ? await prisma.asientoContable.findUnique({ where: { id: cierre.asientoContableId }, include: { periodoContable: { select: { estadoId: true, nombrePeriodo: true } } } })
      : null;
    if (asiento && Number(asiento.estadoId) !== ESTADO_ASIENTO_CONTABLE.PENDIENTE) {
      throw new ConflictError(`No se puede revertir el cierre ${etiqueta}: el asiento ${asiento.numeroAsiento} ya no está PENDIENTE. Anúlelo primero en Contabilidad.`);
    }
    if (asiento && Number(asiento.periodoContable.estadoId) !== ESTADO_PERIODO_CONTABLE.ABIERTO) {
      throw new ConflictError(`No se puede revertir el cierre ${etiqueta}: el período contable ${asiento.periodoContable.nombrePeriodo} no está abierto.`);
    }

    await prisma.$transaction(
      async (tx) => {
        await tx.planilla.updateMany({ where: { cierrePlanillaId: id }, data: { cierrePlanillaId: null, actualizadoPor: usuarioId } });
        await tx.deudaTributaria.deleteMany({ where: { id: { in: deudas.map((d) => d.id) } } });
        if (asiento) {
          await tx.detalleAsientoContable.deleteMany({ where: { asientoContableId: asiento.id } });
          await tx.asientoContable.delete({ where: { id: asiento.id } });
        }
        await tx.cierrePlanilla.delete({ where: { id } });
      },
      { timeout: 60000 },
    );
    return { revertido: true, id: Number(id), anio: cierre.anio, mes: cierre.mes };
  } catch (err) {
    manejarError(err, 'revertir el cierre mensual');
  }
};

/** Cierres mensuales de una empresa, del más reciente al más antiguo */
const listar = async ({ empresaId }) => {
  try {
    if (!empresaId) throw new ValidationError('Indique la empresa para listar los cierres mensuales.');
    const cierres = await prisma.cierrePlanilla.findMany({
      where: { empresaId },
      orderBy: [{ anio: 'desc' }, { mes: 'desc' }],
      include: { _count: { select: { planillas: true } } },
    });
    return cierres;
  } catch (err) {
    manejarError(err, 'listar los cierres mensuales');
  }
};

export default { vistaPrevia, contabilizar, revertir, listar };
