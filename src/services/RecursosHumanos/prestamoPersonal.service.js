import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';
import parametroLegalService from './parametroLegal.service.js';
import aprobacionGerenteService from '../Usuarios/aprobacionGerente.service.js';
import {
  ESTADO_PRESTAMO_PERSONAL,
  ESTADO_CUOTA_PRESTAMO_PERSONAL,
  PARAMETRO_PRESTAMO_PERSONAL,
  PLAZO_MAX_MESES_DEFECTO,
  INTERVALO_MESES_DEFECTO,
  PERIODICIDADES_PRESTAMO_PERSONAL,
  CODIGO_TIPO_CONTRATO_LOCACION,
  FECHA_INICIO_FISCAL_LOCADORES_DEFECTO,
} from '../../utils/prestamoPersonal.constants.js';

/**
 * PRÉSTAMOS AL PERSONAL (sin interés).
 *
 * Flujo: la jefa de personal SOLICITA (BORRADOR, con su cronograma) → el gerente APRUEBA → Tesorería DESEMBOLSA (egreso con asiento
 * Debe 1411xx / Haber banco) → las cuotas se COBRAN en Tesorería, cruzándolas contra el sueldo del trabajador o con un pago al banco.
 *
 * Políticas (ParametroLegal, configurables): el préstamo se paga como máximo en N meses desde su desembolso y el trabajador
 * puede recibir un préstamo cada M meses (se cuentan desde el desembolso del anterior). Se validan al solicitar y al aprobar,
 * y el plazo otra vez al desembolsar (Tesorería), con la fecha real.
 */

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith('P')) throw new DatabaseError(`Error de base de datos al ${contexto}`, err.message);
  throw err;
};

const MS_DIA = 24 * 60 * 60 * 1000;
const redondear = (valor) => Math.round((Number(valor) + Number.EPSILON) * 100) / 100;
const aFecha = (valor, etiqueta) => {
  const fecha = new Date(valor);
  if (Number.isNaN(fecha.getTime())) throw new ValidationError(`${etiqueta} no es una fecha válida.`);
  return fecha;
};
const formatoFecha = (fecha) => {
  const d = new Date(fecha);
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
};

/** Suma meses calendario a una fecha (UTC); si el día no existe en el mes destino, queda el último día de ese mes. */
export const sumarMeses = (fecha, meses) => {
  const f = new Date(fecha);
  const destino = new Date(Date.UTC(f.getUTCFullYear(), f.getUTCMonth() + meses, 1));
  const ultimoDia = new Date(Date.UTC(destino.getUTCFullYear(), destino.getUTCMonth() + 1, 0)).getUTCDate();
  destino.setUTCDate(Math.min(f.getUTCDate(), ultimoDia));
  return destino;
};

/**
 * Estado por descripción (cache): evita ids fijos, que cambian entre bases de datos. Si el estado no existe se crea (mismo criterio que
 * los estados de las letras de cambio), dentro del tipo "PRESTAMO PERSONAL".
 */
const COLOR_ESTADO = {
  [ESTADO_PRESTAMO_PERSONAL.BORRADOR]: 'secondary',
  [ESTADO_PRESTAMO_PERSONAL.APROBADO]: 'info',
  [ESTADO_PRESTAMO_PERSONAL.DESEMBOLSADO]: 'warning',
  [ESTADO_PRESTAMO_PERSONAL.CANCELADO]: 'success',
  [ESTADO_PRESTAMO_PERSONAL.ANULADO]: 'danger',
  [ESTADO_CUOTA_PRESTAMO_PERSONAL.PENDIENTE]: 'warning',
  [ESTADO_CUOTA_PRESTAMO_PERSONAL.PARCIAL]: 'info',
  [ESTADO_CUOTA_PRESTAMO_PERSONAL.COBRADA]: 'success',
};
const cacheEstados = new Map();
export const estadoPorDescripcion = async (descripcion, db = prisma) => {
  if (cacheEstados.has(descripcion)) return cacheEstados.get(descripcion);
  let estado = await db.estadoMultiFuncion.findFirst({ where: { descripcion } });
  if (!estado) {
    let tipo = await db.tipoProvieneDe.findFirst({ where: { descripcion: 'PRESTAMO PERSONAL' } });
    if (!tipo) tipo = await db.tipoProvieneDe.create({ data: { descripcion: 'PRESTAMO PERSONAL', updatedAt: new Date() } });
    estado = await db.estadoMultiFuncion.create({ data: { descripcion, severityColor: COLOR_ESTADO[descripcion] || 'secondary', tipoProvieneDeId: tipo.id, updatedAt: new Date() } });
  }
  cacheEstados.set(descripcion, estado.id);
  return estado.id;
};
const descripcionesDeEstados = async (ids, db = prisma) => {
  const unicos = [...new Set(ids.filter(Boolean).map(String))].map(BigInt);
  const estados = unicos.length ? await db.estadoMultiFuncion.findMany({ where: { id: { in: unicos } }, select: { id: true, descripcion: true, severityColor: true } }) : [];
  return new Map(estados.map((e) => [String(e.id), e]));
};

