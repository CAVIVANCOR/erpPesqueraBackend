import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';
import { TIPO_LIBRO } from '../../utils/tiposLibroContable.js';
import { ESTADO_PERIODO_CONTABLE, ESTADO_ASIENTO_CONTABLE } from '../../utils/estados.constants.js';
import {
  ESTADO_PLANILLA,
  ESTADO_DEUDA_TRIBUTARIA_PENDIENTE,
  MODULO_RECURSOS_HUMANOS_ID,
  MODELO_ORIGEN_PLANILLA,
  CUENTA_CARGAS_IMPUTABLES,
  CODIGOS_AJUSTE_PAGO,
} from '../../utils/planilla.constants.js';
import periodoContableService from '../Contabilidad/periodoContable.service.js';
import cronogramaVencimientoService from './cronogramaVencimiento.service.js';
import { acumularLineas, incluirTrabajadoresParaContabilidad } from './planilla/planillaConceptosMensuales.js';
import { calcularProvisionesDelMes, armarAsientosDeProvision, cuentasDeBeneficio, saldosDeBeneficio, ASIENTO_DE_BENEFICIO } from './provisionBeneficio.service.js';

// Conceptos de la planilla de liquidación y el beneficio que cada uno paga (lo ya provisionado se netea contra su cuenta por pagar)
const BENEFICIO_DE_CONCEPTO_TRUNCO = { VACACIONES_TRUNCAS: 'VACACIONES', GRATIFICACION_TRUNCA: 'GRATIFICACION', BONIF_TRUNCA: 'BONIFICACION', CTS_TRUNCA: 'CTS' };

/** Crea un asiento automático del origen Planillas con sus detalles (se usa para cada asiento independiente de provisión) */
const crearAsientoDePlanillas = async (tx, { empresaId, periodo, fechaContable, glosa, asiento, moneda, submodulo, estadoAsiento, usuarioId }) => {
  const ultimo = await tx.asientoContable.findFirst({ where: { empresaId, periodoContableId: periodo.id }, orderBy: { correlativo: 'desc' } });
  const correlativo = ultimo ? Number(ultimo.correlativo) + 1 : 1;
  return tx.asientoContable.create({
    data: {
      empresaId, periodoContableId: periodo.id,
      numeroAsiento: `ASI-${fechaContable.getUTCFullYear()}-${String(correlativo).padStart(6, '0')}`,
      correlativo, fechaAsiento: fechaContable, glosa,
      tipoLibro: 'FISCAL', tipoLibroId: TIPO_LIBRO.PLANILLAS, esGerencial: false, esSaldoInicial: false,
      origenAsiento: 'AUTOMATICO', submoduloOrigenId: submodulo.id, procesoOrigenId: null, estadoId: estadoAsiento.id,
      totalDebe: asiento.totalDebe, totalHaber: asiento.totalHaber, diferencia: 0, estaCuadrado: asiento.totalDebe === asiento.totalHaber,
      monedaId: moneda.id, tipoCambio: 1, creadoPor: usuarioId,
      detalles: {
        create: asiento.lineas.map((l, indice) => ({
          numeroLinea: indice + 1, planCuentaId: l.cuentaId, glosa: l.glosa || glosa, centroCostoId: l.centroCostoId ?? null, debe: l.debe, haber: l.haber, monedaId: moneda.id, tipoCambio: 1,
          debeMonedaExtranjera: null, haberMonedaExtranjera: null, submoduloOrigenLineaId: submodulo.id, procesoOrigenLineaId: null, creadoPor: usuarioId,
        })),
      },
    },
  });
};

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

/** Glosa del asiento de destino del mes: también es la forma de encontrarlo al revertir el cierre (el cierre no guarda su id). */
const glosaDestino = (mes, anio, claveProvision = null) =>
  claveProvision ? `DESTINO DE PROVISION DE ${claveProvision} ${nombreMes(mes)}/${anio}` : `DESTINO DE PLANILLAS ${nombreMes(mes)}/${anio}`;

/**
 * Gasto por naturaleza (cuentas de clase 6) de cada trabajador a partir del detalle del asiento consolidado: ya descuenta la provisión aplicada en
 * vacaciones y liquidaciones. El ajuste de pago no es costo y se excluye. Devuelve céntimos por personalId.
 */
