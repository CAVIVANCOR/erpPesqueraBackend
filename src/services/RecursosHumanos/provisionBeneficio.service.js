import prisma from '../../config/prismaClient.js';
import { ValidationError } from '../../utils/errors.js';
import parametroLegalService from './parametroLegal.service.js';

/**
 * PROVISIONES MENSUALES DE BENEFICIOS SOCIALES (gratificación, bonificación extraordinaria, CTS y vacaciones).
 *
 * Criterio de la contadora: se contabilizan en ASIENTOS INDEPENDIENTES del asiento de planillas (uno para gratificaciones con su bonificación,
 * uno para CTS y uno para vacaciones), al cerrar el mes. Se guardan POR TRABAJADOR (ProvisionBeneficio) para poder netear la liquidación:
 * lo ya provisionado no se vuelve a gastar. Quien liquida beneficios en cada boleta (cancelatorio) no se provisiona, y quien se liquida en el
 * mes tampoco: su mes va dentro de la liquidación.
 *
 * Fórmulas de ley, sobre las remuneraciones computables del mes y con los parámetros legales vigentes del régimen laboral de la empresa:
 *   gratificación = base × 2 × GRATIFICACION_REMUNERACIONES / 12        bonificación = gratificación × BONIFICACION_EXTRAORDINARIA_PORCENTAJE / 100
 *   CTS = (base CTS + base gratificación × GRATIFICACION_REMUNERACIONES / 6) × (CTS_REMUNERACIONES_POR_ANIO / 12 + CTS_DIAS_REMUNERACION_POR_ANIO / 360)
 *   vacaciones = base × VACACIONES_DIAS / 360
 */

export const TIPOS_BENEFICIO = ['GRATIFICACION', 'BONIFICACION', 'CTS', 'VACACIONES'];

// Concepto de planilla cuyas cuentas contables (gasto y pasivo por categoría del trabajador) usa cada beneficio
// ADELANTO_VACACIONES: activo (141211) donde se registra la vacación pagada por encima de lo provisionado hasta que el trabajador la gane
const CONCEPTO_DE_CUENTAS = { GRATIFICACION: 'GRATIFICACION', BONIFICACION: 'BONIFICACION_EXTRAORDINARIA', CTS: 'CTS_CANCELATORIA', VACACIONES: 'VACACIONES', ADELANTO_VACACIONES: 'ADELANTO_VACACIONES' };

/**
 * Saldo de la cuenta corriente de un beneficio por trabajador: provisiones (y saldo inicial) menos lo aplicado (vacaciones gozadas pagadas),
 * sin contar lo que una liquidación ya cobró. Puede ser NEGATIVO: es el adelanto que el trabajador aún no ha ganado.
 */
export const saldosDeBeneficio = async (db, personalIds, tipoBeneficio) => {
  const filas = await db.provisionBeneficio.findMany({
    where: { personalId: { in: personalIds }, tipoBeneficio, planillaLiquidacionId: null },
    select: { personalId: true, monto: true, esAplicacion: true },
  });
  const saldos = new Map();
  for (const f of filas) saldos.set(Number(f.personalId), (saldos.get(Number(f.personalId)) || 0) + (f.esAplicacion ? -1 : 1) * Number(f.monto));
  return saldos;
};
// Asiento independiente en el que se contabiliza cada beneficio (la bonificación va con las gratificaciones)
export const ASIENTO_DE_BENEFICIO = { GRATIFICACION: 'GRATIFICACIONES', BONIFICACION: 'GRATIFICACIONES', CTS: 'CTS', VACACIONES: 'VACACIONES' };
export const ETIQUETA_BENEFICIO = { GRATIFICACION: 'Gratificación', BONIFICACION: 'Bonificación extraordinaria', CTS: 'CTS', VACACIONES: 'Vacaciones' };

const redondear = (valor) => Math.round((valor + Number.EPSILON) * 100) / 100;
const categoriaDe = (boleta) => (boleta.esPescador ? 'pescador' : boleta.esObrero ? 'obrero' : 'empleado');