/** Políticas vigentes a una fecha: plazo máximo y intervalo entre préstamos, en meses. */
export const obtenerPoliticas = async (empresaId, fecha, db = prisma) => {
  const empresa = await db.empresa.findUnique({ where: { id: Number(empresaId) }, select: { regimenLaboralId: true } });
  const vigentes = await parametroLegalService.obtenerVigentes(fecha, empresa?.regimenLaboralId);
  const valor = (clave, defecto) => {
    const fila = vigentes.find((p) => p.clave === clave);
    return fila ? Number(fila.valor) : defecto;
  };
  return {
    plazoMaxMeses: valor(PARAMETRO_PRESTAMO_PERSONAL.PLAZO_MAX_MESES, PLAZO_MAX_MESES_DEFECTO),
    intervaloMeses: valor(PARAMETRO_PRESTAMO_PERSONAL.INTERVALO_MESES, INTERVALO_MESES_DEFECTO),
  };
};

/**
 * Desde cuándo un desembolso nuevo a un locador de servicios va al libro FISCAL (169901): antes de esa fecha va GERENCIAL.
 * Es el inicio de vigencia del parámetro PRESTAMO_LOCADOR_FISCAL_DESDE (editable en Parámetros Legales); sin parámetro, 01/04/2026.
 */
export const fechaInicioFiscalLocadores = async (db = prisma) => {
  const parametro = await db.parametroLegal.findFirst({
    where: { clave: PARAMETRO_PRESTAMO_PERSONAL.LOCADOR_FISCAL_DESDE, activo: true, regimenLaboralId: null },
    orderBy: { vigenteDesde: 'desc' },
    select: { vigenteDesde: true },
  });
  return new Date(parametro ? parametro.vigenteDesde : FECHA_INICIO_FISCAL_LOCADORES_DEFECTO);
};

/**
 * Cronograma de cuotas iguales (la última absorbe el redondeo). Fechas:
 *  - 30 días: el mismo día de cada mes (o el último del mes);
 *  - 15 días (quincenal): el 15 y el último día de cada mes, alternados, empezando por la fecha indicada;
 *  - 7 días: cada 7 días.
 */
export const generarCronograma = ({ monto, numeroCuotas, periodicidadDias, fechaPrimeraCuota }) => {
  const totalCentimos = Math.round(Number(monto) * 100);
  const base = Math.floor(totalCentimos / numeroCuotas);
  const cuotas = [];
  let fecha = new Date(fechaPrimeraCuota);
  for (let i = 1; i <= numeroCuotas; i += 1) {
    const centimos = i === numeroCuotas ? totalCentimos - base * (numeroCuotas - 1) : base;
    cuotas.push({ numeroCuota: i, fechaVencimiento: new Date(fecha), montoCuota: centimos / 100 });
    if (periodicidadDias === 30) fecha = sumarMeses(fechaPrimeraCuota, i);
    else if (periodicidadDias === 7) fecha = new Date(fecha.getTime() + 7 * MS_DIA);
    else {
      const dia = fecha.getUTCDate();
      fecha = dia <= 15
        ? new Date(Date.UTC(fecha.getUTCFullYear(), fecha.getUTCMonth() + 1, 0))
        : new Date(Date.UTC(fecha.getUTCFullYear(), fecha.getUTCMonth() + 1, 15));
    }
  }
  return cuotas;
};

