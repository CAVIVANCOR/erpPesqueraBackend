import { ValidationError } from '../../../utils/errors.js';
import { CARGOS_PESCADOR_IDS } from '../../../utils/planilla.constants.js';
import { evaluarFormula } from './evaluadorFormula.js';
import { estadoPorDescripcion as estadoPrestamoPersonal } from '../prestamoPersonal.service.js';
import { ESTADO_PRESTAMO_PERSONAL } from '../../../utils/prestamoPersonal.constants.js';
import { RUTINAS_PLANILLA } from './rutinasPlanilla.js';
import parametroLegalService from '../parametroLegal.service.js';
import tarifaEntidadPensionService from '../tarifaEntidadPension.service.js';
import vacacionesService from '../vacaciones.service.js';
import { validarMarcacionesDelPeriodo } from './planillaAsistencia.js';
import { prepararAsistencia, clasificarDiasConHorario, textoDeIndice } from './planillaAsistenciaDias.js';
import { cargarTurnosAdicionales } from './planillaTurnosAdicionales.js';
import { validarCompensacionesAlCierre, horasPendientesDeCompensar } from '../asistenciaResolucion.service.js';

/**
 * Cálculo de una planilla: toma los contratos activos de la empresa para el periodo, aplica los conceptos
 * vigentes, los parámetros legales y las tarifas de pensión, y devuelve las boletas SIN guardar nada.
 * Quien lo llama (planilla.service.js) lo guarda dentro de su transacción.
 */

const MS_DIA = 24 * 60 * 60 * 1000;
// Mes comercial: si el parámetro DIAS_BASE_MES no está cargado se usa 30
const DIAS_BASE_MES_POR_DEFECTO = 30;
// Jornada ordinaria si los parámetros HORAS_JORNADA_MES, HORAS_DIA_HABIL y HORAS_SABADO no están cargados
const HORAS_JORNADA_MES_POR_DEFECTO = 180;
const HORAS_DIA_HABIL_POR_DEFECTO = 8;
const HORAS_SABADO_POR_DEFECTO = 4;

const redondear = (valor) => Math.round((valor + Number.EPSILON) * 100) / 100;
const indiceDia = (fecha) => Math.floor(new Date(fecha).getTime() / MS_DIA);
const nombrePersonal = (personal) => `${personal.apellidos} ${personal.nombres}`.trim();

/** Días trabajados dentro del periodo: contrato vigente y trabajador no cesado. Cobertura total = periodicidad completa. */
function calcularDias(planilla, contrato, personal) {
  const inicioPeriodo = indiceDia(planilla.fechaInicio);
  const finPeriodo = indiceDia(planilla.fechaFin);
  const inicio = Math.max(inicioPeriodo, indiceDia(contrato.fechaInicio));
  const limites = [finPeriodo];
  if (contrato.fechaFin) limites.push(indiceDia(contrato.fechaFin));
  if (personal.cesado && personal.fechaCese) limites.push(indiceDia(personal.fechaCese));
  const fin = Math.min(...limites);
  const efectivos = Math.max(0, fin - inicio + 1);
  const periodoCompleto = efectivos === finPeriodo - inicioPeriodo + 1;
  const periodicidad = planilla.periodicidadDias;
  // Liquidación: el periodo es el tramo entre la última planilla y el cese, de menos de un mes; se pagan exactamente esos días y no la periodicidad
  if (!periodicidad || planilla.tipoPlanilla === 'LIQUIDACION') return efectivos;
  return periodoCompleto ? periodicidad : Math.min(efectivos, periodicidad);
}

/** Planilla de un mes calendario completo (del día 1 al último día del mes) con periodicidad mensual */
function esMesCalendarioCompleto(planilla) {
  if (planilla.periodicidadDias !== 30) return false;
  const inicio = new Date(planilla.fechaInicio);
  const fin = new Date(planilla.fechaFin);
  const ultimoDia = new Date(Date.UTC(inicio.getUTCFullYear(), inicio.getUTCMonth() + 1, 0));
  return inicio.getUTCDate() === 1 && indiceDia(fin) === indiceDia(ultimoDia);
}

const diasCalendarioDelPeriodo = (planilla) => indiceDia(planilla.fechaFin) - indiceDia(planilla.fechaInicio) + 1;

/** Rango de días (índices) en que el contrato está vigente dentro del periodo, o null si no cubre ninguno */
function rangoEfectivo(planilla, contrato, personal) {
  const inicio = Math.max(indiceDia(planilla.fechaInicio), indiceDia(contrato.fechaInicio));
  const limites = [indiceDia(planilla.fechaFin)];
  if (contrato.fechaFin) limites.push(indiceDia(contrato.fechaFin));
  if (personal.cesado && personal.fechaCese) limites.push(indiceDia(personal.fechaCese));
  const fin = Math.min(...limites);
  return fin >= inicio ? { inicio, fin } : null;
}

/**
 * Horas de jornada ordinaria del periodo: las del mes menos las que se dejan de trabajar. Cada día no laborado descuenta las horas de ese
 * día de la semana: lunes a viernes las de un día hábil, sábado las del sábado y domingo cero. Los días del periodo fuera del contrato
 * (ingreso o cese a mitad de mes) también se descuentan.
 */
function calcularHorasJornada(planilla, rango, suspensiones, horasMes, horasHabil, horasSabado, diasFalta = new Set()) {
  // Las faltas injustificadas (días laborables sin jornada) también restan las horas de ese día
  const noTrabajados = new Set(diasFalta);
  const inicioPeriodo = indiceDia(planilla.fechaInicio);
  const finPeriodo = indiceDia(planilla.fechaFin);
  for (let d = inicioPeriodo; d <= finPeriodo; d++) {
    if (!rango || d < rango.inicio || d > rango.fin) noTrabajados.add(d);
  }
  for (const susp of suspensiones) {
    for (let d = indiceDia(susp.fechaInicio); d <= indiceDia(susp.fechaFin); d++) noTrabajados.add(d);
  }
  let descuento = 0;
  for (const d of noTrabajados) {
    const diaSemana = new Date(d * MS_DIA).getUTCDay(); // 0 domingo ... 6 sábado
    if (diaSemana === 0) continue;
    descuento += diaSemana === 6 ? horasSabado : horasHabil;
  }
  return Math.max(0, horasMes - descuento);
}

/**
 * Semestre de gratificación que se paga en el periodo (Ley 27735: hasta el 15 de julio y el 15 de diciembre).
 * Es la planilla cuyo periodo contiene el 15 de julio (semestre enero-junio) o el 15 de diciembre (julio-diciembre).
 * Las fechas son de la ley, no un parámetro: no cambian con el régimen.
 */
function semestreGratificacion(planilla, anio) {
  const inicio = indiceDia(planilla.fechaInicio);
  const fin = indiceDia(planilla.fechaFin);
  const contiene = (mes, dia) => {
    const d = indiceDia(Date.UTC(anio, mes, dia));
    return inicio <= d && d <= fin;
  };
  if (contiene(6, 15)) return { desdeAnio: anio, mesInicial: 0 };
  if (contiene(11, 15)) return { desdeAnio: anio, mesInicial: 6 };
  return null;
}