/** Cuentas (gasto Debe y pasivo Haber) de un beneficio para la categoría del trabajador; null si el concepto no las tiene configuradas */
export const cuentasDeBeneficio = async (db, tipoBeneficio, categoria, cache = new Map()) => {
  const codigo = CONCEPTO_DE_CUENTAS[tipoBeneficio];
  if (!cache.has(codigo)) {
    cache.set(codigo, await db.conceptoPlanilla.findMany({ where: { codigo, activo: true }, include: { cuentas: true } }));
  }
  const cuentas = cache.get(codigo).flatMap((c) => c.cuentas);
  const fila = cuentas.find((c) => Boolean(c.esPescador) === (categoria === 'pescador') && Boolean(c.esObrero) === (categoria === 'obrero'));
  return fila?.cuentaGastoId && fila?.cuentaPasivoId ? { gastoId: Number(fila.cuentaGastoId), pasivoId: Number(fila.cuentaPasivoId) } : null;
};

/**
 * Provisiones del mes por trabajador y beneficio.
 * @param {Array} boletas - Boletas de las planillas ORDINARIAS aprobadas del mes (con conceptos y su conceptoPlanilla)
 * @param {{regimenLaboralId, fechaFinMes, excluirPersonalIds}} opciones
 */
export const calcularProvisionesDelMes = async (boletas, { regimenLaboralId, fechaFinMes, excluirPersonalIds = new Set() }) => {
  const parametros = Object.fromEntries((await parametroLegalService.obtenerVigentes(fechaFinMes, regimenLaboralId)).map((p) => [p.clave, Number(p.valor)]));
  const p = (clave) => Number(parametros[clave] || 0);

  const porPersonal = new Map();
  for (const boleta of boletas) {
    const personal = boleta.personal;
    if (boleta.contratoPersonal?.esLocacionServicios) continue;
    // Quien se liquida cada vez que se le paga (cancelatorio / pescador con liquidación en boleta) no se provisiona
    if (personal.tipoContrato?.liquidaBeneficiosEnCadaPago || boleta.contratoPersonal?.liquidaBeneficiosEnBoleta) continue;
    if (excluirPersonalIds.has(Number(boleta.personalId))) continue;
    const actual = porPersonal.get(Number(boleta.personalId)) || { personal, categoria: categoriaDe(boleta), gratificacion: 0, cts: 0, vacaciones: 0 };
    for (const c of boleta.conceptos) {
      if (c.naturaleza !== 'INGRESO') continue;
      const monto = Number(c.monto);
      if (c.conceptoPlanilla?.cuentaParaGratificacion) actual.gratificacion += monto;
      if (c.conceptoPlanilla?.cuentaParaCts) actual.cts += monto;
      if (c.conceptoPlanilla?.cuentaParaVacaciones) actual.vacaciones += monto;
    }
    porPersonal.set(Number(boleta.personalId), actual);
  }

  const filas = [];
  const agregar = (personalId, d, tipoBeneficio, base, monto) => {
    if (monto > 0) filas.push({ personalId, nombre: `${d.personal.apellidos} ${d.personal.nombres}`.trim(), categoria: d.categoria, tipoBeneficio, base: redondear(base), monto: redondear(monto) });
  };
  for (const [personalId, d] of porPersonal) {
    const gratificacion = (d.gratificacion * 2 * p('GRATIFICACION_REMUNERACIONES')) / 12;
    agregar(personalId, d, 'GRATIFICACION', d.gratificacion, gratificacion);
    agregar(personalId, d, 'BONIFICACION', gratificacion, p('BONIFICACION_EXTRAORDINARIA_APLICA') ? (gratificacion * p('BONIFICACION_EXTRAORDINARIA_PORCENTAJE')) / 100 : 0);
    const cts = p('CTS_APLICA') ? (d.cts + (d.gratificacion * p('GRATIFICACION_REMUNERACIONES')) / 6) * (p('CTS_REMUNERACIONES_POR_ANIO') / 12 + p('CTS_DIAS_REMUNERACION_POR_ANIO') / 360) : 0;
    agregar(personalId, d, 'CTS', d.cts, cts);
    agregar(personalId, d, 'VACACIONES', d.vacaciones, (d.vacaciones * p('VACACIONES_DIAS')) / 360);
  }
  return filas;
};