/**
 * Plazo máximo: la última cuota no debe vencer después de (fecha de referencia + N meses). Un cronograma más largo NO se rechaza: exige la aprobación del
 * Gerente General con su clave al desembolsar. Devuelve el detalle del exceso, o null si el cronograma cumple el plazo.
 */
export const excesoDePlazo = (cuotas, fechaReferencia, plazoMaxMeses) => {
  const limite = sumarMeses(fechaReferencia, plazoMaxMeses);
  const ultima = cuotas[cuotas.length - 1].fechaVencimiento;
  // Criterio histórico del sistema: un cronograma que llega al día límite (4 meses completos) ya cuenta como exceso, porque el vencimiento guarda la hora local
  // (05:00 UTC) y el límite es medianoche. Se conserva a propósito: así un cronograma de exactamente 4 meses también pasa por la aprobación del gerente.
  if (new Date(ultima).getTime() <= limite.getTime()) return null;
  return `la última cuota vence el ${formatoFecha(ultima)} y el plazo máximo (fecha de desembolso + ${plazoMaxMeses} meses) llega hasta el ${formatoFecha(limite)}`;
};

/**
 * Un préstamo cada M meses: no se acepta otro si el trabajador tiene una solicitud en trámite, un préstamo con saldo, o recibió uno
 * (desembolso) hace menos de M meses.
 */
export const validarFrecuencia = async (db, { personalId, fechaReferencia, intervaloMeses, excluirId = null }) => {
  const anulado = await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.ANULADO, db);
  const previos = await db.prestamoPersonal.findMany({
    where: { personalId: BigInt(personalId), estadoId: { not: anulado }, ...(excluirId ? { id: { not: BigInt(excluirId) } } : {}) },
    select: { numeroPrestamo: true, estadoId: true, fechaDesembolso: true, saldoPendiente: true },
  });
  const descripciones = await descripcionesDeEstados(previos.map((p) => p.estadoId), db);
  const limiteDesembolso = sumarMeses(fechaReferencia, -intervaloMeses);
  for (const previo of previos) {
    const estado = descripciones.get(String(previo.estadoId))?.descripcion;
    if (estado === ESTADO_PRESTAMO_PERSONAL.BORRADOR || estado === ESTADO_PRESTAMO_PERSONAL.APROBADO) {
      throw new ValidationError(`El trabajador ya tiene el préstamo ${previo.numeroPrestamo} en trámite (${estado.replace('PRESTAMO PERSONAL: ', '').toLowerCase()}). Anúlelo o espere su desembolso.`);
    }
    if (estado === ESTADO_PRESTAMO_PERSONAL.DESEMBOLSADO && Number(previo.saldoPendiente) > 0) {
      throw new ValidationError(`El trabajador aún tiene saldo pendiente en el préstamo ${previo.numeroPrestamo}: debe cancelarlo antes de recibir otro.`);
    }
    if (previo.fechaDesembolso && new Date(previo.fechaDesembolso).getTime() > limiteDesembolso.getTime()) {
      throw new ValidationError(
        `El trabajador recibió el préstamo ${previo.numeroPrestamo} el ${formatoFecha(previo.fechaDesembolso)}. Solo puede recibir un préstamo cada ${intervaloMeses} meses: podrá solicitar otro desde el ${formatoFecha(sumarMeses(previo.fechaDesembolso, intervaloMeses))}.`,
      );
    }
  }
};

/** Todas las políticas, con la fecha de referencia indicada (al solicitar y al aprobar: hoy). */
const validarPoliticas = async (db, { empresaId, personalId, cuotas, fechaReferencia, excluirId = null }) => {
  const politicas = await obtenerPoliticas(empresaId, fechaReferencia, db);
  // El plazo máximo ya no bloquea aquí: un cronograma mayor se solicita y se aprueba, y la clave del Gerente General se pide al desembolsar (con la fecha real)
  await validarFrecuencia(db, { personalId, fechaReferencia, intervaloMeses: politicas.intervaloMeses, excluirId });
  return politicas;
};

/**
 * Saldo inicial: el plazo máximo no aplica (ya corrió desde su desembolso original); sí se exige que no haya otra solicitud o préstamo con saldo,
 * y que no se hayan desembolsado otros préstamos dentro del intervalo contado desde su fecha de desembolso original.
 */