const gastoDelConsolidado = async (origenes) => {
  const idsCuenta = [...new Set(origenes.map((o) => Number(o.cuentaId)))];
  const plan = idsCuenta.length ? await prisma.planCuentasContable.findMany({ where: { id: { in: idsCuenta } }, select: { id: true, codigoCuenta: true } }) : [];
  const esGasto = new Map(plan.map((c) => [Number(c.id), String(c.codigoCuenta).startsWith('6')]));
  const gasto = new Map();
  for (const o of origenes) {
    if (!esGasto.get(Number(o.cuentaId)) || CODIGOS_AJUSTE_PAGO.includes(o.conceptoCodigo)) continue;
    gasto.set(Number(o.personalId), (gasto.get(Number(o.personalId)) || 0) + o.centimos);
  }
  return gasto;
};

/**
 * ASIENTOS DE DESTINO POR TRABAJADOR. Cada asiento de gasto del cierre (el consolidado y cada provisión: gratificaciones, CTS y vacaciones) tiene su propio
 * asiento de destino independiente: el gasto por naturaleza (62/63) de cada trabajador se traslada a SU centro de costo (ficha de Personal): Debe la cuenta
 * contable del centro de costo / Haber 791101 cargas imputables. Un trabajador sin centro de costo, o con un centro sin cuenta, bloquea el cierre y se
 * informa por su nombre. Un gasto negativo invierte sus líneas.
 */