/**
 * Arma los asientos independientes de provisión: { clave, glosa, lineas[{cuentaId, debe, haber}], totalDebe, totalHaber } y los avisos de cuentas
 * faltantes. Se trabaja en céntimos para que cada asiento cuadre exactamente.
 */
export const armarAsientosDeProvision = async (db, filas, etiquetaMes, lineasExtra = []) => {
  const cache = new Map();
  const asientos = new Map();
  const faltantes = new Set();
  // Líneas adicionales de un asiento (p. ej. compensar el adelanto de vacaciones con la provisión que el trabajador gana): { clave, cuentaId, centimos }
  for (const e of lineasExtra) {
    const asiento = asientos.get(e.clave) || { clave: e.clave, neto: new Map() };
    asiento.neto.set(e.cuentaId, (asiento.neto.get(e.cuentaId) || 0) + e.centimos);
    asientos.set(e.clave, asiento);
  }
  for (const f of filas) {
    const cuentas = await cuentasDeBeneficio(db, f.tipoBeneficio, f.categoria, cache);
    if (!cuentas) {
      faltantes.add(`${ETIQUETA_BENEFICIO[f.tipoBeneficio]} (${f.categoria})`);
      continue;
    }
    const clave = ASIENTO_DE_BENEFICIO[f.tipoBeneficio];
    const asiento = asientos.get(clave) || { clave, neto: new Map() };
    const centimos = Math.round(f.monto * 100);
    asiento.neto.set(cuentas.gastoId, (asiento.neto.get(cuentas.gastoId) || 0) + centimos);
    asiento.neto.set(cuentas.pasivoId, (asiento.neto.get(cuentas.pasivoId) || 0) - centimos);
    asientos.set(clave, asiento);
  }
  const ids = [...new Set([...asientos.values()].flatMap((a) => [...a.neto.keys()]))];
  const plan = ids.length ? await db.planCuentasContable.findMany({ where: { id: { in: ids } }, select: { id: true, codigoCuenta: true, nombreCuenta: true } }) : [];
  const info = new Map(plan.map((c) => [Number(c.id), c]));
  const lista = [...asientos.values()].map((a) => {
    const lineas = [...a.neto.entries()]
      .filter(([, neto]) => neto !== 0)
      .map(([cuentaId, neto]) => ({ cuentaId, codigoCuenta: info.get(cuentaId)?.codigoCuenta, nombreCuenta: info.get(cuentaId)?.nombreCuenta, debe: neto > 0 ? neto / 100 : 0, haber: neto < 0 ? -neto / 100 : 0 }))
      .sort((x, y) => Number(x.haber > 0) - Number(y.haber > 0) || String(x.codigoCuenta).localeCompare(String(y.codigoCuenta)));
    const totalDebe = lineas.reduce((s, l) => s + Math.round(l.debe * 100), 0) / 100;
    const totalHaber = lineas.reduce((s, l) => s + Math.round(l.haber * 100), 0) / 100;
    return { clave: a.clave, glosa: `PROVISION DE ${a.clave} ${etiquetaMes}`, lineas, totalDebe, totalHaber };
  });
  return { asientos: lista, faltantes: [...faltantes] };
};