const validarPoliticasSaldoInicial = async (db, { empresaId, personalId, fechaDesembolso, excluirId = null }) => {
  const politicas = await obtenerPoliticas(empresaId, new Date(), db);
  await validarFrecuencia(db, { personalId, fechaReferencia: fechaDesembolso, intervaloMeses: politicas.intervaloMeses, excluirId });
};

const generarNumero = async (db, empresaId) => {
  const anio = new Date().getUTCFullYear();
  const prefijo = `PP-${anio}-`;
  const ultimo = await db.prestamoPersonal.findFirst({ where: { empresaId: BigInt(empresaId), numeroPrestamo: { startsWith: prefijo } }, orderBy: { numeroPrestamo: 'desc' }, select: { numeroPrestamo: true } });
  const siguiente = ultimo ? Number(ultimo.numeroPrestamo.slice(prefijo.length)) + 1 : 1;
  return `${prefijo}${String(siguiente).padStart(4, '0')}`;
};

const incluirListado = {
  personal: { select: { id: true, nombres: true, apellidos: true, numeroDocumento: true, fechaIngreso: true } },
  moneda: { select: { id: true, codigoSunat: true, simbolo: true } },
  empresa: { select: { id: true, razonSocial: true } },
};
const incluirDetalle = { ...incluirListado, cuotas: { orderBy: { numeroCuota: 'asc' } } };

/** Adjunta la descripción y el color de los estados (sin relación Prisma: se resuelven aparte). */
const conEstados = async (prestamos, db = prisma) => {
  const lista = Array.isArray(prestamos) ? prestamos : [prestamos];
  const estados = await descripcionesDeEstados(lista.flatMap((p) => [p.estadoId, ...(p.cuotas || []).map((c) => c.estadoId)]), db);
  const resultado = lista.map((p) => ({
    ...p,
    estado: estados.get(String(p.estadoId)) || null,
    esSaldoInicial: esPrestamoSaldoInicial(p),
    cuotas: p.cuotas?.map((c) => ({ ...c, estado: estados.get(String(c.estadoId)) || null })),
  }));
  return Array.isArray(prestamos) ? resultado : resultado[0];
};

const obtenerOFallar = async (id, db = prisma) => {
  const prestamo = await db.prestamoPersonal.findUnique({ where: { id: BigInt(id) }, include: incluirDetalle });
  if (!prestamo) throw new NotFoundError('Préstamo al personal no encontrado.');
  return prestamo;
};

/**
 * Préstamo de SALDO INICIAL: de años anteriores y aún vigente. Ya se desembolsó (su dinero y su asiento están en el ejercicio anterior y su saldo
 * en el asiento de apertura), así que no pasa por Tesorería. Se reconoce porque tiene fecha de desembolso sin movimiento de caja ni asiento de
 * desembolso: un préstamo nuevo solo los tiene después de desembolsarse en Tesorería. Está centralizado aquí para poder pasar a un campo
 * explícito sin tocar el resto del código.
 */
export const esPrestamoSaldoInicial = (prestamo) => Boolean(prestamo.fechaDesembolso && !prestamo.movimientoCajaDesembolsoId && !prestamo.asientoDesembolsoId);