/**
 * Meses calendario COMPLETOS laborados en el semestre (la gratificación paga 1/6 por cada uno). El inicio es el más antiguo entre el
 * ingreso del trabajador y el contrato (un cambio de sueldo crea un contrato nuevo, pero no reinicia la antigüedad); el fin, el menor
 * entre el fin del contrato y el cese.
 */
function mesesCompletosGratificacion(semestre, personal, contrato) {
  const inicios = [contrato.fechaInicio, personal.fechaIngreso].filter(Boolean).map((f) => new Date(f).getTime());
  const inicioLaboral = indiceDia(Math.min(...inicios));
  const finales = [];
  if (contrato.fechaFin) finales.push(indiceDia(contrato.fechaFin));
  if (personal.cesado && personal.fechaCese) finales.push(indiceDia(personal.fechaCese));
  const finLaboral = finales.length ? Math.min(...finales) : Infinity;
  let meses = 0;
  for (let mes = semestre.mesInicial; mes < semestre.mesInicial + 6; mes++) {
    const primero = indiceDia(Date.UTC(semestre.desdeAnio, mes, 1));
    const ultimo = indiceDia(Date.UTC(semestre.desdeAnio, mes + 1, 0));
    if (inicioLaboral <= primero && finLaboral >= ultimo) meses++;
  }
  return meses;
}

/** Parte de la remuneración del periodo que corresponde a esta planilla según las líneas de pago del contrato. */
function remuneracionDelDestino(contrato, remuneracionTotal) {
  const lineas = contrato.lineasPago || [];
  if (lineas.length === 0) return remuneracionTotal;
  let acumulado = 0;
  let destino = 0;
  for (const linea of lineas) {
    let importe;
    if (linea.esCalculada) {
      throw new ValidationError(
        'El contrato tiene una línea de pago "calculada por la planilla", que aún no está soportada. Use monto fijo, porcentaje o saldo.',
      );
    }
    if (linea.esSaldo) importe = remuneracionTotal - acumulado;
    else if (linea.porcentaje !== null && linea.porcentaje !== undefined) importe = (remuneracionTotal * Number(linea.porcentaje)) / 100;
    else importe = Number(linea.monto);
    acumulado += importe;
    // La línea cuenta para esta planilla si su destino coincide con el tipo del contrato (planilla u honorarios)
    if (Boolean(linea.esPlanilla) === !contrato.esLocacionServicios) destino += importe;
  }
  return destino;
}

const naturalezaDe = (concepto) =>
  concepto.esDescuento ? 'DESCUENTO' : concepto.esAporteEmpleador ? 'APORTE' : concepto.esProvision ? 'PROVISION' : 'INGRESO';

/**
 * @param {Object} tx - Cliente de Prisma (transacción)
 * @param {Object} planilla - { empresaId, fechaInicio, fechaFin, periodicidadDias }
 * @returns {Promise<Array>} Boletas: una por contrato con sus conceptos y totales
 */