/** Carga la provisión acumulada de años anteriores de cada trabajador como saldo inicial (mes 0); se puede repetir: actualiza el monto */
export const cargarSaldosIniciales = async ({ empresaId, anio, saldos }, usuarioId) => {
  if (!Array.isArray(saldos) || saldos.length === 0) throw new ValidationError('Indique al menos un saldo inicial (trabajador, beneficio y monto).');
  let cargados = 0;
  for (const [indice, s] of saldos.entries()) {
    const fila = `Fila ${indice + 1}`;
    if (!TIPOS_BENEFICIO.includes(s.tipoBeneficio)) throw new ValidationError(`${fila}: el beneficio "${s.tipoBeneficio}" no es válido (use ${TIPOS_BENEFICIO.join(', ')}).`);
    const monto = Number(s.monto);
    if (!Number.isFinite(monto) || monto < 0) throw new ValidationError(`${fila}: el monto debe ser cero o mayor.`);
    const personal = await prisma.personal.findFirst({ where: { id: Number(s.personalId), empresaId: Number(empresaId) }, select: { id: true } });
    if (!personal) throw new ValidationError(`${fila}: el trabajador ${s.personalId} no pertenece a la empresa.`);
    const clave = { personalId: personal.id, anio: Number(anio), mes: 0, tipoBeneficio: s.tipoBeneficio, esAplicacion: false };
    await prisma.provisionBeneficio.upsert({
      where: { personalId_anio_mes_tipoBeneficio_esAplicacion: clave },
      create: { ...clave, empresaId: Number(empresaId), base: 0, monto, esSaldoInicial: true, creadoPor: usuarioId, actualizadoPor: usuarioId },
      update: { monto, actualizadoPor: usuarioId },
    });
    cargados += 1;
  }
  return { cargados };
};

const ESTADO_DEUDA_PERSONAL = { PENDIENTE: 114, PARCIAL: 115, ANULADO: 118, CANJEADO: 119 };

// El beneficio de una deuda lo define el tipo de deuda (TipoDeudaPersonal.tipoBeneficioProvision), no su nombre: así dos tipos distintos
// (CTS EMPLEADOS y CTS POR PAGAR) se reconocen como el mismo beneficio y un tipo nuevo no depende de cómo se escriba.
const deudasInicialesDeBeneficios = async (db, filtro) => {
  const deudas = await db.deudaConPersonal.findMany({
    where: { esSaldoInicial: true, tipoDeuda: { tipoBeneficioProvision: { in: TIPOS_BENEFICIO } }, ...filtro },
    include: { tipoDeuda: { select: { tipoBeneficioProvision: true } } },
  });
  return deudas.map((d) => ({ ...d, tipoBeneficio: d.tipoDeuda.tipoBeneficioProvision }));
};

/**
 * Carga como saldo inicial de provisión (mes 0) lo que ya está registrado como deuda inicial de CTS y vacaciones de cada trabajador.
 * Los tipos de deuda que comparten beneficio (p. ej. "CTS EMPLEADOS" y "CTS POR PAGAR") se suman por trabajador. Se puede repetir.
 */
export const cargarSaldosInicialesDesdeDeudas = async ({ empresaId, anio }, usuarioId) => {
  if (!empresaId || !anio) throw new ValidationError('Indique la empresa y el año de los saldos iniciales.');
  const deudas = (await deudasInicialesDeBeneficios(prisma, {
    empresaId, saldoPendiente: { gt: 0 }, estadoId: { notIn: [ESTADO_DEUDA_PERSONAL.ANULADO, ESTADO_DEUDA_PERSONAL.CANJEADO] },
  }));
  const sumas = new Map();
  for (const d of deudas) {
    const clave = `${d.personalId}|${d.tipoBeneficio}`;
    sumas.set(clave, (sumas.get(clave) || 0) + Number(d.saldoPendiente));
  }
  const saldos = [...sumas.entries()].map(([clave, monto]) => {
    const [personalId, tipoBeneficio] = clave.split('|');
    return { personalId: Number(personalId), tipoBeneficio, monto: redondear(monto) };
  });
  if (saldos.length === 0) {
    throw new ValidationError('No hay deudas iniciales con saldo pendiente cuyo tipo de deuda tenga asignado un beneficio (CTS, vacaciones...). Asígnelo en Tipos de deuda con personal.');
  }
  return { ...(await cargarSaldosIniciales({ empresaId, anio, saldos }, usuarioId)), trabajadores: new Set(saldos.map((s) => s.personalId)).size };
};