/** Valida los datos de la solicitud y arma el cronograma. */
const prepararSolicitud = async (db, data) => {
  const empresaId = Number(data.empresaId);
  const personalId = Number(data.personalId);
  const monedaId = Number(data.monedaId);
  const montoOriginal = redondear(data.montoPrestamo);
  const esSaldoInicial = data.esSaldoInicial === true || data.esSaldoInicial === 'true';
  const saldoInicial = esSaldoInicial ? redondear(data.saldoPendiente) : null;
  // Base del cronograma: el monto del préstamo; en un saldo inicial, solo lo que falta pagar
  const monto = esSaldoInicial ? saldoInicial : montoOriginal;
  const numeroCuotas = Number(data.numeroCuotas);
  const periodicidadDias = Number(data.periodicidadDias);
  if (!empresaId) throw new ValidationError('Indique la empresa del préstamo.');
  if (!personalId) throw new ValidationError('Indique el trabajador al que se le otorga el préstamo.');
  if (!monedaId) throw new ValidationError('Indique la moneda del préstamo.');
  if (!(montoOriginal > 0)) throw new ValidationError(esSaldoInicial ? 'El monto original del préstamo debe ser mayor a cero.' : 'El monto del préstamo debe ser mayor a cero.');
  let fechaDesembolsoOriginal = null;
  if (esSaldoInicial) {
    if (!data.fechaDesembolso) throw new ValidationError('Indique la fecha de desembolso original del préstamo (la fecha en que se entregó el dinero).');
    fechaDesembolsoOriginal = aFecha(data.fechaDesembolso, 'La fecha de desembolso original');
    if (fechaDesembolsoOriginal.getTime() >= Date.now()) throw new ValidationError('La fecha de desembolso original de un préstamo de saldo inicial debe ser anterior a hoy.');
    if (!(saldoInicial > 0)) throw new ValidationError('Indique el saldo pendiente del préstamo: debe ser mayor a cero.');
    if (saldoInicial > montoOriginal + 0.009) throw new ValidationError(`El saldo pendiente (${saldoInicial.toFixed(2)}) no puede ser mayor al monto original del préstamo (${montoOriginal.toFixed(2)}).`);
  }
  if (!Number.isInteger(numeroCuotas) || numeroCuotas < 1) throw new ValidationError('El número de cuotas debe ser un entero mayor a cero.');
  if (!PERIODICIDADES_PRESTAMO_PERSONAL.includes(periodicidadDias)) {
    throw new ValidationError(`La periodicidad de pago debe ser ${PERIODICIDADES_PRESTAMO_PERSONAL.join(', ')} días (semanal, quincenal o mensual).`);
  }
  if (!data.fechaPrimeraCuota) throw new ValidationError('Indique la fecha de la primera cuota.');
  const fechaPrimeraCuota = aFecha(data.fechaPrimeraCuota, 'La fecha de la primera cuota');

  const personal = await db.personal.findFirst({ where: { id: personalId, empresaId }, select: { id: true, tipoContrato: { select: { codigo: true, esGerencial: true } } } });
  if (!personal) throw new ValidationError('El trabajador no pertenece a la empresa indicada.');
  // Un locador de servicios se controla igual que el personal, pero va a otra cuenta contable y cruza contra sus honorarios. Lo es quien tiene el tipo
  // de contrato LOCACION DE SERVICIOS (RXH) O un contrato de locación vigente hoy; si tiene ambos, también es locador.
  const hoy = new Date();
  const contratoLocacionVigente = personal.tipoContrato?.codigo === CODIGO_TIPO_CONTRATO_LOCACION
    ? null
    : await db.contratoPersonal.findFirst({
        where: { empresaId, personalId, esLocacionServicios: true, activo: true, fechaInicio: { lte: hoy }, OR: [{ fechaFin: null }, { fechaFin: { gte: hoy } }] },
        select: { id: true },
      });
  const esLocador = personal.tipoContrato?.codigo === CODIGO_TIPO_CONTRATO_LOCACION || Boolean(contratoLocacionVigente);
  // Libro: el personal SIN CONTRATO formal y los saldos iniciales de locadores (ya en la 169901 gerencial de apertura) van GERENCIAL. El desembolso nuevo de
  // un locador se decide al desembolsar, con su fecha real: antes del corte fiscal es gerencial y desde él, fiscal (ver Tesorería).
  const esGerencial = (esSaldoInicial && esLocador) || (!esLocador && Boolean(personal.tipoContrato?.esGerencial));

  const cuotas = generarCronograma({ monto, numeroCuotas, periodicidadDias, fechaPrimeraCuota });

  // Montos de cuota editados por el usuario (p. ej. una cuota final mayor): las fechas siguen siendo las del cronograma y la suma debe ser el monto del préstamo
  if (Array.isArray(data.cuotas) && data.cuotas.length > 0) {
    if (data.cuotas.length !== numeroCuotas) throw new ValidationError(`El cronograma tiene ${data.cuotas.length} cuotas y el préstamo ${numeroCuotas}: vuelva a calcular el cronograma.`);
    const editadas = new Map(data.cuotas.map((c) => [Number(c.numeroCuota), c]));
    for (const cuota of cuotas) {
      const editada = editadas.get(cuota.numeroCuota);
      const monto = redondear(editada?.montoCuota);
      if (!(monto > 0)) throw new ValidationError(`El monto de la cuota ${cuota.numeroCuota} debe ser mayor a cero.`);
      cuota.montoCuota = monto;
      // Las fechas también son editables: las quincenas reales no siempre caen en el 15 o el último día del mes
      if (editada.fechaVencimiento) cuota.fechaVencimiento = aFecha(editada.fechaVencimiento, `La fecha de vencimiento de la cuota ${cuota.numeroCuota}`);
    }
    for (let i = 1; i < cuotas.length; i += 1) {
      if (new Date(cuotas[i].fechaVencimiento).getTime() <= new Date(cuotas[i - 1].fechaVencimiento).getTime()) {
        throw new ValidationError(`La fecha de la cuota ${cuotas[i].numeroCuota} (${formatoFecha(cuotas[i].fechaVencimiento)}) debe ser posterior a la de la cuota ${cuotas[i - 1].numeroCuota} (${formatoFecha(cuotas[i - 1].fechaVencimiento)}).`);
      }
    }
    const suma = redondear(cuotas.reduce((s, c) => s + c.montoCuota, 0));
    if (Math.abs(suma - monto) > 0.009) {
      throw new ValidationError(`La suma de las cuotas (${suma.toFixed(2)}) debe ser igual ${esSaldoInicial ? 'al saldo pendiente' : 'al monto del préstamo'} (${monto.toFixed(2)}): diferencia de ${redondear(suma - monto).toFixed(2)}. Ajuste los montos de las cuotas.`);
    }
  }
  if (esSaldoInicial) await validarPoliticasSaldoInicial(db, { empresaId, personalId, fechaDesembolso: fechaDesembolsoOriginal, excluirId: data.id });
  else await validarPoliticas(db, { empresaId, personalId, cuotas, fechaReferencia: new Date(), excluirId: data.id });
  // La primera cuota guardada es la del cronograma final (puede haberse editado)
  return { esLocador, esGerencial, esSaldoInicial, saldoInicial, fechaDesembolso: fechaDesembolsoOriginal, empresaId, personalId, monedaId, monto: montoOriginal, numeroCuotas, periodicidadDias, fechaPrimeraCuota: cuotas[0].fechaVencimiento, cuotas, motivo: data.motivo ? String(data.motivo).trim().slice(0, 250) : null };
};