const armarAsientoDestino = async ({ trabajadores, gastoPorTrabajador, glosa, clave }) => {
  const personas = new Map(trabajadores.map((t) => [Number(t.personalId), t.personal]));

  const faltantes = [];
  const cuentaImputable = await prisma.planCuentasContable.findFirst({ where: { codigoCuenta: CUENTA_CARGAS_IMPUTABLES, activo: true }, select: { id: true, codigoCuenta: true, nombreCuenta: true } });
  const candidatos = [...gastoPorTrabajador.entries()].filter(([, centimos]) => centimos !== 0);
  if (candidatos.length > 0 && !cuentaImputable) faltantes.push(`la cuenta ${CUENTA_CARGAS_IMPUTABLES} (cargas imputables) no existe o está inactiva en el plan de cuentas`);
  const idsCentro = [...new Set(candidatos.map(([id]) => personas.get(id)?.centroCosto?.cuentaContableId).filter(Boolean).map(Number))];
  const cuentasCentro = idsCentro.length ? await prisma.planCuentasContable.findMany({ where: { id: { in: idsCentro } }, select: { id: true, codigoCuenta: true, nombreCuenta: true } }) : [];
  const infoCentro = new Map(cuentasCentro.map((c) => [Number(c.id), c]));

  const lineas = [];
  const sinCentro = [];
  const sinCuenta = [];
  for (const [personalId, centimos] of candidatos.sort((a, b) => String(personas.get(a[0])?.apellidos).localeCompare(String(personas.get(b[0])?.apellidos)))) {
    const persona = personas.get(personalId);
    const nombre = `${persona?.apellidos || ''} ${persona?.nombres || ''}`.trim() || `Personal ${personalId}`;
    const centro = persona?.centroCosto;
    if (!centro) { sinCentro.push(nombre); continue; }
    if (!centro.cuentaContableId) { sinCuenta.push(`${nombre} (${centro.Nombre})`); continue; }
    if (!cuentaImputable) continue;
    const cuentaCentro = infoCentro.get(Number(centro.cuentaContableId));
    const importe = Math.abs(centimos) / 100;
    const gl = `${glosa} - ${nombre}`;
    const base = { personalId, trabajador: nombre, centroCostoId: centro.id, centroCosto: centro.Nombre, glosa: gl };
    lineas.push({ ...base, cuentaId: Number(centro.cuentaContableId), codigoCuenta: cuentaCentro?.codigoCuenta, nombreCuenta: cuentaCentro?.nombreCuenta, debe: centimos > 0 ? importe : 0, haber: centimos < 0 ? importe : 0 });
    lineas.push({ ...base, cuentaId: Number(cuentaImputable.id), codigoCuenta: cuentaImputable.codigoCuenta, nombreCuenta: cuentaImputable.nombreCuenta, debe: centimos < 0 ? importe : 0, haber: centimos > 0 ? importe : 0 });
  }
  if (sinCentro.length) faltantes.push(`sin centro de costo en su ficha de Personal: ${sinCentro.join(', ')}`);
  if (sinCuenta.length) faltantes.push(`su centro de costo no tiene cuenta contable: ${sinCuenta.join(', ')}`);
  const totalDebe = lineas.reduce((s, l) => s + Math.round(l.debe * 100), 0) / 100;
  const totalHaber = lineas.reduce((s, l) => s + Math.round(l.haber * 100), 0) / 100;
  return { clave, glosa, lineas, totalDebe, totalHaber, faltantes };
};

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
    // La planilla gerencial no se contabiliza en el cierre mensual: su asiento nace al pagar (DEBE 621104 / HABER banco) en el libro gerencial
    where: { empresaId, tipoPlanilla: { not: 'GERENCIAL' }, fechaFin: { gte: desde, lt: hasta } },
    select: { id: true, descripcion: true, estadoId: true, fechaFin: true, cierrePlanillaId: true, tipoPlanilla: true },
    orderBy: { fechaFin: 'asc' },
  });
  const aprobadas = planillas.filter((p) => Number(p.estadoId) === ESTADO_PLANILLA.APROBADO_GERENCIA);
  const trabajadores = aprobadas.length
    ? await prisma.planillaTrabajador.findMany({
        where: { planillaId: { in: aprobadas.map((p) => p.id) } },
        include: incluirTrabajadoresParaContabilidad,
      })
    : [];
  // El asiento del cierre es el ÚNICO de la planilla del mes (criterio de la contadora): incluye sueldos, retenciones, aportes y liquidaciones
  const acumulado = acumularLineas(trabajadores, () => true);
  // Los ajustes del cierre (neteo de provisiones, adelantos de vacaciones) también se anotan por trabajador para que el detalle explique el total de cada cuenta
  const nombrePersonal = new Map(trabajadores.map((t) => [Number(t.personalId), `${t.personal?.apellidos || ''} ${t.personal?.nombres || ''}`.trim()]));
  // Lo que cada trabajador tiene pagado con su PROVISIÓN acumulada (vacaciones gozadas y beneficios de liquidación): reduce el gasto del asiento pero no sus
  // ingresos de boleta. Se informa para conciliar el detalle contra las boletas (ingresos + aportes - provisión aplicada = gasto del detalle).
  acumulado.aplicadoProvision = new Map();
  const sumarAplicadoProvision = (personalId, centimos) =>
    acumulado.aplicadoProvision.set(Number(personalId), (acumulado.aplicadoProvision.get(Number(personalId)) || 0) + centimos);
  // aplicada = true marca la parte del Debe del pasivo que cancela la PROVISIÓN (vacaciones gozadas, beneficios de liquidación). Esa parte se presenta
  // en BRUTO en el asiento (Debe: provisión aplicada / Haber: la obligación con el trabajador) y no netea contra la obligación de la misma cuenta.
  acumulado.aplicadoPorCuenta = new Map();
  const anotarOrigen = (personalId, cuentaId, centimos, aplicada = false) => {
    acumulado.origenes.push({ personalId: Number(personalId), trabajador: nombrePersonal.get(Number(personalId)) || `Personal ${personalId}`, cuentaId, centimos, aplicada });
    if (aplicada) acumulado.aplicadoPorCuenta.set(cuentaId, (acumulado.aplicadoPorCuenta.get(cuentaId) || 0) + centimos);
  };
  // Planillas aprobadas con el criterio anterior (un asiento por planilla): contabilizarlas de nuevo duplicaría el gasto
  const submoduloPlanilla = await prisma.submoduloSistema.findFirst({ where: { nombreModeloOrigen: MODELO_ORIGEN_PLANILLA, activo: true }, select: { id: true } });
  const conAsientoPropio = submoduloPlanilla && aprobadas.length
    ? await prisma.asientoContable.findMany({ where: { submoduloOrigenId: submoduloPlanilla.id, procesoOrigenId: { in: aprobadas.map((p) => p.id) } }, select: { procesoOrigenId: true } })
    : [];

  // Provisiones del mes (asientos independientes): solo con las planillas ORDINARIAS; quien se liquida en el mes no se provisiona (va en su liquidación)
  const esLiquidacion = new Set(aprobadas.filter((p) => p.tipoPlanilla === 'LIQUIDACION').map((p) => Number(p.id)));
  const liquidados = new Set(trabajadores.filter((t) => esLiquidacion.has(Number(t.planillaId))).map((t) => Number(t.personalId)));
  // Liquidaciones: lo ya provisionado se netea. El gasto de cada beneficio trunco es solo la parte NO provisionada; el resto cancela la provisión
  // (Debe a la cuenta por pagar del beneficio), porque ya se gastó en los meses anteriores.
  const aplicacionesLiquidacion = [];
  if (liquidados.size > 0) {
    const acumuladas = await prisma.provisionBeneficio.findMany({
      where: { personalId: { in: [...liquidados] }, planillaLiquidacionId: null },
      select: { personalId: true, tipoBeneficio: true, monto: true, esAplicacion: true },
    });
    const provisionado = new Map();
    for (const f of acumuladas) provisionado.set(`${f.personalId}|${f.tipoBeneficio}`, (provisionado.get(`${f.personalId}|${f.tipoBeneficio}`) || 0) + (f.esAplicacion ? -1 : 1) * Number(f.monto));
    const cacheCuentas = new Map();
    for (const boleta of trabajadores.filter((t) => esLiquidacion.has(Number(t.planillaId)))) {
      const categoria = boleta.esPescador ? 'pescador' : boleta.esObrero ? 'obrero' : 'empleado';
      for (const fila of boleta.conceptos) {
        const tipoBeneficio = BENEFICIO_DE_CONCEPTO_TRUNCO[String(fila.conceptoPlanilla?.codigo || '').toUpperCase()];
        if (!tipoBeneficio) continue;
        const clave = `${boleta.personalId}|${tipoBeneficio}`;
        const saldoBeneficio = provisionado.get(clave) || 0;
        const cuentas = await cuentasDeBeneficio(prisma, tipoBeneficio, categoria, cacheCuentas);
        // Saldo NEGATIVO de vacaciones = adelanto que el trabajador no llegó a ganar: la liquidación paga menos (se descuenta) y el activo 141211
        // se cancela contra el gasto de vacaciones, que recién ahora se devenga.
        if (tipoBeneficio === 'VACACIONES' && saldoBeneficio < 0 && cuentas) {
          const adelanto = await cuentasDeBeneficio(prisma, 'ADELANTO_VACACIONES', categoria, cacheCuentas);
          if (adelanto) {
            const centimosAdelanto = Math.round(-saldoBeneficio * 100);
            acumulado.netoPorCuenta.set(cuentas.gastoId, (acumulado.netoPorCuenta.get(cuentas.gastoId) || 0) + centimosAdelanto);
            acumulado.netoPorCuenta.set(adelanto.gastoId, (acumulado.netoPorCuenta.get(adelanto.gastoId) || 0) - centimosAdelanto);
            anotarOrigen(boleta.personalId, cuentas.gastoId, centimosAdelanto);
            anotarOrigen(boleta.personalId, adelanto.gastoId, -centimosAdelanto);
          }
        }
        const aplicado = Math.max(0, Math.min(Number(fila.monto), saldoBeneficio));
        provisionado.set(clave, saldoBeneficio - aplicado);
        if (!cuentas || aplicado <= 0) continue;
        const centimos = Math.round(aplicado * 100);
        acumulado.netoPorCuenta.set(cuentas.gastoId, (acumulado.netoPorCuenta.get(cuentas.gastoId) || 0) - centimos);
        acumulado.netoPorCuenta.set(cuentas.pasivoId, (acumulado.netoPorCuenta.get(cuentas.pasivoId) || 0) + centimos);
        anotarOrigen(boleta.personalId, cuentas.gastoId, -centimos);
        anotarOrigen(boleta.personalId, cuentas.pasivoId, centimos, true);
        sumarAplicadoProvision(boleta.personalId, centimos);
      }
      aplicacionesLiquidacion.push({ personalId: Number(boleta.personalId), planillaId: Number(boleta.planillaId) });
    }
  }

  const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { regimenLaboralId: true } });
  const filasProvision = await calcularProvisionesDelMes(trabajadores.filter((t) => !esLiquidacion.has(Number(t.planillaId))), {
    regimenLaboralId: empresa?.regimenLaboralId, fechaFinMes: new Date(hasta.getTime() - 86400000), excluirPersonalIds: liquidados,
  });
  // VACACIONES GOZADAS: la remuneración vacacional pagada en las planillas del mes no es un gasto nuevo, porque ya se provisionó mes a mes.
  // Se netea contra el saldo de la provisión del trabajador (cuenta corriente: provisiones menos vacaciones pagadas); lo que exceda es un
  // ADELANTO (activo 141211, configurado en el concepto ADELANTO_VACACIONES) que se compensa con la provisión que el trabajador gane después.
  const categoriaDe = (t) => (t.esPescador ? 'pescador' : t.esObrero ? 'obrero' : 'empleado');
  const vacacionesGozadas = new Map();
  for (const t of trabajadores) {
    if (esLiquidacion.has(Number(t.planillaId)) || liquidados.has(Number(t.personalId))) continue;
    if (t.personal?.tipoContrato?.liquidaBeneficiosEnCadaPago || t.contratoPersonal?.liquidaBeneficiosEnBoleta) continue;
    for (const c of t.conceptos) {
      if (String(c.conceptoPlanilla?.codigo || '').toUpperCase() !== 'VACACIONES') continue;
      const actual = vacacionesGozadas.get(Number(t.personalId)) || { monto: 0, categoria: categoriaDe(t) };
      actual.monto += Number(c.monto);
      vacacionesGozadas.set(Number(t.personalId), actual);
    }
  }
  const provisionVacaciones = new Map(filasProvision.filter((f) => f.tipoBeneficio === 'VACACIONES').map((f) => [Number(f.personalId), f]));
  const idsVacaciones = [...new Set([...vacacionesGozadas.keys(), ...provisionVacaciones.keys()])];
  const saldosVacaciones = idsVacaciones.length ? await saldosDeBeneficio(prisma, idsVacaciones, 'VACACIONES') : new Map();
  const lineasExtra = [];
  const aplicacionesVacaciones = [];
  const faltantesVacaciones = new Set();
  const cacheVacaciones = new Map();
  let personalDelAjuste = null;
  const ajustar = (cuentaId, centimos, aplicada = false) => {
    acumulado.netoPorCuenta.set(cuentaId, (acumulado.netoPorCuenta.get(cuentaId) || 0) + centimos);
    anotarOrigen(personalDelAjuste, cuentaId, centimos, aplicada);
  };
  for (const personalId of idsVacaciones) {
    personalDelAjuste = personalId;
    const gozada = vacacionesGozadas.get(personalId);
    const categoria = gozada?.categoria || provisionVacaciones.get(personalId)?.categoria;
    const previo = saldosVacaciones.get(personalId) || 0;
    const provisionDelMes = provisionVacaciones.get(personalId)?.monto || 0;
    const pagado = Math.round((gozada?.monto || 0) * 100) / 100;
    const compensacion = previo < 0 ? Math.min(provisionDelMes, -previo) : 0;
    if (pagado <= 0 && compensacion <= 0) continue;
    const vacaciones = await cuentasDeBeneficio(prisma, 'VACACIONES', categoria, cacheVacaciones);
    const adelanto = await cuentasDeBeneficio(prisma, 'ADELANTO_VACACIONES', categoria, cacheVacaciones);
    const aplicado = Math.round(Math.max(0, Math.min(pagado, previo + provisionDelMes)) * 100) / 100;
    const exceso = Math.round((pagado - aplicado) * 100) / 100;
    if (!vacaciones || ((exceso > 0 || compensacion > 0) && !adelanto)) {
      faltantesVacaciones.add(`${!vacaciones ? 'Vacaciones' : 'Adelanto de vacaciones (concepto ADELANTO_VACACIONES)'} (${categoria})`);
      continue;
    }
    if (compensacion > 0) {
      // Provisión del mes que repone el adelanto anterior: Debe provisión por pagar / Haber adelanto (activo), dentro del asiento de vacaciones
      lineasExtra.push({ clave: 'VACACIONES', cuentaId: vacaciones.pasivoId, centimos: Math.round(compensacion * 100) });
      lineasExtra.push({ clave: 'VACACIONES', cuentaId: adelanto.gastoId, centimos: -Math.round(compensacion * 100) });
    }
    if (aplicado > 0) {
      ajustar(vacaciones.gastoId, -Math.round(aplicado * 100));
      ajustar(vacaciones.pasivoId, Math.round(aplicado * 100), true);
      sumarAplicadoProvision(personalId, Math.round(aplicado * 100));
    }
    if (exceso > 0) {
      ajustar(vacaciones.gastoId, -Math.round(exceso * 100));
      ajustar(adelanto.gastoId, Math.round(exceso * 100));
    }
    if (pagado > 0) aplicacionesVacaciones.push({ personalId, monto: pagado });
  }
  const armado = await armarAsientosDeProvision(prisma, filasProvision, `${nombreMes(mes)}/${anio}`, lineasExtra);
  const provisiones = { filas: filasProvision, asientos: armado.asientos, faltantes: [...armado.faltantes, ...faltantesVacaciones] };
  // Un asiento de destino por cada asiento de gasto: el consolidado y cada provisión (agrupada como su asiento: gratificaciones con su bonificación, CTS, vacaciones)
  const destinos = [];
  if (aprobadas.length) {
    destinos.push(await armarAsientoDestino({ trabajadores, gastoPorTrabajador: await gastoDelConsolidado(acumulado.origenes), glosa: glosaDestino(mes, anio), clave: 'PLANILLAS' }));
    for (const grupo of provisiones.asientos) {
      const gasto = new Map();
      for (const f of filasProvision) {
        if (ASIENTO_DE_BENEFICIO[f.tipoBeneficio] !== grupo.clave) continue;
        gasto.set(Number(f.personalId), (gasto.get(Number(f.personalId)) || 0) + Math.round(Number(f.monto) * 100));
      }
      destinos.push(await armarAsientoDestino({ trabajadores, gastoPorTrabajador: gasto, glosa: glosaDestino(mes, anio, grupo.clave), clave: grupo.clave }));
    }
  }
  return { destinos, planillas, aprobadas, trabajadores, provisiones, aplicacionesLiquidacion, aplicacionesVacaciones, planillasConAsientoPropio: new Set(conAsientoPropio.map((a) => Number(a.procesoOrigenId))), ...acumulado };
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
  const { planillas, aprobadas, netoPorCuenta, haberTributario, sinCuentas, planillasConAsientoPropio, provisiones } = datos;
  const bloqueos = [];
  if (provisiones?.faltantes?.length) {
    bloqueos.push(`Faltan las cuentas contables de las provisiones de: ${provisiones.faltantes.join(', ')}. Configúrelas en Conceptos de Planilla (GRATIFICACION, BONIFICACION_EXTRAORDINARIA, CTS_CANCELATORIA y VACACIONES).`);
  }
  const faltantesDestino = [...new Set((datos.destinos || []).flatMap((d) => d.faltantes))];
  if (faltantesDestino.length) {
    bloqueos.push(`Falta el destino por centro de costo: ${faltantesDestino.join('; ')}. Corríjalo en la ficha de Personal (centro de costo) o en el centro de costo (cuenta contable).`);
  }
  const conAsientoPropio = planillas.filter((p) => planillasConAsientoPropio?.has(Number(p.id)));
  if (conAsientoPropio.length > 0) {
    bloqueos.push(`Hay planilla(s) del mes con su propio asiento del criterio anterior: ${conAsientoPropio.map((p) => p.descripcion).join('; ')}. Revierta su aprobación y vuelva a aprobarlas: ahora el asiento se genera solo al cerrar el mes.`);
  }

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

  // Presentación de la contadora: la provisión que cancelan las vacaciones gozadas y las liquidaciones va en BRUTO. La cuenta del pasivo (ej. 411501)
  // lleva Debe = provisión aplicada y Haber = obligación con el trabajador, en vez de netear ambas a cero. El saldo de la cuenta no cambia
  // (Debe - Haber = neto); solo se muestra el movimiento completo, como en el asiento de provisión de planillas de la contadora.
  const lineas = [...netoPorCuenta.entries()]
    .flatMap(([cuentaId, neto]) => {
      const aplicado = datos.aplicadoPorCuenta?.get(cuentaId) || 0;
      const base = { cuentaId, codigoCuenta: infoCuenta.get(cuentaId)?.codigoCuenta, nombreCuenta: infoCuenta.get(cuentaId)?.nombreCuenta };
      if (aplicado > 0 && aplicado - neto >= 0) return [{ ...base, debe: aplicado / 100, haber: 0 }, { ...base, debe: 0, haber: (aplicado - neto) / 100 }];
      if (neto === 0) return [];
      return [{ ...base, debe: neto > 0 ? neto / 100 : 0, haber: neto < 0 ? -neto / 100 : 0 }];
    })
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
    lineas, deudas, totalDebe, totalHaber,
    // Conciliación por trabajador contra sus boletas del mes: ingresos, descuentos, aportes del empleador y provisión aplicada (en soles)
    conciliacion: (() => {
      const porPersonal = new Map();
      for (const t of datos.trabajadores || []) {
        const previo = porPersonal.get(Number(t.personalId)) || { personalId: Number(t.personalId), trabajador: `${t.personal?.apellidos || ''} ${t.personal?.nombres || ''}`.trim(), ingresos: 0, descuentos: 0, aportes: 0 };
        previo.ingresos += Number(t.totalIngresos);
        previo.descuentos += Number(t.totalDescuentos);
        previo.aportes += Number(t.totalAportesEmpleador);
        porPersonal.set(Number(t.personalId), previo);
      }
      return [...porPersonal.values()].map((p) => ({ ...p, ingresos: Math.round(p.ingresos * 100) / 100, descuentos: Math.round(p.descuentos * 100) / 100, aportes: Math.round(p.aportes * 100) / 100, provisionAplicada: (datos.aplicadoProvision?.get(p.personalId) || 0) / 100 }));
    })(),
    // Detalle del asiento por trabajador y cuenta (matriz del Excel): la suma por cuenta coincide con la línea del asiento. Solo informativo.
    origenes: (() => {
      const agrupado = new Map();
      for (const o of datos.origenes || []) {
        // La provisión aplicada se agrupa aparte: en el asiento va en bruto (Debe) y no se mezcla con la obligación de la misma cuenta
        const clave = `${o.personalId}|${o.cuentaId}|${o.aplicada ? 'A' : 'N'}`;
        const previo = agrupado.get(clave) || { personalId: o.personalId, trabajador: o.trabajador, codigoCuenta: infoCuenta.get(o.cuentaId)?.codigoCuenta, aplicada: Boolean(o.aplicada), centimos: 0 };
        previo.centimos += o.centimos;
        agrupado.set(clave, previo);
      }
      return [...agrupado.values()].filter((o) => o.centimos !== 0).map((o) => ({ personalId: o.personalId, trabajador: o.trabajador, codigoCuenta: o.codigoCuenta, aplicada: o.aplicada, monto: o.centimos / 100 }));
    })(),
    // Asientos independientes de provisión (gratificaciones, CTS y vacaciones) con su detalle por trabajador
    provisiones: { asientos: provisiones?.asientos || [], detalle: provisiones?.filas || [] },
    // Asientos independientes de destino por trabajador (Debe cuenta del centro de costo / Haber 791101): el del consolidado y uno por cada provisión
    destinos: (datos.destinos || []).map((d) => ({ clave: d.clave, glosa: d.glosa, lineas: d.lineas, totalDebe: d.totalDebe, totalHaber: d.totalHaber })),
    aplicacionesLiquidacion: datos.aplicacionesLiquidacion || [],
    aplicacionesVacaciones: datos.aplicacionesVacaciones || [],
    bloqueos, puedeContabilizar: bloqueos.length === 0,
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

        // Provisiones del mes: un asiento INDEPENDIENTE por grupo (gratificaciones con su bonificación, CTS y vacaciones) y su detalle por trabajador
        const asientoDeProvision = new Map();
        for (const grupo of resumen.provisiones.asientos) {
          const creado = await crearAsientoDePlanillas(tx, { empresaId, periodo, fechaContable, glosa: grupo.glosa, asiento: grupo, moneda, submodulo, estadoAsiento, usuarioId });
          asientoDeProvision.set(grupo.clave, creado.id);
        }
        // Destino por trabajador: asiento independiente (Debe cuenta del centro de costo / Haber 791101), ubicable por su glosa al revertir
        for (const destino of resumen.destinos) {
          if (destino.lineas.length === 0) continue;
          await crearAsientoDePlanillas(tx, { empresaId, periodo, fechaContable, glosa: destino.glosa, asiento: destino, moneda, submodulo, estadoAsiento, usuarioId });
        }
        for (const f of resumen.provisiones.detalle) {
          const datos = {
            empresaId, personalId: f.personalId, anio, mes, tipoBeneficio: f.tipoBeneficio, base: f.base, monto: f.monto,
            esSaldoInicial: false, cierrePlanillaId: nuevo.id, asientoContableId: asientoDeProvision.get(ASIENTO_DE_BENEFICIO[f.tipoBeneficio]) ?? null,
          };
          await tx.provisionBeneficio.upsert({
            where: { personalId_anio_mes_tipoBeneficio_esAplicacion: { personalId: f.personalId, anio, mes, tipoBeneficio: f.tipoBeneficio, esAplicacion: false } },
            create: { ...datos, creadoPor: usuarioId, actualizadoPor: usuarioId },
            update: { ...datos, actualizadoPor: usuarioId },
          });
        }

        // Vacaciones gozadas pagadas en el mes: consumen la provisión del trabajador (el saldo puede quedar negativo = adelanto)
        for (const a of resumen.aplicacionesVacaciones) {
          const clave = { personalId: a.personalId, anio, mes, tipoBeneficio: 'VACACIONES', esAplicacion: true };
          const datos = { empresaId, ...clave, base: 0, monto: a.monto, esSaldoInicial: false, cierrePlanillaId: nuevo.id, asientoContableId: asientoDeProvision.get('VACACIONES') ?? null };
          await tx.provisionBeneficio.upsert({
            where: { personalId_anio_mes_tipoBeneficio_esAplicacion: clave },
            create: { ...datos, creadoPor: usuarioId, actualizadoPor: usuarioId },
            update: { ...datos, actualizadoPor: usuarioId },
          });
        }

        // Liquidaciones del mes: las provisiones del trabajador quedan aplicadas (neteadas) por su planilla de liquidación
        for (const a of resumen.aplicacionesLiquidacion) {
          await tx.provisionBeneficio.updateMany({ where: { personalId: a.personalId, planillaLiquidacionId: null }, data: { planillaLiquidacionId: a.planillaId, actualizadoPor: usuarioId } });
        }

        // Las deudas con el personal de las planillas del mes quedan ligadas al asiento consolidado (origen contable de lo que Caja paga)
        const conceptosConDeuda = await tx.planillaTrabajadorConcepto.findMany({
          where: { planillaTrabajador: { planillaId: { in: planillaIds } }, deudaConPersonalId: { not: null } },
          select: { deudaConPersonalId: true },
        });
        for (const deudaId of new Set(conceptosConDeuda.map((c) => Number(c.deudaConPersonalId)))) {
          await tx.deudaConPersonal.update({ where: { id: deudaId }, data: { asientosContables: { connect: { id: asiento.id } } } });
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

    // Provisiones del cierre: si una liquidación ya las aplicó no se puede deshacer el cierre; sus asientos deben seguir PENDIENTES
    const provisiones = await prisma.provisionBeneficio.findMany({ where: { cierrePlanillaId: id }, select: { id: true, asientoContableId: true, planillaLiquidacionId: true } });
    if (provisiones.some((p) => p.planillaLiquidacionId)) {
      throw new ConflictError(`No se puede revertir el cierre ${etiqueta}: una planilla de liquidación ya aplicó provisiones de este mes. Revierta primero esa liquidación.`);
    }
    const asientosProvision = await prisma.asientoContable.findMany({
      where: { id: { in: [...new Set(provisiones.map((p) => p.asientoContableId).filter(Boolean))] } },
      select: { id: true, numeroAsiento: true, estadoId: true },
    });
    const provisionAprobada = asientosProvision.find((a) => Number(a.estadoId) !== ESTADO_ASIENTO_CONTABLE.PENDIENTE);
    if (provisionAprobada) {
      throw new ConflictError(`No se puede revertir el cierre ${etiqueta}: el asiento de provisión ${provisionAprobada.numeroAsiento} ya no está PENDIENTE. Anúlelo primero en Contabilidad.`);
    }

    // Asiento de destino por trabajador: se ubica por su glosa dentro del período del cierre y debe seguir PENDIENTE
    const submoduloPlanilla = await prisma.submoduloSistema.findFirst({ where: { nombreModeloOrigen: MODELO_ORIGEN_PLANILLA, activo: true }, select: { id: true } });
    const asientosDestino = submoduloPlanilla
      ? await prisma.asientoContable.findMany({
          where: { empresaId: cierre.empresaId, periodoContableId: cierre.periodoContableId, submoduloOrigenId: submoduloPlanilla.id, AND: [{ glosa: { startsWith: 'DESTINO DE ' } }, { glosa: { endsWith: ` ${nombreMes(cierre.mes)}/${cierre.anio}` } }] },
          select: { id: true, numeroAsiento: true, estadoId: true },
        })
      : [];
    const destinoAprobado = asientosDestino.find((a) => Number(a.estadoId) !== ESTADO_ASIENTO_CONTABLE.PENDIENTE);
    if (destinoAprobado) {
      throw new ConflictError(`No se puede revertir el cierre ${etiqueta}: el asiento de destino ${destinoAprobado.numeroAsiento} ya no está PENDIENTE. Anúlelo primero en Contabilidad.`);
    }

    await prisma.$transaction(
      async (tx) => {
        const idsDestino = asientosDestino.map((a) => a.id);
        await tx.detalleAsientoContable.deleteMany({ where: { asientoContableId: { in: idsDestino } } });
        await tx.asientoContable.deleteMany({ where: { id: { in: idsDestino } } });
        // Las provisiones que las liquidaciones de este cierre habían aplicado vuelven a quedar disponibles
        await tx.provisionBeneficio.updateMany({ where: { planillaLiquidacion: { cierrePlanillaId: id } }, data: { planillaLiquidacionId: null, actualizadoPor: usuarioId } });
        await tx.provisionBeneficio.deleteMany({ where: { cierrePlanillaId: id } });
        const idsProvision = asientosProvision.map((a) => a.id);
        await tx.detalleAsientoContable.deleteMany({ where: { asientoContableId: { in: idsProvision } } });
        await tx.asientoContable.deleteMany({ where: { id: { in: idsProvision } } });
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