/**
 * Al aprobar una liquidación: las deudas iniciales de CTS y vacaciones del trabajador pasan a CANJEADAS (su saldo queda en la liquidación),
 * para que Caja vea una sola deuda por beneficio y no pague dos veces. Cada una queda marcada con la planilla para poder restaurarla.
 */
export const canjearDeudasInicialesPorLiquidacion = async (tx, { personalId, planillaId }, usuarioId) => {
  const deudas = await deudasInicialesDeBeneficios(tx, {
    personalId, saldoPendiente: { gt: 0 }, estadoId: { notIn: [ESTADO_DEUDA_PERSONAL.ANULADO, ESTADO_DEUDA_PERSONAL.CANJEADO] },
  });
  for (const d of deudas) {
    await tx.deudaConPersonal.update({
      where: { id: d.id },
      data: { saldoPendiente: 0, estadoId: ESTADO_DEUDA_PERSONAL.CANJEADO, canjeadaPorPlanillaId: planillaId, actualizadoPor: usuarioId },
    });
  }
  return deudas.length;
};

/** Reversión de la aprobación de la liquidación: las deudas iniciales canjeadas por ella recuperan su saldo y su estado */
export const restaurarDeudasInicialesDeLiquidacion = async (tx, planillaId, usuarioId) => {
  const deudas = await tx.deudaConPersonal.findMany({ where: { canjeadaPorPlanillaId: planillaId, estadoId: ESTADO_DEUDA_PERSONAL.CANJEADO } });
  for (const d of deudas) {
    const saldo = Math.max(0, redondear(Number(d.montoOriginal) - Number(d.montoPagado) - Number(d.montoPagadoAnterior)));
    await tx.deudaConPersonal.update({
      where: { id: d.id },
      data: {
        saldoPendiente: saldo, estadoId: saldo < Number(d.montoOriginal) ? ESTADO_DEUDA_PERSONAL.PARCIAL : ESTADO_DEUDA_PERSONAL.PENDIENTE,
        canjeadaPorPlanillaId: null, actualizadoPor: usuarioId,
      },
    });
  }
  return deudas.length;
};

/** Provisión acumulada por trabajador y beneficio (saldos iniciales más provisiones mensuales) que aún no se aplicó en una liquidación */
export const listar = async ({ empresaId, anio }) => {
  if (!empresaId) throw new ValidationError('Indique la empresa de las provisiones.');
  const filas = await prisma.provisionBeneficio.findMany({
    where: { empresaId, planillaLiquidacionId: null, ...(anio ? { anio } : {}) },
    include: { personal: { select: { id: true, nombres: true, apellidos: true } } },
    orderBy: [{ personalId: 'asc' }, { anio: 'asc' }, { mes: 'asc' }],
  });
  const porPersona = new Map();
  for (const f of filas) {
    const actual = porPersona.get(Number(f.personalId)) || { personalId: Number(f.personalId), trabajador: `${f.personal.apellidos} ${f.personal.nombres}`.trim(), GRATIFICACION: 0, BONIFICACION: 0, CTS: 0, VACACIONES: 0 };
    // Lo aplicado (vacaciones gozadas pagadas) resta; un saldo negativo es adelanto aún no ganado
    actual[f.tipoBeneficio] = redondear(actual[f.tipoBeneficio] + (f.esAplicacion ? -1 : 1) * Number(f.monto));
    porPersona.set(Number(f.personalId), actual);
  }
  return [...porPersona.values()];
};

export default { listar, cargarSaldosInicialesDesdeDeudas, canjearDeudasInicialesPorLiquidacion, restaurarDeudasInicialesDeLiquidacion, calcularProvisionesDelMes, armarAsientosDeProvision, cargarSaldosIniciales, cuentasDeBeneficio, TIPOS_BENEFICIO };