const listar = async (filtros = {}) => {
  try {
    const where = {};
    if (filtros.empresaId) where.empresaId = BigInt(filtros.empresaId);
    if (filtros.personalId) where.personalId = BigInt(filtros.personalId);
    if (filtros.esLocador !== undefined && filtros.esLocador !== '') where.esLocador = filtros.esLocador === true || filtros.esLocador === 'true';
    if (filtros.estado) where.estadoId = await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL[String(filtros.estado).toUpperCase()] || filtros.estado);
    // El listado incluye las cuotas: la fila expandible de la pantalla muestra el cronograma sin pedirlo aparte
    const prestamos = await prisma.prestamoPersonal.findMany({ where, include: incluirDetalle, orderBy: { id: 'desc' } });
    return await conEstados(prestamos);
  } catch (err) {
    manejarError(err, 'listar los préstamos al personal');
  }
};

const obtenerPorId = async (id) => {
  try {
    return await conEstados(await obtenerOFallar(id));
  } catch (err) {
    manejarError(err, 'obtener el préstamo al personal');
  }
};

/** Vista previa del cronograma (sin guardar) para el formulario. */
const simularCronograma = async (data) => {
  try {
    const solicitud = await prepararSolicitud(prisma, data);
    return solicitud.cuotas;
  } catch (err) {
    manejarError(err, 'simular el cronograma del préstamo');
  }
};