export async function calcularPlanilla(tx, planilla) {
  const empresa = await tx.empresa.findUnique({ where: { id: planilla.empresaId }, select: { regimenLaboralId: true } });
  const fechaInicio = new Date(planilla.fechaInicio);
  const fechaFin = new Date(planilla.fechaFin);

  const contratos = await tx.contratoPersonal.findMany({
    where: {
      empresaId: planilla.empresaId,
      activo: true,
      // Criterio de RRHH: quien está en locación de servicios cobra por recibo por honorarios y NO entra en la planilla
      esLocacionServicios: false,
      fechaInicio: { lte: fechaFin },
      OR: [{ fechaFin: null }, { fechaFin: { gte: fechaInicio } }],
      // Planilla GERENCIAL (trabajadores a prueba, sin contrato formal): solo el personal cuyo tipo de contrato es gerencial (TipoContrato.esGerencial).
      // Las planillas ordinarias y de liquidación los excluyen: no tienen AFP/ONP, EsSalud ni beneficios y se pagan por una planilla aparte.
      personal:
        planilla.tipoPlanilla === 'GERENCIAL'
          ? { tipoContrato: { esGerencial: true } }
          : { OR: [{ tipoContratoId: null }, { tipoContrato: { esGerencial: false } }] },
      // Planilla de liquidación: un solo trabajador, con el contrato que tenga vigente, sin importar su periodicidad de pago
      ...(planilla.soloPersonalId
        ? { personalId: Number(planilla.soloPersonalId) }
        : planilla.periodicidadDias
          ? { periodicidadDias: planilla.periodicidadDias, pagaPorTemporada: false }
          : { pagaPorTemporada: true }),
    },
    include: {
      lineasPago: { orderBy: { orden: 'asc' } },
      personal: {
        select: {
          id: true, nombres: true, apellidos: true, cargoId: true, esObrero: true, cesado: true, fechaCese: true, fechaIngreso: true,
          entidadPensionId: true, tipoComisionPensionId: true, tieneAsignacionFamiliar: true, aplicaSctr: true, marcaAsistencia: true, esAdministrativo: true,
          // Tipo de contrato cancelatorio (intermitentes): se le liquidan vacaciones, CTS y gratificación en cada boleta
          tipoContrato: { select: { liquidaBeneficiosEnCadaPago: true } },
        },
      },
    },
    orderBy: [{ personalId: 'asc' }, { fechaInicio: 'asc' }],
  });
  if (contratos.length === 0) {
    throw new ValidationError(
      'No hay contratos activos para este periodo. Verifique en Contratos de Personal que la empresa tenga contratos vigentes con la misma periodicidad de pago (o "Se paga por temporada").',
    );
  }

  // Jornadas abiertas (marcas impares) o marcaciones sin importar bloquean la planilla hasta que RRHH las revise
  if (planilla.tipoPlanilla !== 'LIQUIDACION') await validarMarcacionesDelPeriodo(tx, planilla, contratos);

  const [parametros, tarifas, conceptosVigentes] = await Promise.all([
    parametroLegalService.obtenerVigentes(fechaFin, empresa?.regimenLaboralId),
    tarifaEntidadPensionService.obtenerVigentes(fechaFin),
    // Conceptos vigentes al cierre del periodo, en el orden en que deben calcularse
    tx.conceptoPlanilla.findMany({
      where: {
        activo: true,
        vigenteDesde: { lte: fechaFin },
        OR: [{ vigenteHasta: null }, { vigenteHasta: { gte: fechaFin } }],
      },
      orderBy: [{ orden: 'asc' }, { codigo: 'asc' }],
    }),
  ]);
  // Un concepto es GERENCIAL si su condición de aplicación menciona ES_GERENCIAL (p. ej. "ES_GERENCIAL = 1"): solo la planilla gerencial lo calcula y la
  // ordinaria lo ignora. Así los conceptos gerenciales (pago a una cuenta de gasto, sin retenciones ni aportes) conviven con los ordinarios sin tocarlos.
  const esPlanillaGerencial = planilla.tipoPlanilla === 'GERENCIAL';
  const conceptos = conceptosVigentes.filter((c) => /ES_GERENCIAL/i.test(c.condicionAplica || '') === esPlanillaGerencial);
  if (conceptos.length === 0) {
    throw new ValidationError(
      esPlanillaGerencial
        ? 'No hay conceptos gerenciales vigentes (jornal, feriado, vacaciones, descuentos con la condición ES_GERENCIAL = 1). Créelos en Conceptos de Planilla.'
        : 'No hay conceptos de planilla vigentes. Cree los conceptos (sueldo, descuentos, aportes) en Conceptos de Planilla.',
    );
  }

  const variablesLegales = Object.fromEntries(parametros.map((p) => [p.clave, Number(p.valor)]));

  // Liquidación: lo ya provisionado de cada beneficio (saldo inicial y provisiones mensuales aún no aplicadas) forma parte de lo que se paga
  const esLiquidacion = planilla.tipoPlanilla === 'LIQUIDACION';
  const provisionAcumulada = new Map();
  // Remuneraciones computables que el trabajador ya percibió en las planillas ordinarias del MISMO mes del cese: el mes en curso no está
  // provisionado (su provisión se omite para quien se liquida), así que sus beneficios truncos se calculan sobre todo lo ganado en el mes
  // (lo ya pagado más lo de la liquidación), no solo sobre los últimos días.
  const basesPrevias = new Map();
  if (esLiquidacion) {
    const fin = new Date(planilla.fechaFin);
    const inicioMes = new Date(Date.UTC(fin.getUTCFullYear(), fin.getUTCMonth(), 1));
    const inicioMesSiguiente = new Date(Date.UTC(fin.getUTCFullYear(), fin.getUTCMonth() + 1, 1));
    const previos = await tx.planillaTrabajadorConcepto.findMany({
      where: {
        naturaleza: 'INGRESO',
        planillaTrabajador: {
          personalId: { in: [...new Set(contratos.map((c) => Number(c.personalId)))] },
          planilla: { tipoPlanilla: 'ORDINARIA', fechaFin: { gte: inicioMes, lt: inicioMesSiguiente } },
        },
      },
      select: {
        monto: true,
        planillaTrabajador: { select: { personalId: true } },
        conceptoPlanilla: { select: { cuentaParaGratificacion: true, cuentaParaCts: true, cuentaParaVacaciones: true } },
      },
    });
    for (const f of previos) {
      const acumulado = basesPrevias.get(Number(f.planillaTrabajador.personalId)) || { gratificacion: 0, cts: 0, vacaciones: 0 };
      if (f.conceptoPlanilla.cuentaParaGratificacion) acumulado.gratificacion += Number(f.monto);
      if (f.conceptoPlanilla.cuentaParaCts) acumulado.cts += Number(f.monto);
      if (f.conceptoPlanilla.cuentaParaVacaciones) acumulado.vacaciones += Number(f.monto);
      basesPrevias.set(Number(f.planillaTrabajador.personalId), acumulado);
    }
  }
  if (esLiquidacion) {
    const filas = await tx.provisionBeneficio.findMany({
      where: { personalId: { in: [...new Set(contratos.map((c) => Number(c.personalId)))] }, planillaLiquidacionId: null },
      select: { personalId: true, tipoBeneficio: true, monto: true, esAplicacion: true },
    });
    for (const f of filas) {
      const acumulado = provisionAcumulada.get(Number(f.personalId)) || {};
      // Lo aplicado (vacaciones ya gozadas y pagadas) no se vuelve a liquidar; un saldo negativo (adelanto) se descuenta
      acumulado[f.tipoBeneficio] = (acumulado[f.tipoBeneficio] || 0) + (f.esAplicacion ? -1 : 1) * Number(f.monto);
      provisionAcumulada.set(Number(f.personalId), acumulado);
    }
  }
  const diasBaseMes = variablesLegales.DIAS_BASE_MES || DIAS_BASE_MES_POR_DEFECTO;
  const tarifaPorEntidad = new Map(tarifas.map((t) => [Number(t.entidadPensionId), t]));
  const entidades = await tx.entidadPension.findMany({ select: { id: true, descripcion: true, esOnp: true } });
  const entidadPorId = new Map(entidades.map((e) => [Number(e.id), e]));
  // Tipos de comisión (catálogo abierto) y su porcentaje por tarifa: reemplazan al antiguo interruptor comisionMixta (eliminado)
  // Solo se leen id, código e indicador: el nombre no interviene en el cálculo y así un nombre mal codificado no tumba la planilla
  const tiposComision = new Map(
    (await tx.tipoComisionPension.findMany({ select: { id: true, codigo: true, sinComision: true } })).map((t) => [Number(t.id), t]),
  );
  const comisionPorTarifaYTipo = new Map(
    (await tx.tarifaEntidadPensionComision.findMany({ where: { tarifaEntidadPensionId: { in: tarifas.map((t) => t.id) } } })).map((c) => [
      `${c.tarifaEntidadPensionId}-${c.tipoComisionPensionId}`,
      Number(c.porcentaje),
    ]),
  );
  // Porcentaje de comisión de una persona: sale de su tipo de comisión. La ONP no cobra comisión, por eso no exige tipo.
  const porcentajeComision = (personal, tarifa, entidad) => {
    if (entidad?.esOnp) return 0;
    const tipo = personal.tipoComisionPensionId ? tiposComision.get(Number(personal.tipoComisionPensionId)) : null;
    if (!tipo) {
      throw new ValidationError(
        `${nombrePersonal(personal)} está en ${entidad?.descripcion || 'una AFP'} pero no tiene el tipo de comisión asignado. Elíjalo en la ficha de Personal (Datos laborales y de planilla).`,
      );
    }
    if (tipo.sinComision) return 0;
    const guardado = comisionPorTarifaYTipo.get(`${tarifa.id}-${tipo.id}`);
    if (guardado !== undefined) return guardado;
    // Tarifas registradas antes del catálogo: los dos tipos históricos se leen de sus columnas originales
    if (tipo.codigo === 'FLUJO') return Number(tarifa.porcentajeComisionFlujo);
    if (tipo.codigo === 'MIXTA') return Number(tarifa.porcentajeComisionMixta);
    throw new ValidationError(
      `${nombrePersonal(personal)} tiene el tipo de comisión "${tipo.codigo}", pero la tarifa vigente de ${entidad?.descripcion || 'su entidad de pensión'} no define el porcentaje para ese tipo. Regístrelo en las tarifas de la entidad de pensión.`,
    );
  };

  // Renta de 5ta: necesita lo ganado y retenido en los meses anteriores del mismo año (solo planillas, no locaciones)
  const anio = fechaFin.getUTCFullYear();
  const mes = fechaFin.getUTCMonth() + 1;
  const historialQuinta = new Map();
  if (conceptos.some((c) => c.claveMotor === 'RENTA_5TA')) {
    const filas = await tx.planillaTrabajadorConcepto.findMany({
      where: {
        planillaTrabajador: {
          personalId: { in: [...new Set(contratos.map((c) => c.personalId))] },
          contratoPersonal: { esLocacionServicios: false },
          ...(planilla.id && { planillaId: { not: planilla.id } }),
          planilla: {
            empresaId: planilla.empresaId,
            fechaFin: { gte: new Date(Date.UTC(anio, 0, 1)), lt: new Date(Date.UTC(anio, mes - 1, 1)) },
          },
        },
      },
      select: {
        monto: true,
        naturaleza: true,
        planillaTrabajador: { select: { personalId: true } },
        conceptoPlanilla: { select: { afectaQuintaCategoria: true, claveMotor: true } },
      },
    });
    for (const fila of filas) {
      const personalId = Number(fila.planillaTrabajador.personalId);
      const acumulado = historialQuinta.get(personalId) || { ingresos: 0, retenciones: 0 };
      if (fila.naturaleza === 'INGRESO' && fila.conceptoPlanilla.afectaQuintaCategoria) acumulado.ingresos += Number(fila.monto);
      if (fila.naturaleza === 'DESCUENTO' && fila.conceptoPlanilla.claveMotor === 'RENTA_5TA') acumulado.retenciones += Number(fila.monto);
      historialQuinta.set(personalId, acumulado);
    }
  }

  // Suspensiones de labores (vacaciones, faltas, descansos...) que caen dentro del periodo, por trabajador
  const suspensionesPorPersonal = await vacacionesService.suspensionesEnPeriodo(
    tx,
    [...new Set(contratos.map((c) => Number(c.personalId)))],
    fechaInicio,
    fechaFin,
  );
  // Asistencia de quienes marcan asistencia: calendario laboral de la empresa (falla si falta configurar un mes), horario de cada uno,
  // resoluciones de la jefa de personal y jornadas (reloj o días laborados manuales). Ver planillaAsistenciaDias.js
  const controladosIds = [...new Set(contratos.filter((c) => !c.esLocacionServicios && c.personal.marcaAsistencia).map((c) => Number(c.personalId)))];
  const datosAsistencia = await prepararAsistencia(tx, planilla, controladosIds);
  // Turnos adicionales (doble turno) registrados por la jefa de personal: se pagan aparte y no cambian los días laborados. Una liquidación no los lleva
  const turnosAdicionales = esLiquidacion
    ? new Map()
    : await cargarTurnosAdicionales(tx, planilla, [...new Set(contratos.filter((c) => !c.esLocacionServicios).map((c) => Number(c.personalId)))], datosAsistencia.calendario);
  // Las horas por compensar vencidas al cierre del mes obligan a decidir (extender o perdonar) antes de liquidar
  await validarCompensacionesAlCierre(tx, planilla, controladosIds);
  const pendientesCompensacion = await horasPendientesDeCompensar(tx, planilla.empresaId, controladosIds, fechaFin);
  const problemasAsistencia = { sinHorario: [], sinResolver: [] };
  const diaCorto = (indice) => textoDeIndice(indice).split('-').reverse().slice(0, 2).join('/');
  const parametroPagaHorasExtras = Number(variablesLegales.PAGA_HORAS_EXTRAS || 0);
  const horasMes = variablesLegales.HORAS_JORNADA_MES || HORAS_JORNADA_MES_POR_DEFECTO;
  const horasHabil = variablesLegales.HORAS_DIA_HABIL || HORAS_DIA_HABIL_POR_DEFECTO;
  const horasSabado = variablesLegales.HORAS_SABADO ?? HORAS_SABADO_POR_DEFECTO;

  // AJUSTE POR DÍAS REALES DE VACACIONES (quincenas). Las quincenas se pagan sobre el mes comercial de 30 días, pero una vacación se paga por sus días
  // REALES (hasta 31). Cuando el descanso cruza el día 31, el básico de las quincenas más la remuneración vacacional superaría el sueldo del mes.
  // En la quincena que CIERRA el mes (fecha fin = último día) se calcula: básico objetivo = sueldo - vacaciones del mes, y el exceso sobre el básico ya pagado
  // se descuenta en un concepto de ajuste (negativo), de modo que el mes sume exactamente el sueldo. Necesita las boletas anteriores del mes.
  const finDeMes = new Date(Date.UTC(fechaFin.getUTCFullYear(), fechaFin.getUTCMonth() + 1, 0));
  const cierraMesConQuincenas = !esLiquidacion && Number(planilla.periodicidadDias) > 0 && Number(planilla.periodicidadDias) < 30
    && indiceDia(fechaFin) === indiceDia(finDeMes)
    && fechaInicio.getUTCFullYear() === fechaFin.getUTCFullYear() && fechaInicio.getUTCMonth() === fechaFin.getUTCMonth();
  // SUELDO DEL MES CON CAMBIO DE CONTRATO (quincenas). Si la remuneración cambió dentro del mes (ej. 2,000 la 1ra quincena y 2,500 la 2da), el día de
  // VACACIONES se valora con el sueldo mensual promedio ÷ 30 = ((2,000 + 2,500) / 2) / 30 = 75, y no con el contrato de cada quincena. El sueldo de cada
  // quincena se sigue pagando con su contrato. Solo para periodicidad quincenal dentro de un mes; sin cambio de remuneración no aplica (queda undefined).
  const remuneracionMensualPromedio = new Map();
  const quincenaDentroDeUnMes = !esLiquidacion && Number(planilla.periodicidadDias) === 15
    && fechaInicio.getUTCFullYear() === fechaFin.getUTCFullYear() && fechaInicio.getUTCMonth() === fechaFin.getUTCMonth();
  if (quincenaDentroDeUnMes) {
    const inicioMes = new Date(Date.UTC(fechaInicio.getUTCFullYear(), fechaInicio.getUTCMonth(), 1));
    const quince = new Date(Date.UTC(fechaInicio.getUTCFullYear(), fechaInicio.getUTCMonth(), 15));
    const ultimoDia = new Date(Date.UTC(fechaInicio.getUTCFullYear(), fechaInicio.getUTCMonth() + 1, 0));
    const contratosDelMes = await tx.contratoPersonal.findMany({
      where: {
        empresaId: planilla.empresaId, activo: true, esLocacionServicios: false, periodicidadDias: 15, pagaPorTemporada: false,
        personalId: { in: [...new Set(contratos.map((c) => c.personalId))] },
        fechaInicio: { lte: ultimoDia },
        OR: [{ fechaFin: null }, { fechaFin: { gte: inicioMes } }],
      },
      select: { personalId: true, fechaInicio: true, fechaFin: true, remuneracionBasica: true },
    });
    const vigenteEn = (lista, dia) => lista
      .filter((c) => indiceDia(c.fechaInicio) <= indiceDia(dia) && (!c.fechaFin || indiceDia(c.fechaFin) >= indiceDia(dia)))
      .sort((a, b) => indiceDia(b.fechaInicio) - indiceDia(a.fechaInicio))[0];
    for (const personalId of new Set(contratosDelMes.map((c) => Number(c.personalId)))) {
      const lista = contratosDelMes.filter((c) => Number(c.personalId) === personalId);
      const primera = vigenteEn(lista, quince);
      const segunda = vigenteEn(lista, ultimoDia);
      if (primera && segunda && Number(primera.remuneracionBasica) !== Number(segunda.remuneracionBasica)) {
        remuneracionMensualPromedio.set(personalId, (Number(primera.remuneracionBasica) + Number(segunda.remuneracionBasica)) / 2);
      }
    }
  }

  // Liquidación: el saldo pendiente de los préstamos al personal (en soles) se descuenta de lo que se le paga (concepto PRESTAMO_PERSONAL_LIQUIDACION)
  const saldoPrestamoPersonal = new Map();
  if (esLiquidacion) {
    const desembolsado = await estadoPrestamoPersonal(ESTADO_PRESTAMO_PERSONAL.DESEMBOLSADO, tx);
    const prestamos = await tx.prestamoPersonal.findMany({
      where: { personalId: { in: [...new Set(contratos.map((c) => c.personalId))] }, estadoId: desembolsado, saldoPendiente: { gt: 0 }, moneda: { codigoSunat: 'PEN' } },
      select: { personalId: true, saldoPendiente: true },
    });
    for (const p of prestamos) saldoPrestamoPersonal.set(Number(p.personalId), redondear((saldoPrestamoPersonal.get(Number(p.personalId)) || 0) + Number(p.saldoPendiente)));
  }

  const boletasAnterioresDelMes = new Map();
  if (cierraMesConQuincenas) {
    const anteriores = await tx.planillaTrabajador.findMany({
      where: {
        personalId: { in: [...new Set(contratos.map((c) => c.personalId))] },
        planilla: {
          empresaId: planilla.empresaId,
          tipoPlanilla: 'ORDINARIA',
          id: planilla.id ? { not: planilla.id } : undefined,
          fechaFin: { gte: new Date(Date.UTC(fechaFin.getUTCFullYear(), fechaFin.getUTCMonth(), 1)), lt: fechaFin },
        },
      },
      select: {
        personalId: true, contratoPersonalId: true, diasTrabajados: true, diasNoLaborados: true, diasSubsidiados: true, remuneracionBasica: true,
        planilla: { select: { periodicidadDias: true } },
        suspensiones: { select: { dias: true, tipoSuspensionLaboral: { select: { esDescansoVacacional: true, esSubsidio: true, conGoceRemuneracion: true } } } },
      },
    });
    for (const b of anteriores) {
      const lista = boletasAnterioresDelMes.get(Number(b.personalId)) || [];
      lista.push(b);
      boletasAnterioresDelMes.set(Number(b.personalId), lista);
    }
  }

  const boletas = [];
  for (const contrato of contratos) {
    const personal = contrato.personal;
    if (esPlanillaGerencial && !contrato.esJornal) {
      throw new ValidationError(
        `${nombrePersonal(personal)} tiene un contrato que no es de jornal: la planilla gerencial paga por día laborado. Marque "Se paga por día (jornal)" en su contrato e indique el valor del día.`,
      );
    }
    // Mes calendario completo: se prorratea sobre los días del mes (28 a 31). En los demás periodos se usa el mes comercial (DIAS_BASE_MES)
    const mesCalendario = !contrato.esLocacionServicios && esMesCalendarioCompleto(planilla);
    const baseDias = mesCalendario ? diasCalendarioDelPeriodo(planilla) : diasBaseMes;
    const rango = rangoEfectivo(planilla, contrato, personal);
    // Liquidación: solo paga beneficios truncos. El sueldo hasta el cese ya lo paga la planilla ordinaria (que limita los días a la fecha de cese),
    // así que aquí no hay días de sueldo, asistencia ni suspensiones: se cuenta un día solo para que la boleta exista.
    const diasCubiertos = esLiquidacion ? 1 : mesCalendario ? (rango ? rango.fin - rango.inicio + 1 : 0) : calcularDias(planilla, contrato, personal);
    if (diasCubiertos <= 0) continue;

    // Suspensiones del trabajador en el periodo: vacaciones se pagan aparte (remuneración vacacional), los subsidios los paga EsSalud y
    // las faltas o licencias sin goce no se pagan. Las licencias con goce se pagan dentro del básico.
    // Cuando el periodo cruza dos contratos del mismo trabajador (p. ej. cambio de sueldo a mitad de quincena), cada boleta solo toma las
    // suspensiones que caen dentro de SU tramo: si no, unas vacaciones del primer tramo también se restarían en la boleta del segundo.
    const suspensiones = contrato.esLocacionServicios || !rango || esLiquidacion
      ? []
      : (suspensionesPorPersonal.get(Number(personal.id)) || [])
          .map((s) => {
            const desde = Math.max(indiceDia(s.fechaInicio), rango.inicio);
            const hasta = Math.min(indiceDia(s.fechaFin), rango.fin);
            return hasta >= desde ? { ...s, fechaInicio: new Date(desde * MS_DIA), fechaFin: new Date(hasta * MS_DIA), dias: hasta - desde + 1 } : null;
          })
          .filter(Boolean);
    const sumaDias = (filtro) => suspensiones.filter(filtro).reduce((total, s) => total + s.dias, 0);
    const diasVacaciones = sumaDias((s) => s.tipo.esDescansoVacacional);
    const diasSubsidiados = sumaDias((s) => s.tipo.esSubsidio);
    const diasSinGoce = sumaDias((s) => !s.tipo.esDescansoVacacional && !s.tipo.esSubsidio && !s.tipo.conGoceRemuneracion);
    const diasConGoce = sumaDias((s) => !s.tipo.esDescansoVacacional && !s.tipo.esSubsidio && s.tipo.conGoceRemuneracion);

    // ASISTENCIA (solo quien marca asistencia): faltas injustificadas y días laborados. Ver planillaAsistenciaDias.js
    const controlaAsistencia = !contrato.esLocacionServicios && !esLiquidacion && Boolean(personal.marcaAsistencia);
    if (contrato.esJornal && !contrato.esLocacionServicios && !personal.marcaAsistencia) {
      throw new ValidationError(
        `${nombrePersonal(personal)} es jornalero (se paga por día laborado) pero no tiene "Marca asistencia" activo. Actívelo en su ficha de Personal y registre sus días laborados en "Días laborados por trabajador".`,
      );
    }
    const asistencia = controlaAsistencia && rango ? clasificarDiasConHorario(rango, suspensiones, personal.id, datosAsistencia) : null;
    if (asistencia?.sinHorario.length > 0) {
      problemasAsistencia.sinHorario.push(`${nombrePersonal(personal)} (desde el ${diaCorto(asistencia.sinHorario[0])})`);
      continue;
    }
    if (asistencia?.sinResolver.length > 0) {
      const dias = asistencia.sinResolver.slice(0, 6).map(diaCorto).join(', ');
      problemasAsistencia.sinResolver.push(`${nombrePersonal(personal)} (${dias}${asistencia.sinResolver.length > 6 ? ', ...' : ''})`);
      continue;
    }
    const diasFaltas = asistencia?.faltas || 0;
    // Días no laborados: suspensiones (menos subsidios) más las faltas injustificadas detectadas por la asistencia
    const diasNoLaborados = sumaDias((s) => !s.tipo.esSubsidio) + diasFaltas;
    const diasSinMovilidad = sumaDias((s) => !s.tipo.pagaMovilidad) + diasFaltas;
    // Jornalero: días laborados + domingos y feriados del periodo (si laboró) + vacaciones y licencias con goce.
    // Los demás: días cubiertos menos subsidios, licencias sin goce y faltas injustificadas.
    // Gerencial: un feriado trabajado cuenta como día laborado (el horario flexible lo registra como descanso trabajado); así quien solo trabajó
    // el feriado también cobra su día y el pago doble, en lugar de quedar sin boleta
    const feriadosComoLaborados = esPlanillaGerencial ? asistencia?.feriadosEnDescanso || 0 : 0;
    const dias =
      asistencia && contrato.esJornal
        ? asistencia.laborados + feriadosComoLaborados + (asistencia.laborados + feriadosComoLaborados > 0 ? asistencia.descansos - feriadosComoLaborados : 0) + diasVacaciones + diasConGoce
        : Math.max(0, diasCubiertos - diasSubsidiados - diasSinGoce - diasFaltas);
    if (dias <= 0) continue;
    const diasBasico = Math.max(0, dias - diasVacaciones);

    const tarifaDia = contrato.esJornal ? Number(contrato.remuneracionBasica) : Number(contrato.remuneracionBasica) / baseDias;
    const totalBasico = tarifaDia * diasBasico;
    // Con cambio de remuneración en el mes, el día de vacaciones vale el sueldo mensual promedio ÷ días base (ver remuneracionMensualPromedio)
    const remuneracionPromedioMes = remuneracionMensualPromedio.get(Number(personal.id));
    const tarifaDiaVacacion = remuneracionPromedioMes && !contrato.esJornal ? remuneracionPromedioMes / baseDias : tarifaDia;
    const totalVacacional = tarifaDiaVacacion * diasVacaciones;
    const totalRemuneracion = remuneracionDelDestino(contrato, totalBasico + totalVacacional);
    const proporcionBasico = totalBasico + totalVacacional > 0 ? totalBasico / (totalBasico + totalVacacional) : 1;
    const basico = redondear(totalRemuneracion * proporcionBasico);
    const remuneracionVacacional = diasVacaciones > 0 ? redondear(redondear(totalRemuneracion) - basico) : 0;
    // La movilidad se paga completa durante las vacaciones y se descuenta solo por los días de los tipos que no la pagan (faltas...)
    const movilidadDevengada = redondear((Number(contrato.movilidadFija || 0) / baseDias) * Math.max(0, diasCubiertos - diasSinMovilidad));
    // Ajuste por días reales de vacaciones: solo en la quincena que cierra el mes, con sueldo mensual, mismo contrato en todo el mes, todos los periodos
    // cubiertos completos y sin faltas, subsidios ni licencias sin goce (así el único desfase es el de los días reales de las vacaciones).
    let ajusteVacacionesExceso = 0;
    const anterioresDelTrabajador = boletasAnterioresDelMes.get(Number(personal.id)) || [];
    if (cierraMesConQuincenas && !contrato.esJornal && !contrato.esLocacionServicios && anterioresDelTrabajador.length > 0) {
      const periodoCompleto = diasCubiertos === Number(planilla.periodicidadDias);
      // Un cambio de contrato en el mes solo es válido si hay sueldo mensual promedio calculado (remuneracionPromedioMes); si no, el mismo contrato todo el mes
      const diasSinGoceDe = (b) => b.suspensiones
        .filter((s) => !s.tipoSuspensionLaboral?.esDescansoVacacional && !s.tipoSuspensionLaboral?.esSubsidio && !s.tipoSuspensionLaboral?.conGoceRemuneracion)
        .reduce((t, s) => t + Number(s.dias), 0);
      const anterioresValidos = anterioresDelTrabajador.every((b) => (remuneracionPromedioMes !== undefined || String(b.contratoPersonalId) === String(contrato.id))
        && Number(b.diasSubsidiados) === 0
        && diasSinGoceDe(b) === 0
        && Number(b.diasTrabajados) + Number(b.diasNoLaborados) >= Number(b.planilla.periodicidadDias));
      if (periodoCompleto && anterioresValidos && diasSubsidiados === 0 && diasSinGoce === 0 && diasFaltas === 0) {
        const diasVacacionesMes = diasVacaciones + anterioresDelTrabajador.reduce((t, b) => t + b.suspensiones.filter((s) => s.tipoSuspensionLaboral?.esDescansoVacacional).reduce((u, s) => u + Number(s.dias), 0), 0);
        const sueldo = remuneracionPromedioMes !== undefined ? remuneracionPromedioMes : Number(contrato.remuneracionBasica);
        const basicoObjetivo = Math.max(0, redondear(sueldo - (Math.min(diasVacacionesMes, baseDias) * sueldo) / baseDias));
        const basicoPagado = anterioresDelTrabajador.reduce((t, b) => t + Number(b.remuneracionBasica), 0) + basico;
        ajusteVacacionesExceso = Math.max(0, redondear(basicoPagado - basicoObjetivo));
      }
    }
    const horasJornada = mesCalendario ? calcularHorasJornada(planilla, rango, suspensiones, horasMes, horasHabil, horasSabado, asistencia?.diasFalta) : null;
    // Tardanza: solo se muestra (no se descuenta); minutos del periodo de las marcas del reloj, para boleta y reportes
    // Con la hora de ingreso y tolerancia de su horario; el horario flexible (sin hora de ingreso) no acumula tardanza
    const minutosTardanza = asistencia?.minutosTardanza || 0;
    // Horas extra (solo reloj): se compensan; se pagan solo si el parámetro PAGA_HORAS_EXTRAS = 1. Las horas por compensar pendientes
    // se descuentan primero de las extra: solo lo que sobra puede pagarse.
    const horasExtraPeriodo = asistencia?.horasExtra || 0;
    const pendienteCompensar = pendientesCompensacion.get(Number(personal.id)) || 0;
    const horasExtraPagables = parametroPagaHorasExtras ? Math.max(0, horasExtraPeriodo - pendienteCompensar) : 0;
    const horasExtra25 = Math.min(asistencia?.horasExtra25 || 0, horasExtraPagables);
    const horasExtra35 = Math.min(asistencia?.horasExtra35 || 0, Math.max(0, horasExtraPagables - horasExtra25));

    const esPescador = CARGOS_PESCADOR_IDS.includes(Number(personal.cargoId));
    // Gratificación: solo la planilla que contiene el 15 de julio o el 15 de diciembre la paga; las locaciones no la tienen
    const semestre = contrato.esLocacionServicios ? null : semestreGratificacion(planilla, anio);
    const variables = {
      // Monto de cada concepto ya calculado en esta boleta (MONTO_<CODIGO>); en 0 hasta que se calcula o si no aplica.
      // Permite fórmulas encadenadas, p. ej. la bonificación extraordinaria = MONTO_GRATIFICACION * 9 / 100.
      ...Object.fromEntries(conceptos.map((c) => [`MONTO_${String(c.codigo).toUpperCase()}`, 0])),
      ...variablesLegales,
      BASICO: basico,
      REMUNERACION_VACACIONAL: remuneracionVacacional,
      // Exceso (positivo) pagado en el básico de las quincenas del mes por los días reales de vacaciones; el concepto AJUSTE_VACACIONES_DIAS lo resta
      AJUSTE_VAC_EXCESO: ajusteVacacionesExceso,
      DIAS: dias,
      DIAS_LABORADOS: diasBasico,
      DIAS_VACACIONES: diasVacaciones,
      DIAS_SUBSIDIADOS: diasSubsidiados,
      DIAS_SIN_GOCE: diasSinGoce,
      DIAS_NO_LABORADOS: diasNoLaborados,
      DIAS_FALTAS: diasFaltas,
      MINUTOS_TARDANZA: minutosTardanza,
      // Horas extra: HORAS_EXTRA_25 y HORAS_EXTRA_35 ya son las PAGABLES (0 si PAGA_HORAS_EXTRAS = 0); HORAS_EXTRA_PERIODO es el total generado
      HORAS_EXTRA_PERIODO: horasExtraPeriodo,
      HORAS_EXTRA_25: horasExtra25,
      HORAS_EXTRA_35: horasExtra35,
      HORAS_POR_COMPENSAR: pendienteCompensar,
      // Feriados del calendario trabajados (día completo) en un horario que labora en feriados, menos los compensados con descanso sustitutorio
      // En la planilla GERENCIAL todo feriado del calendario trabajado se paga doble, aunque el horario del trabajador no labore en feriados
      // Turnos adicionales del periodo (ver planillaTurnosAdicionales.js): los de feriado los paga doble el concepto
      TURNOS_ADICIONALES: turnosAdicionales.get(Number(personal.id))?.normales || 0,
      TURNOS_ADICIONALES_FERIADO: turnosAdicionales.get(Number(personal.id))?.feriados || 0,
      DIAS_FERIADO_TRABAJADO: Math.max(0, (asistencia?.feriadosTrabajados || 0) + (esPlanillaGerencial ? asistencia?.feriadosEnDescanso || 0 : 0) - (asistencia?.descansosSustitutorios || 0)),
      // Valor de un día del trabajador (jornal, o remuneración básica entre los días base del mes) y empresa de la planilla (para conceptos de una sola empresa)
      TARIFA_DIA: tarifaDia,
      EMPRESA_ID: Number(planilla.empresaId),
      PAGA_HORAS_EXTRAS: parametroPagaHorasExtras,
      DIAS_MES: diasCalendarioDelPeriodo(planilla),
      REMUNERACION_CONTRATO: Number(contrato.remuneracionBasica),
      // Movilidad fija mensual del contrato (no remunerativa): completa y proporcional a los días del periodo; el concepto elige cuál usar
      MOVILIDAD_FIJA: Number(contrato.movilidadFija || 0),
      MOVILIDAD_PROPORCIONAL: movilidadDevengada,
      MOVILIDAD_DEVENGADA: movilidadDevengada,
      // Valor de un día de movilidad (movilidad fija ÷ días base del periodo, igual que la proporcional): la movilidad también se paga doble en un feriado trabajado
      MOVILIDAD_DIA: Number(contrato.movilidadFija || 0) / baseDias,
      ES_LOCACION: contrato.esLocacionServicios ? 1 : 0,
      ES_GERENCIAL: esPlanillaGerencial ? 1 : 0,
      // Planilla de liquidación (cese): los conceptos *_TRUNCA suman lo ya provisionado (PROV_ACUM_*) y la parte del mes que no se provisionó
      ES_LIQUIDACION: esLiquidacion ? 1 : 0,
      // Saldo de préstamos al personal por descontar en la liquidación (soles); el concepto lo limita a lo que se le paga
      SALDO_PRESTAMO_PERSONAL: saldoPrestamoPersonal.get(Number(personal.id)) || 0,
      PROV_ACUM_GRATIFICACION: provisionAcumulada.get(Number(personal.id))?.GRATIFICACION || 0,
      PROV_ACUM_BONIFICACION: provisionAcumulada.get(Number(personal.id))?.BONIFICACION || 0,
      PROV_ACUM_CTS: provisionAcumulada.get(Number(personal.id))?.CTS || 0,
      PROV_ACUM_VACACIONES: provisionAcumulada.get(Number(personal.id))?.VACACIONES || 0,
      // 1 = trabajador cancelatorio: sus beneficios se liquidan en cada boleta (conceptos *_CANCELATORIA) y no se provisionan ni generan vacaciones
      ES_CANCELATORIO: !contrato.esLocacionServicios && personal.tipoContrato?.liquidaBeneficiosEnCadaPago ? 1 : 0,
      ES_OBRERO: personal.esObrero ? 1 : 0,
      ES_PESCADOR: esPescador ? 1 : 0,
      TIENE_ASIGNACION_FAMILIAR: personal.tieneAsignacionFamiliar ? 1 : 0,
      APLICA_SCTR: personal.aplicaSctr ? 1 : 0,
      TIENE_PENSION: 0, ES_ONP: 0, PENSION_APORTE: 0, PENSION_SEGURO: 0, PENSION_COMISION: 0, REM_MAX_ASEGURABLE: 0,
      BASE_AFP: 0, BASE_ESSALUD: 0, BASE_QUINTA: 0, BASE_QUINTA_ORDINARIA: 0, BASE_SCTR: 0,
      BASE_GRATIFICACION: basesPrevias.get(Number(personal.id))?.gratificacion || 0,
      BASE_CTS: basesPrevias.get(Number(personal.id))?.cts || 0,
      BASE_VACACIONES: basesPrevias.get(Number(personal.id))?.vacaciones || 0,
      // Equivalente MENSUAL de cada base (base del periodo / días × días del mes): la gratificación, la CTS y las vacaciones se calculan
      // sobre la remuneración mensual aunque la planilla sea semanal o la persona haya ingresado a mitad de mes
      BASE_GRATIFICACION_MENSUAL: 0, BASE_CTS_MENSUAL: 0, BASE_VACACIONES_MENSUAL: 0,
      PAGA_GRATIFICACION: semestre ? 1 : 0,
      MESES_GRATIFICACION: semestre ? mesesCompletosGratificacion(semestre, personal, contrato) : 0,
      TOTAL_INGRESOS: 0, TOTAL_DESCUENTOS: 0,
      DIAS_BASE_MES: baseDias,
      PERIODICIDAD_DIAS: planilla.periodicidadDias || 0,
      MES: mes,
      ANIO: anio,
      INGRESOS_ANTERIORES_5TA: historialQuinta.get(Number(personal.id))?.ingresos || 0,
      RETENCIONES_ANTERIORES_5TA: historialQuinta.get(Number(personal.id))?.retenciones || 0,
    };

    // Las locaciones de servicio no tienen sistema de pensiones
    if (personal.entidadPensionId && !contrato.esLocacionServicios) {
      const entidad = entidadPorId.get(Number(personal.entidadPensionId));
      const tarifa = tarifaPorEntidad.get(Number(personal.entidadPensionId));
      if (!tarifa) {
        throw new ValidationError(
          `${entidad?.descripcion || 'La entidad de pensión'} de ${nombrePersonal(personal)} no tiene una tarifa vigente al ${fechaFin.toISOString().slice(0, 10)}. Regístrela en Entidades de Pensión.`,
        );
      }
      variables.TIENE_PENSION = 1;
      variables.ES_ONP = entidad?.esOnp ? 1 : 0;
      variables.PENSION_APORTE = Number(tarifa.porcentajeAporte);
      variables.PENSION_SEGURO = Number(tarifa.porcentajeSeguro);
      variables.PENSION_COMISION = porcentajeComision(personal, tarifa, entidad);
      variables.REM_MAX_ASEGURABLE = Number(tarifa.remuneracionMaximaAsegurable || 0);
    }

    const filas = [];
    for (const concepto of conceptos) {
      const contexto = `Concepto ${concepto.codigo} (${nombrePersonal(personal)})`;
      try {
        // Liquidación: de los ingresos solo rigen los beneficios truncos; los descuentos y aportes (AFP/ONP, 5.ª, EsSalud) se calculan sobre ellos
        if (esLiquidacion && !concepto.esDescuento && !concepto.esAporteEmpleador && !/ES_LIQUIDACION/i.test(concepto.condicionAplica || '')) continue;
        if (concepto.condicionAplica && !evaluarFormula(concepto.condicionAplica, variables)) continue;

        let monto;
        if (concepto.claveMotor) {
          const rutina = RUTINAS_PLANILLA[concepto.claveMotor];
          if (!rutina) throw new Error(`usa la rutina "${concepto.claveMotor}", que el sistema aún no tiene`);
          monto = rutina(variables);
        } else if (concepto.formula) {
          monto = evaluarFormula(concepto.formula, variables);
        } else {
          monto = 0; // Manual: la jefa de personal escribe el valor con una corrección
        }
        monto = redondear(monto);
        variables[`MONTO_${String(concepto.codigo).toUpperCase()}`] = monto;
        if (monto === 0 && !concepto.esManual) continue;

        const naturaleza = naturalezaDe(concepto);
        if (naturaleza === 'INGRESO') {
          variables.TOTAL_INGRESOS += monto;
          if (concepto.afectaAfpOnp) variables.BASE_AFP += monto;
          if (concepto.afectaEssalud) variables.BASE_ESSALUD += monto;
          if (concepto.afectaQuintaCategoria) {
            variables.BASE_QUINTA += monto;
            // Los conceptos recurrentes del contrato son la remuneración ordinaria que se proyecta al resto del año
            if (concepto.esRecurrente) variables.BASE_QUINTA_ORDINARIA += monto;
          }
          if (concepto.afectaSctr) variables.BASE_SCTR += monto;
          if (concepto.cuentaParaGratificacion) variables.BASE_GRATIFICACION += monto;
          if (concepto.cuentaParaCts) variables.BASE_CTS += monto;
          if (concepto.cuentaParaVacaciones) variables.BASE_VACACIONES += monto;
          const aMensual = (base) => (variables.DIAS > 0 ? (base / variables.DIAS) * baseDias : 0);
          variables.BASE_GRATIFICACION_MENSUAL = aMensual(variables.BASE_GRATIFICACION);
          variables.BASE_CTS_MENSUAL = aMensual(variables.BASE_CTS);
          variables.BASE_VACACIONES_MENSUAL = aMensual(variables.BASE_VACACIONES);
        } else if (naturaleza === 'DESCUENTO') {
          variables.TOTAL_DESCUENTOS += monto;
        }
        filas.push({
          conceptoPlanillaId: concepto.id,
          descripcion: concepto.descripcion,
          naturaleza,
          monto,
        });
      } catch (err) {
        if (err instanceof ValidationError) throw err;
        throw new ValidationError(`${contexto}: ${err.message}.`);
      }
    }

    const suma = (naturaleza) => redondear(filas.filter((f) => f.naturaleza === naturaleza).reduce((total, f) => total + f.monto, 0));
    const totalIngresos = suma('INGRESO');
    const totalDescuentos = suma('DESCUENTO');
    boletas.push({
      personalId: personal.id,
      contratoPersonalId: contrato.id,
      esObrero: Boolean(personal.esObrero) && !esPescador,
      esPescador,
      // Jornalero: días laborados más domingos y feriados pagados; los demás: días cubiertos menos suspensiones y faltas
      diasTrabajados:
        asistencia && contrato.esJornal
          ? asistencia.laborados + (asistencia.laborados > 0 ? asistencia.descansos : 0)
          : Math.max(0, diasCubiertos - diasNoLaborados - diasSubsidiados),
      diasMes: mesCalendario ? baseDias : null,
      diasNoLaborados,
      diasSubsidiados,
      horasJornada,
      suspensiones: suspensiones.map((s) => ({
        suspensionLaboralId: s.suspensionLaboralId,
        tipoSuspensionLaboralId: s.tipoSuspensionLaboralId,
        fechaInicio: s.fechaInicio,
        fechaFin: s.fechaFin,
        dias: s.dias,
      })),
      // Liquidación: la boleta guarda la remuneración mensual COMPLETA del contrato (RMV del documento de liquidación), no lo calculado por días
      remuneracionBasica: esLiquidacion ? Number(contrato.remuneracionBasica) : basico,
      totalIngresos,
      totalDescuentos,
      totalAportesEmpleador: suma('APORTE'),
      totalNeto: redondear(totalIngresos - totalDescuentos),
      conceptos: filas,
    });
  }

  // Un solo mensaje con todo lo que la jefa de personal debe completar antes de liquidar
  if (problemasAsistencia.sinHorario.length > 0) {
    throw new ValidationError(
      `Sin horario de trabajo asignado: ${problemasAsistencia.sinHorario.slice(0, 8).join('; ')}${problemasAsistencia.sinHorario.length > 8 ? '; ...' : ''}. Asígneles un horario en Planillas → Asistencia → Horarios de trabajo y genere la planilla de nuevo.`,
    );
  }
  if (problemasAsistencia.sinResolver.length > 0) {
    throw new ValidationError(
      `Hay días laborables sin asistencia que la jefa de personal debe resolver (injustificada, compensada con horas o vacaciones, o viaje de comisión): ${problemasAsistencia.sinResolver.slice(0, 8).join('; ')}${problemasAsistencia.sinResolver.length > 8 ? '; ...' : ''}. Resuélvalos en "Días laborados por trabajador" → Faltas por resolver y genere la planilla de nuevo.`,
    );
  }
  if (boletas.length === 0) {
    throw new ValidationError('Ningún contrato tiene días trabajados dentro del periodo indicado.');
  }
  return boletas;
}