const crear = async (data, usuarioId = null) => {
  try {
    const solicitud = await prepararSolicitud(prisma, data);
    const [borrador, pendiente] = await Promise.all([
      estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.BORRADOR),
      estadoPorDescripcion(ESTADO_CUOTA_PRESTAMO_PERSONAL.PENDIENTE),
    ]);
    const creado = await prisma.$transaction(async (tx) => {
      const numeroPrestamo = await generarNumero(tx, solicitud.empresaId);
      return tx.prestamoPersonal.create({
        data: {
          empresaId: solicitud.empresaId,
          personalId: solicitud.personalId,
          monedaId: solicitud.monedaId,
          numeroPrestamo,
          montoPrestamo: solicitud.monto,
          numeroCuotas: solicitud.numeroCuotas,
          periodicidadDias: solicitud.periodicidadDias,
          fechaPrimeraCuota: solicitud.fechaPrimeraCuota,
          motivo: solicitud.motivo,
          esLocador: solicitud.esLocador,
          esGerencial: solicitud.esGerencial,
          estadoId: borrador,
          solicitadoPorPersonalId: usuarioId,
          // Saldo inicial: ya tiene su desembolso original y solo debe lo que falta; uno nuevo recibe su fecha y su saldo al desembolsarse en Tesorería
          saldoPendiente: solicitud.esSaldoInicial ? solicitud.saldoInicial : 0,
          fechaDesembolso: solicitud.esSaldoInicial ? solicitud.fechaDesembolso : null,
          creadoPor: usuarioId,
          cuotas: { create: solicitud.cuotas.map((c) => ({ ...c, saldoPendiente: c.montoCuota, estadoId: pendiente })) },
        },
        include: incluirDetalle,
      });
    });
    return await conEstados(creado);
  } catch (err) {
    manejarError(err, 'registrar el préstamo al personal');
  }
};

/** Edita una solicitud en BORRADOR: se regenera su cronograma. */
const actualizar = async (id, data, usuarioId = null) => {
  try {
    const existente = await obtenerOFallar(id);
    const borrador = await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.BORRADOR);
    if (existente.estadoId !== borrador) throw new ConflictError('Solo se puede editar una solicitud en BORRADOR.');
    const solicitud = await prepararSolicitud(prisma, { ...data, id, empresaId: existente.empresaId });
    const pendiente = await estadoPorDescripcion(ESTADO_CUOTA_PRESTAMO_PERSONAL.PENDIENTE);
    await prisma.$transaction(async (tx) => {
      await tx.cuotaPrestamoPersonal.deleteMany({ where: { prestamoPersonalId: existente.id } });
      await tx.prestamoPersonal.update({
        where: { id: existente.id },
        data: {
          personalId: solicitud.personalId,
          monedaId: solicitud.monedaId,
          montoPrestamo: solicitud.monto,
          numeroCuotas: solicitud.numeroCuotas,
          periodicidadDias: solicitud.periodicidadDias,
          fechaPrimeraCuota: solicitud.fechaPrimeraCuota,
          motivo: solicitud.motivo,
          esLocador: solicitud.esLocador,
          esGerencial: solicitud.esGerencial,
          saldoPendiente: solicitud.esSaldoInicial ? solicitud.saldoInicial : 0,
          fechaDesembolso: solicitud.esSaldoInicial ? solicitud.fechaDesembolso : null,
          actualizadoPor: usuarioId,
          cuotas: { create: solicitud.cuotas.map((c) => ({ ...c, saldoPendiente: c.montoCuota, estadoId: pendiente })) },
        },
      });
    });
    return await obtenerPorId(id);
  } catch (err) {
    manejarError(err, 'actualizar el préstamo al personal');
  }
};

/** El gerente aprueba: se vuelven a validar las políticas con la fecha de hoy y pasa a APROBADO (queda listo para Tesorería). */
const aprobar = async (id, claveGerente) => {
  try {
    const prestamo = await obtenerOFallar(id);
    const borrador = await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.BORRADOR);
    if (prestamo.estadoId !== borrador) throw new ConflictError('Solo se puede aprobar un préstamo en BORRADOR.');
    // La aprobación se firma con la clave del Gerente General de la empresa; el aprobador registrado es él, no quien tiene la sesión abierta
    const gerente = await aprobacionGerenteService.verificarClave(prestamo.empresaId, claveGerente);
    const usuarioId = gerente.personalId;
    // Saldo inicial: el dinero ya se entregó en un ejercicio anterior, así que al aprobarse queda DESEMBOLSADO (vigente, con sus cuotas por cobrar)
    // sin pasar por Tesorería ni crear asiento: su saldo ya está en el asiento de apertura.
    const saldoInicial = esPrestamoSaldoInicial(prestamo);
    if (saldoInicial) await validarPoliticasSaldoInicial(prisma, { empresaId: prestamo.empresaId, personalId: prestamo.personalId, fechaDesembolso: prestamo.fechaDesembolso, excluirId: prestamo.id });
    else {
      await validarPoliticas(prisma, {
        empresaId: prestamo.empresaId,
        personalId: prestamo.personalId,
        cuotas: prestamo.cuotas.map((c) => ({ ...c, fechaVencimiento: c.fechaVencimiento })),
        fechaReferencia: new Date(),
        excluirId: prestamo.id,
      });
    }
    await prisma.prestamoPersonal.update({
      where: { id: prestamo.id },
      data: {
        estadoId: await estadoPorDescripcion(saldoInicial ? ESTADO_PRESTAMO_PERSONAL.DESEMBOLSADO : ESTADO_PRESTAMO_PERSONAL.APROBADO),
        aprobadoPorPersonalId: usuarioId,
        aprobadoEn: new Date(),
        actualizadoPor: usuarioId,
      },
    });
    return await obtenerPorId(id);
  } catch (err) {
    manejarError(err, 'aprobar el préstamo al personal');
  }
};

/** Anula una solicitud o un préstamo aprobado que aún no se desembolsó. Uno desembolsado se revierte desde Tesorería. */
const anular = async (id, usuarioId = null) => {
  try {
    const prestamo = await obtenerOFallar(id);
    const [borrador, aprobado] = await Promise.all([estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.BORRADOR), estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.APROBADO)]);
    if (![borrador, aprobado].includes(prestamo.estadoId)) {
      throw new ConflictError('Solo se puede anular un préstamo en BORRADOR o APROBADO. Si ya se desembolsó, revierta la operación en Tesorería.');
    }
    await prisma.prestamoPersonal.update({
      where: { id: prestamo.id },
      data: { estadoId: await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.ANULADO), actualizadoPor: usuarioId },
    });
    return await obtenerPorId(id);
  } catch (err) {
    manejarError(err, 'anular el préstamo al personal');
  }
};

/**
 * Elimina un préstamo con todas sus cuotas. Solo si no dejó rastro contable ni de caja: sin desembolso en Tesorería (movimiento y asiento) y sin
 * cobros de cuotas. Un préstamo desembolsado o con cobros primero se revierte en Tesorería; uno de saldo inicial sin cobros sí se puede eliminar.
 */
const eliminar = async (id) => {
  try {
    const prestamo = await obtenerOFallar(id);
    if (prestamo.movimientoCajaDesembolsoId || prestamo.asientoDesembolsoId) {
      throw new ConflictError(`El préstamo ${prestamo.numeroPrestamo} ya se desembolsó en Tesorería: revierta primero la operación del desembolso para poder eliminarlo.`);
    }
    const cobros = await prisma.cobroCuotaPrestamoPersonal.count({ where: { cuota: { prestamoPersonalId: prestamo.id } } });
    if (cobros > 0) {
      throw new ConflictError(`El préstamo ${prestamo.numeroPrestamo} tiene ${cobros} cobro(s) de cuotas registrado(s): revierta primero esos cobros para poder eliminarlo.`);
    }
    // Las cuotas se eliminan en cascada con el préstamo
    await prisma.prestamoPersonal.delete({ where: { id: prestamo.id } });
    return { eliminado: true, id: prestamo.id, numeroPrestamo: prestamo.numeroPrestamo };
  } catch (err) {
    manejarError(err, 'eliminar el préstamo al personal');
  }
};

/**
 * Saldo pendiente de los préstamos desembolsados de un trabajador, por moneda. Lo usa la liquidación para descontarlo.
 */
const saldoPendienteDePersonal = async (personalId, db = prisma) => {
  const desembolsado = await estadoPorDescripcion(ESTADO_PRESTAMO_PERSONAL.DESEMBOLSADO, db);
  const prestamos = await db.prestamoPersonal.findMany({
    where: { personalId: BigInt(personalId), estadoId: desembolsado, saldoPendiente: { gt: 0 } },
    include: { moneda: { select: { codigoSunat: true } }, cuotas: { orderBy: { numeroCuota: 'asc' } } },
  });
  return prestamos;
};

export default { listar, obtenerPorId, simularCronograma, crear, actualizar, aprobar, anular, eliminar, saldoPendienteDePersonal, obtenerPoliticas };
