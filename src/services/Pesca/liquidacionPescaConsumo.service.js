import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, DatabaseError } from "../../utils/errors.js";
import { MONEDA_SOLES_ID } from "../../utils/letrasCambio.constants.js";
import { ESTADO_PERIODO_CONTABLE } from "../../utils/estados.constants.js";
import { SUBMODULO_RENDICION_GASTOS } from "./revertirDocumentosRendicion.service.js";

/**
 * ════════════════════════════════════════════════════════════════════════════
 * LIQUIDACIÓN DE PESCA CONSUMO POR EMBARCACIÓN
 * ════════════════════════════════════════════════════════════════════════════
 * Una novedad de pesca consumo reúne las faenas de varias embarcaciones; cada embarcación se liquida por separado (LiquidacionPescaConsumo).
 * Es el ÚNICO lugar donde se calcula la liquidación: la pantalla, el PDF, el Excel y los reportes de la novedad leen este resultado.
 *
 *   INGRESOS  por descarga: cubetas × kg por cubeta = kg (peso para TODO el cálculo) × precio por kg.
 *   EGRESOS   petróleo (CONSUMO de cada faena × precio del galón, no las compras para stock) + gastos de las entregas a rendir de la novedad
 *             marcados "forma parte del cálculo de liquidación de tripulantes", validados por Tesorería y de esta embarcación.
 *   UTILIDAD  ingresos - egresos (puede salir NEGATIVA: no se limita a cero).
 *   BASE TRIPULANTES = utilidad × porcentaje base; menos los adelantos a tripulantes = TOTAL POR COBRAR.
 *   MOTORISTA = base ÷ cantidad de personal ÷ divisor.   PATRÓN = kg totales × precio por kg del patrón.
 *   TOTAL POR PAGAR = por cobrar + motorista + patrón.   KATANA = kg del rango (según las TN totales de la embarcación) × precio por kg.
 *   PRECIOS POR FAENA: el petróleo y la katana se valorizan faena por faena. Los kg de katana del rango se reparten entre las faenas según sus kg
 *   descargados. Precio de cada faena = el editado en esta liquidación (LiquidacionPescaConsumoFaena) > el editado a nivel de liquidación (aplica a
 *   todas las faenas sin edición propia) > el de la faena (galón de la faena; katana = precio promedio por kg de lo que descargó esa faena).
 *
 * LIQUIDACIONES PARCIALES: el usuario puede liquidar por partes (las faenas y los gastos que marque), ver la rentabilidad de cada parte y, al
 * final de la novedad, la liquidación FINAL de la embarcación suma todas las parciales más lo que falte y agrega la KATANA (premio final, una
 * sola vez con las TN totales). Una faena y un gasto pertenecen a una sola liquidación. El número manual y el PDF son de la final.
 *
 * Todo valor del cálculo es editable: los que el usuario no toca salen de la descarga, la faena o la novedad (valor por defecto).
 */

const n = (valor) => Number(valor ?? 0);
const r2 = (valor) => Math.round((Number(valor || 0) + Number.EPSILON) * 100) / 100;
const r3 = (valor) => Math.round((Number(valor || 0) + Number.EPSILON) * 1000) / 1000;
const hayValor = (valor) => valor !== null && valor !== undefined && valor !== "";
// Primer valor informado: lo que se está editando, luego lo guardado y, al final, el valor por defecto
const elegir = (...valores) => valores.find(hayValor) ?? null;
const nombrePersona = (p) => (p ? `${p.nombres || ""} ${p.apellidos || ""}`.trim() : "");

const manejarError = (err, accion) => {
  if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${accion}`, err.message);
  throw err;
};

const esAdelanto = (mov) => mov.producto?.descripcionBase === "ADELANTO" && mov.producto?.descripcionExtendida === "SUELDOS";

/** Faenas de la embarcación en la novedad, con lo necesario para liquidar. */
const cargarFaenas = (novedadId, embarcacionId) =>
  prisma.faenaPescaConsumo.findMany({
    where: { novedadPescaConsumoId: BigInt(novedadId), embarcacionId: BigInt(embarcacionId) },
    orderBy: [{ fechaSalida: "asc" }, { id: "asc" }],
    include: {
      patron: { select: { id: true, nombres: true, apellidos: true } },
      motorista: { select: { id: true, nombres: true, apellidos: true } },
      descargaFaenaConsumo: { include: { especie: { select: { id: true, nombre: true, cubetaPesoKg: true, precioPorKg: true } } } },
    },
  });

// Los gastos y adelantos de la entrega a rendir de la novedad se leen de DetMovsEntregaRendir (el modelo único de entregas a rendir):
// del módulo PESCA DE CONSUMO, con el id de la novedad como documento origen, de la embarcación, marcados para la liquidación de
// tripulantes y validados por Tesorería. El módulo se busca por nombre (no se escribe su id).
const MODULO_GASTOS_PESCA_CONSUMO = "PESCA DE CONSUMO";

// Modelos de documento de origen de un gasto urgente que todavía no pertenece a la pesca: COMPRAS (la orden de compra que lo generó) o
// TESORERÍA (el gasto apunta a sí mismo). Se identifican por el modelo de su módulo de origen, no por un id fijo.
const MODELOS_ORIGEN_GASTO_URGENTE = ["OrdenCompra", "DetMovsEntregaRendir"];

/**
 * Gastos y adelantos de la entrega a rendir (DetMovsEntregaRendir, el modelo único de entregas a rendir) que pueden entrar a la liquidación:
 *  - PROPIOS: del módulo PESCA DE CONSUMO con el id de la novedad como documento origen y de la embarcación (se identifica por su ACTIVO,
 *    DetMovsEntregaRendir.activoAfectoId; el campo embarcacionId está en desuso y solo se acepta en registros antiguos).
 *  - CANDIDATOS: gastos urgentes (sin asignación) de la misma empresa cuyo origen es COMPRAS o TESORERÍA; el usuario elige cuáles aplicar y,
 *    al guardar la liquidación parcial, se les asigna origen de Pesca de Consumo, la novedad y el activo de la embarcación.
 * En ambos casos: marcados para la liquidación de tripulantes y validados por Tesorería. El módulo se busca por nombre (no se escribe su id).
 */
const cargarGastos = async (novedad, embarcacion) => {
  const modulo = await prisma.moduloSistema.findFirst({ where: { nombre: MODULO_GASTOS_PESCA_CONSUMO }, select: { id: true } });
  if (!modulo) {
    throw new ValidationError(`No existe el módulo "${MODULO_GASTOS_PESCA_CONSUMO}" en el catálogo de módulos del sistema: no se pueden ubicar los gastos de la entrega a rendir. Verifique el catálogo en Maestros > Módulos del sistema.`);
  }
  const base = { formaParteCalculoLiquidacionTripulantes: true, validadoTesoreria: true };
  const orden = [{ fechaMovimiento: "asc" }, { id: "asc" }];
  const include = {
    producto: { select: { descripcionBase: true, descripcionExtendida: true } },
    tipoMovimiento: { select: { nombre: true, esIngreso: true, categoria: { select: { nombre: true } } } },
    moneda: { select: { simbolo: true } },
    moduloOrigen: { select: { nombre: true } },
    activoAfecto: { select: { nombre: true } },
  };
  const [propios, candidatos] = await Promise.all([
    prisma.detMovsEntregaRendir.findMany({
      where: { ...base, moduloOrigenId: modulo.id, documentoOrigenId: novedad.id, OR: [{ activoAfectoId: embarcacion.activoId }, { embarcacionId: embarcacion.id }] },
      orderBy: orden,
      include,
    }),
    prisma.detMovsEntregaRendir.findMany({
      where: {
        ...base,
        empresaId: novedad.empresaId,
        asignacionOrigenId: null,
        moduloOrigen: { modeloDocumentoOrigen: { in: MODELOS_ORIGEN_GASTO_URGENTE } },
        // Solo egresos que no sean la entrega de fondos (asignación) en sí
        tipoMovimiento: {
          esIngreso: false,
          OR: [{ categoriaId: null }, { categoria: { OR: [{ codigoSistema: null }, { codigoSistema: { not: "GASTOS_A_RENDIR" } }] } }],
        },
      },
      orderBy: orden,
      include,
    }),
  ]);
  return { propios, candidatos, moduloPescaConsumoId: modulo.id };
};

const esEnSoles = (mov) => !hayValor(mov.monedaId) || Number(mov.monedaId) === MONEDA_SOLES_ID;

/**
 * Todo lo necesario para liquidar una embarcación en una novedad: faenas, movimientos candidatos y las liquidaciones guardadas
 * (la FINAL, una sola, y las PARCIALES, cada una con las faenas y los movimientos que el usuario marcó).
 */
const cargarContexto = async (novedadId, embarcacionId) => {
  const novedad = await prisma.novedadPescaConsumo.findUnique({
    where: { id: BigInt(novedadId) },
    include: { empresa: { select: { id: true, razonSocial: true, ruc: true, logo: true, direccion: true } } },
  });
  if (!novedad) throw new NotFoundError(`La novedad de pesca consumo ${novedadId} no existe.`);
  const embarcacion = await prisma.embarcacion.findUnique({ where: { id: BigInt(embarcacionId) }, include: { activo: { select: { nombre: true } } } });
  if (!embarcacion) throw new NotFoundError(`La embarcación ${embarcacionId} no existe.`);

  const [faenas, liquidaciones, gastos] = await Promise.all([
    cargarFaenas(novedadId, embarcacionId),
    prisma.liquidacionPescaConsumo.findMany({
      where: { novedadPescaConsumoId: BigInt(novedadId), embarcacionId: BigInt(embarcacionId) },
      orderBy: { id: "asc" },
      include: { lineas: true, faenas: true, movimientos: true },
    }),
    cargarGastos(novedad, embarcacion),
  ]);
  const { propios: movimientos, candidatos, moduloPescaConsumoId } = gastos;
  if (faenas.length === 0) {
    throw new ValidationError(`La embarcación ${embarcacion.activo?.nombre || embarcacion.matricula} no tiene faenas en la novedad "${novedad.nombre}": no hay nada que liquidar.`);
  }
  const final = liquidaciones.find((l) => !l.esParcial) || null;
  const parciales = liquidaciones.filter((l) => l.esParcial).map((l, i) => ({ ...l, orden: i + 1 }));
  // Dueño de cada faena y de cada movimiento: la liquidación parcial que los incluyó (si ninguna, pertenecen a la final)
  const parcialDeFaena = new Map();
  const parcialDeMovimiento = new Map();
  for (const p of parciales) {
    p.faenas.forEach((f) => parcialDeFaena.set(String(f.faenaPescaConsumoId), p));
    p.movimientos.forEach((m) => parcialDeMovimiento.set(String(m.detMovsEntregaRendirId), p));
  }
  // Un gasto urgente que otra liquidación parcial ya tomó ya es "propio" de la novedad (se le reasignó el origen): no se ofrece de nuevo
  const idsPropios = new Set(movimientos.map((m) => String(m.id)));
  return {
    novedad,
    embarcacion,
    faenas,
    movimientos,
    candidatos: candidatos.filter((c) => !idsPropios.has(String(c.id)) && !parcialDeMovimiento.has(String(c.id))),
    moduloPescaConsumoId,
    final,
    parciales,
    parcialDeFaena,
    parcialDeMovimiento,
  };
};

const nombreEmbarcacion = (embarcacion) => embarcacion.activo?.nombre || embarcacion.matricula;

/** INGRESOS: una fila por descarga de las faenas del bloque, con lo editado, lo guardado o el valor de la descarga. */
const calcularLineasIngresos = (faenas, liq, edicion, advertencias, prefijo) => {
  const editadas = new Map((edicion?.lineas || []).map((l) => [String(l.descargaId), l]));
  const guardadas = new Map((liq?.lineas || []).map((l) => [String(l.descargaFaenaConsumoId), l]));
  const lineas = [];
  for (const faena of faenas) {
    const descarga = faena.descargaFaenaConsumo;
    if (!descarga) continue;
    const clave = String(descarga.id);
    const edit = editadas.get(clave);
    const guard = guardadas.get(clave);
    const cubetasDescarga = n(descarga.nroCubetas);
    // kg por cubeta: el que resulta de la descarga (TM × 1000 ÷ cubetas) y, si no hay, el de la especie
    const kgCubetaDescarga = cubetasDescarga > 0 && n(descarga.toneladas) > 0 ? (n(descarga.toneladas) * 1000) / cubetasDescarga : n(descarga.especie?.cubetaPesoKg);
    const precioDescarga = n(descarga.precioPorKgEspecie) > 0 ? n(descarga.precioPorKgEspecie) : n(descarga.especie?.precioPorKg);
    const defecto = { nroCubetas: cubetasDescarga, kgPorCubeta: r3(kgCubetaDescarga), precioPorKg: precioDescarga };
    const nroCubetas = n(elegir(edit?.nroCubetas, guard?.nroCubetas, defecto.nroCubetas));
    const kgPorCubeta = n(elegir(edit?.kgPorCubeta, guard?.kgPorCubeta, defecto.kgPorCubeta));
    const precioPorKg = n(elegir(edit?.precioPorKg, guard?.precioPorKg, defecto.precioPorKg));
    const kg = r3(nroCubetas * kgPorCubeta);
    if (kg <= 0) advertencias.push(`${prefijo}La descarga ${descarga.id} (${descarga.especie?.nombre || "sin especie"}) no tiene peso: indique las cubetas y los kg por cubeta.`);
    if (precioPorKg <= 0) advertencias.push(`${prefijo}La descarga ${descarga.id} (${descarga.especie?.nombre || "sin especie"}) no tiene precio por kg: indíquelo para que genere ingreso.`);
    lineas.push({
      descargaId: descarga.id,
      faenaId: faena.id,
      fecha: descarga.fechaHoraInicioDescarga || faena.fechaDescarga || faena.fechaSalida,
      especieId: descarga.especieId,
      especie: descarga.especie?.nombre || "SIN ESPECIE",
      nroCubetas,
      kgPorCubeta,
      precioPorKg,
      kg,
      tm: r3(kg / 1000),
      total: r2(kg * precioPorKg),
      defecto,
      editado: {
        nroCubetas: hayValor(elegir(edit?.nroCubetas, guard?.nroCubetas)),
        kgPorCubeta: hayValor(elegir(edit?.kgPorCubeta, guard?.kgPorCubeta)),
        precioPorKg: hayValor(elegir(edit?.precioPorKg, guard?.precioPorKg)),
      },
    });
  }
  return lineas.sort((a, b) => new Date(a.fecha || 0) - new Date(b.fecha || 0));
};

/**
 * Calcula UN bloque de la liquidación: sus ingresos, el petróleo de sus faenas, sus gastos y adelantos, su base de tripulantes, el motorista y
 * el patrón, con SUS propios parámetros. La liquidación parcial es un bloque; la final es el bloque de lo que ninguna parcial incluyó.
 * La katana NO se calcula aquí: es el premio final de la embarcación y se calcula una sola vez sobre todas sus faenas.
 */
const calcularBloque = ({ novedad, liq, edicion, faenas, movimientos, lineas, promedioKatana, prefijo, advertencias }) => {
  const totalCubetas = r2(lineas.reduce((s, l) => s + l.nroCubetas, 0));
  const totalKg = r3(lineas.reduce((s, l) => s + l.kg, 0));
  const totalTm = r3(totalKg / 1000);
  const totalIngresos = r2(lineas.reduce((s, l) => s + l.total, 0));

  // ── PARÁMETROS (editable: lo que se está editando, lo guardado o el de la novedad) ──
  const p = edicion?.parametros || {};
  const defectoParametros = {
    porcentajeBaseLiqPesca: n(novedad.porcentajeBaseLiqPesca),
    cantPersonalCalcComisionMotorista: n(novedad.cantPersonalCalcComisionMotorista),
    cantDivisoriaCalcComisionMotorista: n(novedad.cantDivisoriaCalcComisionMotorista),
    precioxKgCalculoComisionPatron: n(novedad.precioxKgCalculoComisionPatron),
    // La katana se paga, por defecto, al precio promedio por kg de lo descargado
    precioKatanaPorKg: promedioKatana,
    precioGalonPetroleo: null,
  };
  const parametros = {
    porcentajeBaseLiqPesca: n(elegir(p.porcentajeBaseLiqPesca, liq?.porcentajeBaseLiqPesca, defectoParametros.porcentajeBaseLiqPesca)),
    cantPersonalCalcComisionMotorista: n(elegir(p.cantPersonalCalcComisionMotorista, liq?.cantPersonalCalcComisionMotorista, defectoParametros.cantPersonalCalcComisionMotorista)),
    cantDivisoriaCalcComisionMotorista: n(elegir(p.cantDivisoriaCalcComisionMotorista, liq?.cantDivisoriaCalcComisionMotorista, defectoParametros.cantDivisoriaCalcComisionMotorista)),
    precioxKgCalculoComisionPatron: n(elegir(p.precioxKgCalculoComisionPatron, liq?.precioxKgCalculoComisionPatron, defectoParametros.precioxKgCalculoComisionPatron)),
    precioKatanaPorKg: n(elegir(p.precioKatanaPorKg, liq?.precioKatanaPorKg, defectoParametros.precioKatanaPorKg)),
    precioGalonPetroleo: hayValor(elegir(p.precioGalonPetroleo, liq?.precioGalonPetroleo)) ? n(elegir(p.precioGalonPetroleo, liq?.precioGalonPetroleo)) : null,
  };
  // Cuáles valores fueron editados (grabados o en edición): la pantalla solo envía esos y el resto sigue el valor por defecto
  const parametrosEditados = Object.fromEntries(Object.keys(defectoParametros).map((k) => [k, hayValor(elegir(p[k], liq?.[k]))]));
  if ((faenas.length > 0 || movimientos.length > 0) && parametros.porcentajeBaseLiqPesca <= 0) {
    advertencias.push(`${prefijo}El porcentaje base de la liquidación es 0: indíquelo aquí o en los parámetros de la novedad.`);
  }

  // ── EGRESOS: petróleo CONSUMIDO por faena. Precio de la faena: el editado en la liquidación > el general de la liquidación > el de la faena ──
  const editadasFaena = new Map((edicion?.faenas || []).map((f) => [String(f.faenaId), f]));
  const guardadasFaena = new Map((liq?.faenas || []).map((f) => [String(f.faenaPescaConsumoId), f]));
  const faenasPetroleo = faenas.map((f) => {
    const precioFaena = n(f.PrecioGalonPetroleoSoles);
    const editado = elegir(editadasFaena.get(String(f.id))?.precioGalonPetroleo, guardadasFaena.get(String(f.id))?.precioGalonPetroleo);
    const precioGalon = hayValor(editado) ? n(editado) : (parametros.precioGalonPetroleo ?? precioFaena);
    // Galones consumidos: los ingresa el usuario en la liquidación (los datos de la faena y de la descarga son aproximados y solo sirven de referencia)
    const editadoGalones = elegir(editadasFaena.get(String(f.id))?.galonesPetroleo, guardadasFaena.get(String(f.id))?.galonesPetroleo);
    const galones = hayValor(editadoGalones) ? n(editadoGalones) : n(f.combustibleConsumido);
    return {
      faenaId: f.id,
      fecha: f.fechaDescarga || f.fechaSalida,
      galones,
      galonesDefecto: n(f.combustibleConsumido),
      // Referencia (aproximada) de la descarga: lo abastecido para la faena y lo calculado por recorrido en millas
      referenciaAbastecido: n(f.descargaFaenaConsumo?.combustibleAbastecidoGalones),
      referenciaCalculado: n(f.descargaFaenaConsumo?.combustibleConsumido),
      precioGalon,
      precioGalonFaena: precioFaena,
      total: r2(galones * precioGalon),
      editado: hayValor(editado),
      editadoGalones: hayValor(editadoGalones),
    };
  });
  const petroleoLineas = faenasPetroleo
    .filter((f) => f.galones > 0)
    .map(({ editado, editadoGalones, galonesDefecto, referenciaAbastecido, referenciaCalculado, ...linea }) => linea);
  for (const l of petroleoLineas) {
    if (l.precioGalon <= 0) advertencias.push(`${prefijo}La faena ${l.faenaId} consumió ${l.galones} galones de petróleo pero no tiene precio del galón: indíquelo en la faena o en la tabla "Precios por faena" de esta liquidación.`);
  }
  const totalPetroleo = r2(petroleoLineas.reduce((s, l) => s + l.total, 0));
  const totalGalones = r2(petroleoLineas.reduce((s, l) => s + l.galones, 0));

  // ── EGRESOS: gastos y adelantos de la entrega a rendir (DetMovsEntregaRendir) de ESTE bloque ──
  const gastos = [];
  const adelantos = [];
  for (const mov of movimientos) {
    if (mov.tipoMovimiento?.esIngreso) continue;
    if (!esEnSoles(mov)) {
      advertencias.push(`${prefijo}El movimiento ${mov.id} (${mov.descripcion || "sin descripción"}) está en ${mov.moneda?.simbolo || "otra moneda"} y NO se incluyó: la liquidación se hace en soles.`);
      continue;
    }
    const linea = {
      movimientoId: mov.id,
      fecha: mov.fechaMovimiento,
      grupo: mov.tipoMovimiento?.categoria?.nombre || mov.tipoMovimiento?.nombre || "OTROS GASTOS",
      concepto: mov.descripcion || mov.tipoMovimiento?.nombre || "",
      monto: r2(mov.monto),
    };
    (esAdelanto(mov) ? adelantos : gastos).push(linea);
  }
  const totalGastos = r2(gastos.reduce((s, l) => s + l.monto, 0));
  const totalAdelantos = r2(adelantos.reduce((s, l) => s + l.monto, 0));

  // ── RESUMEN del bloque ──
  const totalEgresos = r2(totalPetroleo + totalGastos);
  const utilidad = r2(totalIngresos - totalEgresos);
  const baseTripulantes = r2((utilidad * parametros.porcentajeBaseLiqPesca) / 100);
  const totalPorCobrar = r2(baseTripulantes - totalAdelantos);
  const divisor = parametros.cantPersonalCalcComisionMotorista * parametros.cantDivisoriaCalcComisionMotorista;
  const motorista = divisor > 0 ? r2(baseTripulantes / divisor) : 0;
  if (divisor <= 0 && (faenas.length > 0 || movimientos.length > 0)) advertencias.push(`${prefijo}La cantidad de personal o el divisor del motorista es 0: la comisión del motorista sale en 0.`);
  const patron = r2(totalKg * parametros.precioxKgCalculoComisionPatron);
  const totalPorPagar = r2(totalPorCobrar + motorista + patron);

  return {
    lineas,
    totalCubetas,
    totalKg,
    totalTm,
    parametros,
    parametrosEditados,
    defectoParametros,
    faenasPetroleo,
    petroleoLineas,
    gastos,
    adelantos,
    resumen: { totalIngresos, totalPetroleo, totalGalones, totalGastos, totalEgresos, utilidad, baseTripulantes, totalAdelantos, totalPorCobrar, motorista, patron, totalPorPagar },
  };
};

const SUMAS_RESUMEN = ["totalIngresos", "totalPetroleo", "totalGastos", "totalEgresos", "utilidad", "baseTripulantes", "totalAdelantos", "totalPorCobrar", "motorista", "patron", "totalPorPagar"];

const agruparGastos = (gastos) =>
  [...new Set(gastos.map((g) => g.grupo))].map((grupo) => ({
    grupo,
    lineas: gastos.filter((g) => g.grupo === grupo),
    total: r2(gastos.filter((g) => g.grupo === grupo).reduce((s, l) => s + l.monto, 0)),
  }));

const datosNovedad = (novedad) => ({ id: novedad.id, nombre: novedad.nombre, numeroResolucion: novedad.numeroResolucion, fechaInicio: novedad.fechaInicio, fechaFin: novedad.fechaFin, empresa: novedad.empresa });

/** Fila por faena para la tabla "Precios por faena": ingresos, petróleo, utilidad directa de la faena y (en la final) la katana. */
const filaFaena = (faena, { bloque, ingresosFaena, kgFaena, katana = null, duenio = null }) => {
  const petroleo = bloque.faenasPetroleo.find((f) => String(f.faenaId) === String(faena.id));
  return {
    faenaId: faena.id,
    fecha: faena.fechaDescarga || faena.fechaSalida,
    kg: r3(kgFaena),
    tm: r3(kgFaena / 1000),
    ingresos: r2(ingresosFaena),
    galones: petroleo.galones,
    galonesDefecto: petroleo.galonesDefecto,
    referenciaAbastecido: petroleo.referenciaAbastecido,
    referenciaCalculado: petroleo.referenciaCalculado,
    precioGalon: petroleo.precioGalon,
    precioGalonDefecto: petroleo.precioGalonFaena,
    totalPetroleo: petroleo.total,
    // Rentabilidad directa de la faena: sus ingresos menos su petróleo (los gastos de la entrega a rendir son de la embarcación y se reparten por liquidación)
    utilidad: r2(ingresosFaena - petroleo.total),
    kgKatana: katana?.kgKatana ?? 0,
    precioKatana: katana?.precioKatana ?? 0,
    precioKatanaDefecto: katana?.precioKatanaDefecto ?? 0,
    totalKatana: katana?.totalKatana ?? 0,
    liquidacionId: duenio?.id ?? null,
    parcialOrden: duenio?.orden ?? null,
    // El petróleo se edita donde está la faena (parcial o final); la katana solo en la liquidación final
    editado: { galonesPetroleo: petroleo.editadoGalones, precioGalonPetroleo: petroleo.editado, precioKatanaPorKg: katana?.editado ?? false },
  };
};

/**
 * Calcula la liquidación FINAL de la embarcación: suma de las liquidaciones parciales más el resto (faenas y gastos que ninguna parcial incluyó)
 * y la katana, que se calcula una sola vez con las TN totales de la embarcación y los precios de cada faena.
 * @param {Object} [edicion] valores en edición que aún no se guardaron: { numeroLiquidacion, fechaLiquidacion, observaciones, parametros, lineas, faenas }
 */
const calcular = async (novedadId, embarcacionId, edicion = null) => {
  try {
    const ctx = await cargarContexto(novedadId, embarcacionId);
    const { novedad, embarcacion, faenas, final, parciales } = ctx;
    const advertencias = [];

    const bloquesDef = [
      {
        liq: final,
        edicion,
        duenio: null,
        faenas: faenas.filter((f) => !ctx.parcialDeFaena.has(String(f.id))),
        movimientos: ctx.movimientos.filter((m) => !ctx.parcialDeMovimiento.has(String(m.id))),
        prefijo: "",
      },
      ...parciales.map((p) => ({
        liq: p,
        edicion: null,
        duenio: p,
        faenas: faenas.filter((f) => ctx.parcialDeFaena.get(String(f.id))?.id === p.id),
        movimientos: ctx.movimientos.filter((m) => ctx.parcialDeMovimiento.get(String(m.id))?.id === p.id),
        prefijo: `Parcial ${p.orden}: `,
      })),
    ];
    for (const b of bloquesDef) b.lineas = calcularLineasIngresos(b.faenas, b.liq, b.edicion, advertencias, b.prefijo);
    const todasLineas = bloquesDef.flatMap((b) => b.lineas);
    const totalKg = r3(todasLineas.reduce((s, l) => s + l.kg, 0));
    const totalTm = r3(totalKg / 1000);
    const totalIngresos = r2(todasLineas.reduce((s, l) => s + l.total, 0));
    const totalCubetas = r2(todasLineas.reduce((s, l) => s + l.nroCubetas, 0));
    if (todasLineas.length === 0) advertencias.push("La embarcación no tiene descargas en esta novedad: no hay ingresos.");
    const promedioKatana = totalKg > 0 ? r2(totalIngresos / totalKg) : 0;
    for (const b of bloquesDef) b.calculo = calcularBloque({ novedad, liq: b.liq, edicion: b.edicion, faenas: b.faenas, movimientos: b.movimientos, lineas: b.lineas, promedioKatana, prefijo: b.prefijo, advertencias });
    const bloqueFinal = bloquesDef[0].calculo;
    const parametros = bloqueFinal.parametros;
    const parametrosEditados = bloqueFinal.parametrosEditados;

    // ── KATANA: premio final por embarcación, según el total de TN descargadas (rango de la tabla de la empresa) ──
    const rangos = await prisma.katanaTripulacion.findMany({ where: { empresaId: novedad.empresaId }, orderBy: { rangoInicialTn: "asc" } });
    const rango = rangos.find((r) => totalTm >= n(r.rangoInicialTn) && totalTm < n(r.rangoFinaTn)) || null;
    const katanaKg = rango ? n(rango.kgOtorgadoCalculo) : 0;
    if (!rango && totalTm > 0) advertencias.push(`Las ${totalTm} TN de la embarcación no caen en ningún rango de katana de la empresa: no se otorga katana.`);
    // El precio de katana de cada faena se edita siempre en la liquidación final
    const katanaEditadaFaena = new Map((edicion?.faenas || []).map((f) => [String(f.faenaId), f]));
    const katanaGuardadaFaena = new Map((final?.faenas || []).map((f) => [String(f.faenaPescaConsumoId), f]));
    const kgPorFaena = new Map();
    const ingresoPorFaena = new Map();
    for (const l of todasLineas) {
      kgPorFaena.set(String(l.faenaId), (kgPorFaena.get(String(l.faenaId)) || 0) + l.kg);
      ingresoPorFaena.set(String(l.faenaId), (ingresoPorFaena.get(String(l.faenaId)) || 0) + l.total);
    }
    const faenasConKg = faenas.filter((f) => (kgPorFaena.get(String(f.id)) || 0) > 0);
    const ultimaConKg = faenasConKg.length > 0 ? String(faenasConKg[faenasConKg.length - 1].id) : null;
    let kgKatanaPorRepartir = katanaKg;
    const faenasPrecios = faenas.map((f) => {
      const clave = String(f.id);
      const kg = r3(kgPorFaena.get(clave) || 0);
      const defectoKatana = kg > 0 ? r2((ingresoPorFaena.get(clave) || 0) / kg) : 0;
      const editadoKatana = elegir(katanaEditadaFaena.get(clave)?.precioKatanaPorKg, katanaGuardadaFaena.get(clave)?.precioKatanaPorKg);
      const precioKatana = hayValor(editadoKatana) ? n(editadoKatana) : parametrosEditados.precioKatanaPorKg ? parametros.precioKatanaPorKg : defectoKatana;
      // Reparto proporcional a los kg descargados; la última faena con kg toma el resto para que la suma sea exactamente la del rango
      const kgKatana = kg <= 0 || totalKg <= 0 ? 0 : clave === ultimaConKg ? r3(kgKatanaPorRepartir) : r3((katanaKg * kg) / totalKg);
      kgKatanaPorRepartir -= kgKatana;
      if (kgKatana > 0 && precioKatana <= 0) advertencias.push(`La faena ${f.id} recibe ${kgKatana} kg de katana pero no tiene precio por kg: indíquelo en la tabla "Precios por faena" de esta liquidación.`);
      const bloque = bloquesDef.find((b) => b.faenas.some((x) => x.id === f.id));
      return filaFaena(f, {
        bloque: bloque.calculo,
        ingresosFaena: ingresoPorFaena.get(clave) || 0,
        kgFaena: kg,
        duenio: bloque.duenio,
        katana: { kgKatana, precioKatana, precioKatanaDefecto: defectoKatana, totalKatana: r2(kgKatana * precioKatana), editado: hayValor(editadoKatana) },
      });
    });
    const totalKatana = r2(faenasPrecios.reduce((s, f) => s + f.totalKatana, 0));
    const katana = {
      tnTotal: totalTm,
      rango: rango ? { inicial: n(rango.rangoInicialTn), final: n(rango.rangoFinaTn) } : null,
      kg: katanaKg,
      // Precio promedio ponderado de las faenas (cada una se valoriza a su propio precio)
      precioPorKg: katanaKg > 0 ? r2(totalKatana / katanaKg) : parametros.precioKatanaPorKg,
      total: totalKatana,
    };

    // ── RESUMEN GLOBAL = suma de los bloques (parciales + resto) + katana ──
    const resumen = Object.fromEntries(SUMAS_RESUMEN.map((campo) => [campo, r2(bloquesDef.reduce((s, b) => s + b.calculo.resumen[campo], 0))]));
    resumen.totalGalones = r2(bloquesDef.reduce((s, b) => s + b.calculo.resumen.totalGalones, 0));
    resumen.katana = katana;
    resumen.totalFinal = r2(resumen.totalPorPagar + katana.total);

    const marcarDuenio = (lineas, b) => lineas.map((l) => ({ ...l, liquidacionId: b.duenio?.id ?? null, parcialOrden: b.duenio?.orden ?? null }));
    const gastosLineas = bloquesDef.flatMap((b) => marcarDuenio(b.calculo.gastos, b)).sort((a, c) => new Date(a.fecha || 0) - new Date(c.fecha || 0));
    const adelantosLineas = bloquesDef.flatMap((b) => marcarDuenio(b.calculo.adelantos, b)).sort((a, c) => new Date(a.fecha || 0) - new Date(c.fecha || 0));

    // Patrón y motorista de la embarcación: los de la última faena que los tenga
    const ultimaConPatron = [...faenas].reverse().find((f) => f.patron);
    const ultimaConMotorista = [...faenas].reverse().find((f) => f.motorista);

    return {
      novedad: datosNovedad(novedad),
      embarcacion: { id: embarcacion.id, nombre: nombreEmbarcacion(embarcacion), matricula: embarcacion.matricula },
      patron: nombrePersona(ultimaConPatron?.patron),
      motorista: nombrePersona(ultimaConMotorista?.motorista),
      liquidacion: {
        id: final?.id ?? null,
        esParcial: false,
        numeroLiquidacion: elegir(edicion?.numeroLiquidacion, final?.numeroLiquidacion) ?? "",
        fechaLiquidacion: elegir(edicion?.fechaLiquidacion, final?.fechaLiquidacion),
        observaciones: elegir(edicion?.observaciones, final?.observaciones) ?? "",
        urlLiquidacionPdf: final?.urlLiquidacionPdf ?? null,
      },
      parametros,
      parametrosEditados,
      defectoParametros: bloqueFinal.defectoParametros,
      ingresos: {
        lineas: bloquesDef.flatMap((b) => marcarDuenio(b.lineas, b)).sort((a, c) => new Date(a.fecha || 0) - new Date(c.fecha || 0)),
        totalCubetas,
        totalKg,
        totalTm,
        total: totalIngresos,
      },
      petroleo: {
        lineas: bloquesDef.flatMap((b) => marcarDuenio(b.calculo.petroleoLineas, b)).sort((a, c) => new Date(a.fecha || 0) - new Date(c.fecha || 0)),
        totalGalones: resumen.totalGalones,
        total: resumen.totalPetroleo,
      },
      gastos: { grupos: agruparGastos(gastosLineas), lineas: gastosLineas, total: resumen.totalGastos },
      adelantos: { lineas: adelantosLineas, total: resumen.totalAdelantos },
      faenas: faenasPrecios,
      // Liquidaciones parciales ya hechas (rentabilidad de cada una); la final las suma
      parciales: bloquesDef.slice(1).map((b) => ({
        id: b.duenio.id,
        orden: b.duenio.orden,
        fechaLiquidacion: b.duenio.fechaLiquidacion,
        observaciones: b.duenio.observaciones || "",
        faenaIds: b.faenas.map((f) => f.id),
        cantidadMovimientos: b.movimientos.length,
        toneladas: b.calculo.totalTm,
        resumen: b.calculo.resumen,
      })),
      // Lo que queda por liquidar en la final (ninguna parcial lo incluyó)
      resto: {
        faenaIds: bloquesDef[0].faenas.map((f) => f.id),
        cantidadMovimientos: bloquesDef[0].movimientos.length,
        resumen: bloqueFinal.resumen,
      },
      resumen,
      advertencias,
    };
  } catch (err) {
    manejarError(err, "calcular la liquidación de la embarcación");
  }
};

/**
 * Valida lo que el usuario marcó para una liquidación parcial: faenas de la embarcación que ninguna otra parcial incluya y
 * gastos o adelantos válidos de esta embarcación que ninguna otra parcial incluya. Cada rechazo dice qué corregir.
 */
const validarSeleccionParcial = (ctx, parcialActual, faenaIds, movimientoIds) => {
  const faenasSel = [...new Set((faenaIds || []).map(String))];
  const movsSel = [...new Set((movimientoIds || []).map(String))];
  if (faenasSel.length === 0) throw new ValidationError("Marque al menos una faena para la liquidación parcial.");
  const faenasValidas = new Set(ctx.faenas.map((f) => String(f.id)));
  for (const id of faenasSel) {
    if (!faenasValidas.has(id)) throw new ValidationError(`La faena ${id} no pertenece a esta embarcación en la novedad.`);
    const duenio = ctx.parcialDeFaena.get(id);
    if (duenio && duenio.id !== parcialActual?.id) throw new ValidationError(`La faena ${id} ya está en la liquidación parcial ${duenio.orden}: quítela de allí antes de incluirla en otra.`);
  }
  // Gastos propios de la novedad y gastos urgentes sin origen de pesca (estos últimos se reasignan al guardar)
  const elegibles = [...ctx.movimientos, ...ctx.candidatos].filter((m) => !m.tipoMovimiento?.esIngreso && esEnSoles(m));
  const movsValidos = new Set(elegibles.map((m) => String(m.id)));
  for (const id of movsSel) {
    if (!movsValidos.has(id)) {
      throw new ValidationError(`El movimiento ${id} no se puede incluir: debe ser un gasto o adelanto en soles de esta embarcación (o un gasto urgente de la empresa sin origen de pesca), marcado para la liquidación de tripulantes y validado por Tesorería.`);
    }
    const duenio = ctx.parcialDeMovimiento.get(id);
    if (duenio && duenio.id !== parcialActual?.id) throw new ValidationError(`El movimiento ${id} ya está en la liquidación parcial ${duenio.orden}: quítelo de allí antes de incluirlo en otra.`);
  }
  // Los que aún no son de la novedad (gastos urgentes) se reasignarán a Pesca de Consumo al guardar
  const propios = new Set(ctx.movimientos.map((m) => String(m.id)));
  const aReasignar = movsSel.filter((id) => !propios.has(id));
  return { faenasSel, movsSel, aReasignar };
};

/**
 * Calcula una liquidación PARCIAL (sin katana ni número): las faenas y los movimientos que el usuario marcó, con sus propios parámetros.
 * @param {Object} edicion { liquidacionId?, faenaIds, movimientoIds, fechaLiquidacion, observaciones, parametros, lineas, faenas }
 *   Sin faenaIds / movimientoIds se usan los guardados de la parcial.
 */
const calcularParcial = async (novedadId, embarcacionId, edicion = {}) => {
  try {
    const ctx = await cargarContexto(novedadId, embarcacionId);
    const parcial = edicion?.liquidacionId ? ctx.parciales.find((p) => String(p.id) === String(edicion.liquidacionId)) : null;
    if (edicion?.liquidacionId && !parcial) throw new NotFoundError(`La liquidación parcial ${edicion.liquidacionId} no existe en esta embarcación y novedad.`);
    const faenaIds = edicion?.faenaIds ?? parcial?.faenas.map((f) => f.faenaPescaConsumoId) ?? [];
    const movimientoIds = edicion?.movimientoIds ?? parcial?.movimientos.map((m) => m.detMovsEntregaRendirId) ?? [];
    const { faenasSel, movsSel, aReasignar } = validarSeleccionParcial(ctx, parcial, faenaIds, movimientoIds);

    const advertencias = [];
    const faenas = ctx.faenas.filter((f) => faenasSel.includes(String(f.id)));
    const movimientos = [...ctx.movimientos, ...ctx.candidatos].filter((m) => movsSel.includes(String(m.id)));
    const lineas = calcularLineasIngresos(faenas, parcial, edicion, advertencias, "");
    const bloque = calcularBloque({ novedad: ctx.novedad, liq: parcial, edicion, faenas, movimientos, lineas, promedioKatana: 0, prefijo: "", advertencias });
    if (lineas.length === 0) advertencias.push("Las faenas marcadas no tienen descargas: no hay ingresos en esta liquidación parcial.");
    const kgPorFaena = new Map();
    const ingresoPorFaena = new Map();
    for (const l of lineas) {
      kgPorFaena.set(String(l.faenaId), (kgPorFaena.get(String(l.faenaId)) || 0) + l.kg);
      ingresoPorFaena.set(String(l.faenaId), (ingresoPorFaena.get(String(l.faenaId)) || 0) + l.total);
    }
    const ultimaConPatron = [...faenas].reverse().find((f) => f.patron);
    const ultimaConMotorista = [...faenas].reverse().find((f) => f.motorista);
    const katanaVacia = { tnTotal: bloque.totalTm, rango: null, kg: 0, precioPorKg: 0, total: 0 };
    return {
      novedad: datosNovedad(ctx.novedad),
      embarcacion: { id: ctx.embarcacion.id, nombre: nombreEmbarcacion(ctx.embarcacion), matricula: ctx.embarcacion.matricula },
      patron: nombrePersona(ultimaConPatron?.patron),
      motorista: nombrePersona(ultimaConMotorista?.motorista),
      liquidacion: {
        id: parcial?.id ?? null,
        esParcial: true,
        orden: parcial?.orden ?? ctx.parciales.length + 1,
        numeroLiquidacion: "",
        fechaLiquidacion: elegir(edicion?.fechaLiquidacion, parcial?.fechaLiquidacion),
        observaciones: elegir(edicion?.observaciones, parcial?.observaciones) ?? "",
        urlLiquidacionPdf: null,
      },
      parametros: bloque.parametros,
      parametrosEditados: bloque.parametrosEditados,
      defectoParametros: bloque.defectoParametros,
      seleccion: { faenaIds: faenas.map((f) => f.id), movimientoIds: movimientos.map((m) => m.id) },
      // Gastos urgentes marcados que al guardar pasarán a Pesca de Consumo + esta novedad + el activo de la embarcación
      reasignaciones: movimientos
        .filter((m) => aReasignar.includes(String(m.id)))
        .map((m) => ({ movimientoId: m.id, concepto: m.descripcion || m.tipoMovimiento?.nombre || "", origenActual: m.moduloOrigen?.nombre || "", activoActual: m.activoAfecto?.nombre || "" })),
      ingresos: { lineas, totalCubetas: bloque.totalCubetas, totalKg: bloque.totalKg, totalTm: bloque.totalTm, total: bloque.resumen.totalIngresos },
      petroleo: { lineas: bloque.petroleoLineas, totalGalones: bloque.resumen.totalGalones, total: bloque.resumen.totalPetroleo },
      gastos: { grupos: agruparGastos(bloque.gastos), lineas: bloque.gastos, total: bloque.resumen.totalGastos },
      adelantos: { lineas: bloque.adelantos, total: bloque.resumen.totalAdelantos },
      faenas: faenas.map((f) => filaFaena(f, { bloque, ingresosFaena: ingresoPorFaena.get(String(f.id)) || 0, kgFaena: kgPorFaena.get(String(f.id)) || 0, duenio: parcial })),
      parciales: [],
      resumen: { ...bloque.resumen, katana: katanaVacia, totalFinal: bloque.resumen.totalPorPagar },
      advertencias,
    };
  } catch (err) {
    manejarError(err, "calcular la liquidación parcial");
  }
};

/** Liquidación parcial guardada (con las faenas y los movimientos que incluyó). */
const obtenerParcial = async (liquidacionId) => {
  try {
    const fila = await prisma.liquidacionPescaConsumo.findUnique({ where: { id: BigInt(liquidacionId) }, select: { id: true, esParcial: true, novedadPescaConsumoId: true, embarcacionId: true } });
    if (!fila || !fila.esParcial) throw new NotFoundError(`La liquidación parcial ${liquidacionId} no existe.`);
    return await calcularParcial(fila.novedadPescaConsumoId, fila.embarcacionId, { liquidacionId: fila.id });
  } catch (err) {
    manejarError(err, "consultar la liquidación parcial");
  }
};

/**
 * Faenas y movimientos que se pueden marcar en una liquidación parcial: los que ninguna otra parcial incluyó.
 * @param {number|null} liquidacionId parcial que se está editando (sus faenas y movimientos se ofrecen marcados)
 */
const disponiblesParcial = async (novedadId, embarcacionId, liquidacionId = null) => {
  try {
    const ctx = await cargarContexto(novedadId, embarcacionId);
    const actual = liquidacionId ? ctx.parciales.find((p) => String(p.id) === String(liquidacionId)) : null;
    const libre = (mapa, id) => {
      const duenio = mapa.get(String(id));
      return !duenio || duenio.id === actual?.id;
    };
    // Gastos que esta parcial ya reasignó: se muestran como tales para que el usuario sepa que se pueden deshacer quitándolos
    const reasignados = new Set((actual?.movimientos || []).filter((m) => m.origenReasignado).map((m) => String(m.detMovsEntregaRendirId)));
    const fila = (m, sinOrigen) => ({
      id: m.id,
      fecha: m.fechaMovimiento,
      grupo: m.tipoMovimiento?.categoria?.nombre || m.tipoMovimiento?.nombre || "OTROS GASTOS",
      concepto: m.descripcion || m.tipoMovimiento?.nombre || "",
      monto: r2(m.monto),
      esAdelanto: esAdelanto(m),
      // Gasto urgente sin origen de pesca: al incluirlo pasa a Pesca de Consumo + novedad + activo de la embarcación
      sinOrigen,
      reasignado: reasignados.has(String(m.id)),
      origenActual: m.moduloOrigen?.nombre || "",
      activoActual: m.activoAfecto?.nombre || "",
    });
    const elegible = (m) => !m.tipoMovimiento?.esIngreso && esEnSoles(m);
    return {
      embarcacion: nombreEmbarcacion(ctx.embarcacion),
      faenas: ctx.faenas
        .filter((f) => libre(ctx.parcialDeFaena, f.id))
        .map((f) => ({
          id: f.id,
          fecha: f.fechaDescarga || f.fechaSalida,
          especie: f.descargaFaenaConsumo?.especie?.nombre || "",
          toneladas: n(f.descargaFaenaConsumo?.toneladas),
          cubetas: n(f.descargaFaenaConsumo?.nroCubetas),
          galones: n(f.combustibleConsumido),
        })),
      movimientos: [
        ...ctx.movimientos.filter((m) => elegible(m) && libre(ctx.parcialDeMovimiento, m.id)).map((m) => fila(m, false)),
        ...ctx.candidatos.filter((m) => elegible(m) && libre(ctx.parcialDeMovimiento, m.id)).map((m) => fila(m, true)),
      ].sort((a, b) => new Date(a.fecha || 0) - new Date(b.fecha || 0)),
    };
  } catch (err) {
    manejarError(err, "listar las faenas y los gastos disponibles para la liquidación parcial");
  }
};

/** Embarcaciones con faenas en la novedad y el estado de su liquidación. */
const listarPorNovedad = async (novedadId) => {
  try {
    const novedad = await prisma.novedadPescaConsumo.findUnique({ where: { id: BigInt(novedadId) }, select: { id: true } });
    if (!novedad) throw new NotFoundError(`La novedad de pesca consumo ${novedadId} no existe.`);
    const faenas = await prisma.faenaPescaConsumo.findMany({
      where: { novedadPescaConsumoId: BigInt(novedadId), embarcacionId: { not: null } },
      select: { embarcacionId: true },
    });
    const ids = [...new Set(faenas.map((f) => String(f.embarcacionId)))];
    const filas = [];
    for (const id of ids) {
      const calculo = await calcular(novedadId, id).catch(() => null);
      const emb = calculo?.embarcacion || (await prisma.embarcacion.findUnique({ where: { id: BigInt(id) }, include: { activo: { select: { nombre: true } } } }).then((e) => ({ id: e.id, nombre: e.activo?.nombre || e.matricula, matricula: e.matricula })));
      filas.push({
        embarcacionId: emb.id,
        embarcacion: emb.nombre,
        matricula: emb.matricula,
        patron: calculo?.patron || "",
        motorista: calculo?.motorista || "",
        liquidacionId: calculo?.liquidacion.id ?? null,
        numeroLiquidacion: calculo?.liquidacion.numeroLiquidacion || "",
        urlLiquidacionPdf: calculo?.liquidacion.urlLiquidacionPdf ?? null,
        toneladas: calculo?.ingresos.totalTm ?? 0,
        utilidad: calculo?.resumen.utilidad ?? 0,
        totalFinal: calculo?.resumen.totalFinal ?? 0,
        advertencias: calculo?.advertencias.length ?? 0,
        parciales: calculo?.parciales ?? [],
        faenasPendientes: calculo?.resto.faenaIds.length ?? 0,
      });
    }
    return filas.sort((a, b) => a.embarcacion.localeCompare(b.embarcacion));
  } catch (err) {
    manejarError(err, "listar las liquidaciones de la novedad");
  }
};

/** Liquidación calculada de TODAS las embarcaciones de la novedad (resumen, distribución y comisiones). */
const resumenNovedad = async (novedadId) => {
  try {
    const filas = await listarPorNovedad(novedadId);
    const liquidaciones = [];
    for (const f of filas) liquidaciones.push(await calcular(novedadId, f.embarcacionId));
    const suma = (campo) => r2(liquidaciones.reduce((s, l) => s + l.resumen[campo], 0));
    return {
      novedad: liquidaciones[0]?.novedad || (await prisma.novedadPescaConsumo.findUnique({ where: { id: BigInt(novedadId) }, include: { empresa: { select: { id: true, razonSocial: true, ruc: true, logo: true } } } })),
      liquidaciones,
      totales: {
        totalIngresos: suma("totalIngresos"),
        totalEgresos: suma("totalEgresos"),
        utilidad: suma("utilidad"),
        baseTripulantes: suma("baseTripulantes"),
        totalAdelantos: suma("totalAdelantos"),
        totalPorCobrar: suma("totalPorCobrar"),
        motorista: suma("motorista"),
        patron: suma("patron"),
        totalPorPagar: suma("totalPorPagar"),
        katana: r2(liquidaciones.reduce((s, l) => s + l.resumen.katana.total, 0)),
        totalFinal: suma("totalFinal"),
        totalKg: r3(liquidaciones.reduce((s, l) => s + l.ingresos.totalKg, 0)),
      },
    };
  } catch (err) {
    manejarError(err, "resumir las liquidaciones de la novedad");
  }
};

/** Faenas con sus calas, especies y descargas (reporte de pesca y consolidado de la novedad). */
const datosReportes = async (novedadId) => {
  try {
    const novedad = await prisma.novedadPescaConsumo.findUnique({
      where: { id: BigInt(novedadId) },
      include: { empresa: { select: { id: true, razonSocial: true, ruc: true, logo: true } } },
    });
    if (!novedad) throw new NotFoundError(`La novedad de pesca consumo ${novedadId} no existe.`);
    const faenas = await prisma.faenaPescaConsumo.findMany({
      where: { novedadPescaConsumoId: BigInt(novedadId) },
      orderBy: [{ fechaSalida: "asc" }, { id: "asc" }],
      include: {
        embarcacion: { select: { id: true, matricula: true, activo: { select: { nombre: true } } } },
        patron: { select: { nombres: true, apellidos: true } },
        motorista: { select: { nombres: true, apellidos: true } },
        puertoSalida: { select: { nombre: true } },
        puertoDescarga: { select: { nombre: true } },
        calas: { orderBy: { fechaHoraInicio: "asc" }, include: { especiesPescadas: { include: { especie: { select: { nombre: true } } } } } },
        descargaFaenaConsumo: { include: { especie: { select: { nombre: true } } } },
      },
    });
    return {
      novedad: { id: novedad.id, nombre: novedad.nombre, numeroResolucion: novedad.numeroResolucion, fechaInicio: novedad.fechaInicio, fechaFin: novedad.fechaFin, toneladasCapturadas: novedad.toneladasCapturadas, empresa: novedad.empresa },
      faenas: faenas.map((f) => ({
        id: f.id,
        embarcacion: f.embarcacion?.activo?.nombre || f.embarcacion?.matricula || "SIN EMBARCACIÓN",
        matricula: f.embarcacion?.matricula || "",
        patron: nombrePersona(f.patron),
        motorista: nombrePersona(f.motorista),
        fechaSalida: f.fechaSalida,
        fechaDescarga: f.fechaDescarga,
        puertoSalida: f.puertoSalida?.nombre || "",
        puertoDescarga: f.puertoDescarga?.nombre || "",
        toneladasCapturadas: n(f.toneladasCapturadasFaena),
        combustibleConsumido: n(f.combustibleConsumido),
        recorridoMillasNauticas: n(f.recorridoMillasNauticas),
        calas: f.calas.map((c) => ({
          id: c.id,
          inicio: c.fechaHoraInicio,
          fin: c.fechaHoraFin,
          lugar: c.lugarUbicacionGeografica || "",
          toneladas: n(c.toneladasCapturadas),
          especies: c.especiesPescadas.map((e) => ({ especie: e.especie?.nombre || "", toneladas: n(e.toneladas), juveniles: n(e.porcentajeJuveniles) })),
        })),
        descarga: f.descargaFaenaConsumo
          ? {
              especie: f.descargaFaenaConsumo.especie?.nombre || "",
              toneladas: n(f.descargaFaenaConsumo.toneladas),
              cubetas: n(f.descargaFaenaConsumo.nroCubetas),
              precioPorKg: n(f.descargaFaenaConsumo.precioPorKgEspecie),
              precioTotal: n(f.descargaFaenaConsumo.precioTotal),
              inicio: f.descargaFaenaConsumo.fechaHoraInicioDescarga,
            }
          : null,
      })),
    };
  } catch (err) {
    manejarError(err, "obtener los datos de los reportes de la novedad");
  }
};

const aDecimalOpcional = (valor, nombre) => {
  if (!hayValor(valor)) return null;
  const numero = Number(valor);
  if (!Number.isFinite(numero) || numero < 0) throw new ValidationError(`${nombre} debe ser un número mayor o igual a cero.`);
  return numero;
};

/** Guarda el número, la fecha, los valores editados y las líneas editadas de la liquidación FINAL de una embarcación. */
const guardar = async (novedadId, embarcacionId, data = {}, usuarioId = null) => {
  try {
    const ctx = await cargarContexto(novedadId, embarcacionId);
    const numero = hayValor(data.numeroLiquidacion) ? String(data.numeroLiquidacion).trim() : null;
    if (numero && numero.length > 30) throw new ValidationError("El número de liquidación admite como máximo 30 caracteres.");
    const p = data.parametros || {};
    const campos = {
      numeroLiquidacion: numero,
      fechaLiquidacion: hayValor(data.fechaLiquidacion) ? new Date(data.fechaLiquidacion) : null,
      observaciones: hayValor(data.observaciones) ? String(data.observaciones).trim().slice(0, 250) : null,
      porcentajeBaseLiqPesca: aDecimalOpcional(p.porcentajeBaseLiqPesca, "El porcentaje base"),
      cantPersonalCalcComisionMotorista: aDecimalOpcional(p.cantPersonalCalcComisionMotorista, "La cantidad de personal"),
      cantDivisoriaCalcComisionMotorista: aDecimalOpcional(p.cantDivisoriaCalcComisionMotorista, "El divisor del motorista"),
      precioxKgCalculoComisionPatron: aDecimalOpcional(p.precioxKgCalculoComisionPatron, "El precio por kg del patrón"),
      precioKatanaPorKg: aDecimalOpcional(p.precioKatanaPorKg, "El precio por kg de la katana"),
      precioGalonPetroleo: aDecimalOpcional(p.precioGalonPetroleo, "El precio del galón de petróleo"),
    };
    // La final solo edita lo que ninguna liquidación parcial incluyó; lo demás se edita en su parcial
    const faenasLibres = ctx.faenas.filter((f) => !ctx.parcialDeFaena.has(String(f.id)));
    const descargasLibres = new Set(faenasLibres.map((f) => String(f.descargaFaenaConsumo?.id)).filter((id) => id !== "undefined"));
    const lineas = (data.lineas || []).map((l) => {
      if (!descargasLibres.has(String(l.descargaId))) {
        throw new ValidationError(`La descarga ${l.descargaId} no se puede editar aquí: ya fue liquidada en una liquidación parcial (o no pertenece a esta embarcación). Edítela en su liquidación parcial.`);
      }
      return {
        descargaFaenaConsumoId: BigInt(l.descargaId),
        nroCubetas: aDecimalOpcional(l.nroCubetas, "Las cubetas"),
        kgPorCubeta: aDecimalOpcional(l.kgPorCubeta, "Los kg por cubeta"),
        precioPorKg: aDecimalOpcional(l.precioPorKg, "El precio por kg"),
      };
    });
    // Precios por faena: el petróleo solo de las faenas de la final; la katana (premio final) de cualquier faena
    const faenasValidas = new Set(ctx.faenas.map((f) => String(f.id)));
    const preciosFaena = (data.faenas || []).map((f) => {
      if (!faenasValidas.has(String(f.faenaId))) throw new ValidationError(`La faena ${f.faenaId} no pertenece a esta embarcación en la novedad.`);
      const parcialDeLaFaena = ctx.parcialDeFaena.get(String(f.faenaId));
      if (parcialDeLaFaena && (hayValor(f.precioGalonPetroleo) || hayValor(f.galonesPetroleo))) {
        throw new ValidationError(`Los galones y el precio del galón de la faena ${f.faenaId} se editan en su liquidación parcial ${parcialDeLaFaena.orden}, no en la final.`);
      }
      return {
        faenaPescaConsumoId: BigInt(f.faenaId),
        galonesPetroleo: aDecimalOpcional(f.galonesPetroleo, `Los galones de petróleo de la faena ${f.faenaId}`),
        precioGalonPetroleo: aDecimalOpcional(f.precioGalonPetroleo, `El precio del galón de petróleo de la faena ${f.faenaId}`),
        precioKatanaPorKg: aDecimalOpcional(f.precioKatanaPorKg, `El precio por kg de katana de la faena ${f.faenaId}`),
      };
    });

    await prisma.$transaction(async (tx) => {
      const cabecera = ctx.final
        ? await tx.liquidacionPescaConsumo.update({ where: { id: ctx.final.id }, data: { ...campos, actualizadoPor: usuarioId } })
        : await tx.liquidacionPescaConsumo.create({ data: { novedadPescaConsumoId: BigInt(novedadId), embarcacionId: BigInt(embarcacionId), esParcial: false, ...campos, creadoPor: usuarioId, actualizadoPor: usuarioId } });
      // Solo se guardan las líneas y faenas con algún valor editado; una sin ediciones vuelve a usar los valores de la descarga o de la faena
      await tx.liquidacionPescaConsumoLinea.deleteMany({ where: { liquidacionPescaConsumoId: cabecera.id } });
      const conEdicion = lineas.filter((l) => hayValor(l.nroCubetas) || hayValor(l.kgPorCubeta) || hayValor(l.precioPorKg));
      if (conEdicion.length > 0) {
        await tx.liquidacionPescaConsumoLinea.createMany({ data: conEdicion.map((l) => ({ ...l, liquidacionPescaConsumoId: cabecera.id })) });
      }
      await tx.liquidacionPescaConsumoFaena.deleteMany({ where: { liquidacionPescaConsumoId: cabecera.id } });
      const faenasConPrecio = preciosFaena.filter((f) => hayValor(f.galonesPetroleo) || hayValor(f.precioGalonPetroleo) || hayValor(f.precioKatanaPorKg));
      if (faenasConPrecio.length > 0) {
        await tx.liquidacionPescaConsumoFaena.createMany({ data: faenasConPrecio.map((f) => ({ ...f, liquidacionPescaConsumoId: cabecera.id })) });
      }
    });
    return await calcular(novedadId, embarcacionId);
  } catch (err) {
    manejarError(err, "guardar la liquidación de la embarcación");
  }
};

/** Elimina la liquidación FINAL de la embarcación (las parciales siguen: se eliminan una por una). */
const eliminar = async (novedadId, embarcacionId) => {
  try {
    const existente = await prisma.liquidacionPescaConsumo.findFirst({
      where: { novedadPescaConsumoId: BigInt(novedadId), embarcacionId: BigInt(embarcacionId), esParcial: false },
    });
    if (!existente) throw new NotFoundError("La embarcación no tiene una liquidación final guardada en esta novedad.");
    await prisma.liquidacionPescaConsumo.delete({ where: { id: existente.id } });
    return { eliminado: true };
  } catch (err) {
    manejarError(err, "eliminar la liquidación de la embarcación");
  }
};

/**
 * Cambia el activo (dimensión analítica) de un gasto en sus documentos ya generados: la orden de compra de la rendición y las líneas de gasto
 * de sus asientos. Solo la dimensión analítica; no cambia cuentas, importes ni el movimiento de caja. Un periodo contable cerrado no se toca.
 *  - aplicar: la OC pasa al activo nuevo y las líneas del asiento que llevaban el activo anterior también.
 *  - deshacer: lo que tenga el activo nuevo vuelve al anterior.
 */
const propagarActivoGasto = async (tx, detMovId, { nuevo, anterior, deshacer }) => {
  const ordenes = await tx.ordenCompra.findMany({
    where: { submoduloOrigenId: SUBMODULO_RENDICION_GASTOS, procesoOrigenId: Number(detMovId) },
    select: { id: true },
  });
  const asientos = await tx.asientoContable.findMany({
    where: {
      OR: [
        { ordenesCompra: { some: { id: { in: ordenes.map((o) => o.id) } } } },
        { submoduloOrigenId: SUBMODULO_RENDICION_GASTOS, procesoOrigenId: Number(detMovId) },
      ],
    },
    select: { id: true, numeroAsiento: true, periodoContable: { select: { estadoId: true, nombrePeriodo: true } } },
  });
  const cerrados = asientos.filter((a) => [ESTADO_PERIODO_CONTABLE.CERRADO, ESTADO_PERIODO_CONTABLE.BLOQUEADO].includes(Number(a.periodoContable?.estadoId)));
  if (cerrados.length > 0) {
    throw new ValidationError(
      `No se puede cambiar el activo del gasto ${detMovId}: sus asientos (${cerrados.map((a) => `${a.numeroAsiento} - ${a.periodoContable?.nombrePeriodo || "periodo cerrado"}`).join(", ")}) pertenecen a un periodo contable cerrado. Reabra el periodo o no incluya este gasto en la liquidación.`,
    );
  }
  const ordenIds = ordenes.map((o) => o.id);
  const asientoIds = asientos.map((a) => a.id);
  // Las líneas del asiento solo cambian si ya llevaban el activo anterior del gasto (así se hizo su asiento); las que nunca tuvieron activo siguen sin él
  if (deshacer) {
    if (ordenIds.length > 0) await tx.ordenCompra.updateMany({ where: { id: { in: ordenIds }, activoAfectoId: nuevo }, data: { activoAfectoId: anterior } });
    if (asientoIds.length > 0 && anterior) await tx.detalleAsientoContable.updateMany({ where: { asientoContableId: { in: asientoIds }, activoId: nuevo }, data: { activoId: anterior } });
    return;
  }
  if (ordenIds.length > 0) await tx.ordenCompra.updateMany({ where: { id: { in: ordenIds } }, data: { activoAfectoId: nuevo } });
  if (asientoIds.length > 0 && anterior) {
    await tx.detalleAsientoContable.updateMany({ where: { asientoContableId: { in: asientoIds }, activoId: anterior }, data: { activoId: nuevo } });
  }
};

/** Gasto urgente sin origen de pesca ► pasa a Pesca de Consumo + novedad + activo de la embarcación. Devuelve lo anterior para poder deshacerlo. */
const reasignarOrigenGasto = async (tx, ctx, movimientoId, usuarioId) => {
  const mov = await tx.detMovsEntregaRendir.findUnique({ where: { id: BigInt(movimientoId) }, include: { moduloOrigen: { select: { modeloDocumentoOrigen: true } } } });
  if (!mov || !MODELOS_ORIGEN_GASTO_URGENTE.includes(mov.moduloOrigen?.modeloDocumentoOrigen)) {
    throw new ValidationError(`El gasto ${movimientoId} cambió de origen mientras se guardaba la liquidación: vuelva a abrir la liquidación parcial y márquelo de nuevo.`);
  }
  const activoNuevo = ctx.embarcacion.activoId;
  await propagarActivoGasto(tx, mov.id, { nuevo: activoNuevo, anterior: mov.activoAfectoId, deshacer: false });
  await tx.detMovsEntregaRendir.update({
    where: { id: mov.id },
    data: { moduloOrigenId: ctx.moduloPescaConsumoId, documentoOrigenId: ctx.novedad.id, activoAfectoId: activoNuevo, actualizadoPorId: usuarioId },
  });
  return { origenReasignado: true, moduloOrigenIdAnterior: mov.moduloOrigenId, documentoOrigenIdAnterior: mov.documentoOrigenId, activoAfectoIdAnterior: mov.activoAfectoId };
};

/** Deshace la reasignación de un gasto: vuelve a su origen, activo y documentos anteriores (no hace nada si nunca se reasignó). */
const restaurarOrigenGasto = async (tx, fila, usuarioId) => {
  if (!fila.origenReasignado) return;
  const mov = await tx.detMovsEntregaRendir.findUnique({ where: { id: fila.detMovsEntregaRendirId }, select: { id: true, activoAfectoId: true } });
  if (!mov) return;
  await propagarActivoGasto(tx, mov.id, { nuevo: mov.activoAfectoId, anterior: fila.activoAfectoIdAnterior, deshacer: true });
  await tx.detMovsEntregaRendir.update({
    where: { id: mov.id },
    data: { moduloOrigenId: fila.moduloOrigenIdAnterior, documentoOrigenId: fila.documentoOrigenIdAnterior, activoAfectoId: fila.activoAfectoIdAnterior, actualizadoPorId: usuarioId },
  });
};

/**
 * Deja los gastos de la parcial iguales a lo marcado: los quitados se restauran (si se habían reasignado) y los agregados se reasignan
 * (si eran gastos urgentes sin origen de pesca). Las filas que ya estaban conservan lo anterior guardado para poder deshacerlo luego.
 */
const sincronizarMovimientos = async (tx, ctx, liquidacionId, parcialActual, movsSel, aReasignar, usuarioId) => {
  const existentes = parcialActual?.movimientos || [];
  const marcados = new Set(movsSel);
  for (const fila of existentes.filter((f) => !marcados.has(String(f.detMovsEntregaRendirId)))) {
    await restaurarOrigenGasto(tx, fila, usuarioId);
    await tx.liquidacionPescaConsumoMovimiento.delete({ where: { id: fila.id } });
  }
  const yaIncluidos = new Set(existentes.map((f) => String(f.detMovsEntregaRendirId)));
  for (const id of movsSel.filter((x) => !yaIncluidos.has(x))) {
    const reasignacion = aReasignar.includes(id) ? await reasignarOrigenGasto(tx, ctx, id, usuarioId) : {};
    await tx.liquidacionPescaConsumoMovimiento.create({ data: { liquidacionPescaConsumoId: liquidacionId, detMovsEntregaRendirId: BigInt(id), ...reasignacion } });
  }
};

/**
 * Crea (parcialActual = null) o actualiza una liquidación PARCIAL: las faenas y los gastos que el usuario marcó, sus parámetros,
 * sus precios de petróleo por faena y sus líneas de ingresos editadas. Una parcial no lleva katana ni número.
 */
const persistirParcial = async (ctx, novedadId, embarcacionId, parcialActual, data, usuarioId) => {
  const { faenasSel, movsSel, aReasignar } = validarSeleccionParcial(ctx, parcialActual, data.faenaIds, data.movimientoIds);
  const p = data.parametros || {};
  const campos = {
    fechaLiquidacion: hayValor(data.fechaLiquidacion) ? new Date(data.fechaLiquidacion) : null,
    observaciones: hayValor(data.observaciones) ? String(data.observaciones).trim().slice(0, 250) : null,
    porcentajeBaseLiqPesca: aDecimalOpcional(p.porcentajeBaseLiqPesca, "El porcentaje base"),
    cantPersonalCalcComisionMotorista: aDecimalOpcional(p.cantPersonalCalcComisionMotorista, "La cantidad de personal"),
    cantDivisoriaCalcComisionMotorista: aDecimalOpcional(p.cantDivisoriaCalcComisionMotorista, "El divisor del motorista"),
    precioxKgCalculoComisionPatron: aDecimalOpcional(p.precioxKgCalculoComisionPatron, "El precio por kg del patrón"),
    precioGalonPetroleo: aDecimalOpcional(p.precioGalonPetroleo, "El precio del galón de petróleo"),
  };
  const faenasMarcadas = ctx.faenas.filter((f) => faenasSel.includes(String(f.id)));
  const descargasMarcadas = new Set(faenasMarcadas.map((f) => String(f.descargaFaenaConsumo?.id)).filter((id) => id !== "undefined"));
  const lineas = (data.lineas || []).map((l) => {
    if (!descargasMarcadas.has(String(l.descargaId))) throw new ValidationError(`La descarga ${l.descargaId} no pertenece a las faenas marcadas de esta liquidación parcial.`);
    return {
      descargaFaenaConsumoId: BigInt(l.descargaId),
      nroCubetas: aDecimalOpcional(l.nroCubetas, "Las cubetas"),
      kgPorCubeta: aDecimalOpcional(l.kgPorCubeta, "Los kg por cubeta"),
      precioPorKg: aDecimalOpcional(l.precioPorKg, "El precio por kg"),
    };
  }).filter((l) => hayValor(l.nroCubetas) || hayValor(l.kgPorCubeta) || hayValor(l.precioPorKg));
  const preciosGalon = new Map(
    (data.faenas || []).map((f) => {
      if (!faenasSel.includes(String(f.faenaId))) throw new ValidationError(`La faena ${f.faenaId} no está marcada en esta liquidación parcial: no se puede guardar su precio del galón.`);
      return [
        String(f.faenaId),
        {
          precio: aDecimalOpcional(f.precioGalonPetroleo, `El precio del galón de petróleo de la faena ${f.faenaId}`),
          galones: aDecimalOpcional(f.galonesPetroleo, `Los galones de petróleo de la faena ${f.faenaId}`),
        },
      ];
    }),
  );

  const cabeceraId = await prisma.$transaction(async (tx) => {
    const cabecera = parcialActual
      ? await tx.liquidacionPescaConsumo.update({ where: { id: parcialActual.id }, data: { ...campos, actualizadoPor: usuarioId } })
      : await tx.liquidacionPescaConsumo.create({ data: { novedadPescaConsumoId: BigInt(novedadId), embarcacionId: BigInt(embarcacionId), esParcial: true, ...campos, creadoPor: usuarioId, actualizadoPor: usuarioId } });
    await tx.liquidacionPescaConsumoLinea.deleteMany({ where: { liquidacionPescaConsumoId: cabecera.id } });
    await tx.liquidacionPescaConsumoFaena.deleteMany({ where: { liquidacionPescaConsumoId: cabecera.id } });
    // Una fila por faena marcada: indica que la faena pertenece a esta parcial y guarda su precio del galón si se editó
    await tx.liquidacionPescaConsumoFaena.createMany({
      data: faenasSel.map((id) => ({
        liquidacionPescaConsumoId: cabecera.id,
        faenaPescaConsumoId: BigInt(id),
        galonesPetroleo: preciosGalon.get(id)?.galones ?? null,
        precioGalonPetroleo: preciosGalon.get(id)?.precio ?? null,
      })),
    });
    await sincronizarMovimientos(tx, ctx, cabecera.id, parcialActual, movsSel, aReasignar, usuarioId);
    if (lineas.length > 0) {
      await tx.liquidacionPescaConsumoLinea.createMany({ data: lineas.map((l) => ({ ...l, liquidacionPescaConsumoId: cabecera.id })) });
    }
    return cabecera.id;
  }, { timeout: 60000, maxWait: 10000 });
  return calcularParcial(novedadId, embarcacionId, { liquidacionId: cabeceraId });
};

const crearParcial = async (novedadId, embarcacionId, data = {}, usuarioId = null) => {
  try {
    const ctx = await cargarContexto(novedadId, embarcacionId);
    return await persistirParcial(ctx, novedadId, embarcacionId, null, data, usuarioId);
  } catch (err) {
    manejarError(err, "crear la liquidación parcial");
  }
};

const guardarParcial = async (liquidacionId, data = {}, usuarioId = null) => {
  try {
    const fila = await prisma.liquidacionPescaConsumo.findUnique({ where: { id: BigInt(liquidacionId) }, select: { id: true, esParcial: true, novedadPescaConsumoId: true, embarcacionId: true } });
    if (!fila || !fila.esParcial) throw new NotFoundError(`La liquidación parcial ${liquidacionId} no existe.`);
    const ctx = await cargarContexto(fila.novedadPescaConsumoId, fila.embarcacionId);
    const parcial = ctx.parciales.find((p) => p.id === fila.id);
    return await persistirParcial(ctx, fila.novedadPescaConsumoId, fila.embarcacionId, parcial, data, usuarioId);
  } catch (err) {
    manejarError(err, "guardar la liquidación parcial");
  }
};

/** Elimina una liquidación parcial: sus faenas quedan libres y los gastos urgentes que reasignó vuelven a su origen y activo anteriores. */
const eliminarParcial = async (liquidacionId, usuarioId = null) => {
  try {
    const fila = await prisma.liquidacionPescaConsumo.findUnique({ where: { id: BigInt(liquidacionId) }, include: { movimientos: true, _count: { select: { faenas: true } } } });
    if (!fila || !fila.esParcial) throw new NotFoundError(`La liquidación parcial ${liquidacionId} no existe.`);
    await prisma.$transaction(async (tx) => {
      for (const movimiento of fila.movimientos) await restaurarOrigenGasto(tx, movimiento, usuarioId);
      await tx.liquidacionPescaConsumo.delete({ where: { id: fila.id } });
    }, { timeout: 60000, maxWait: 10000 });
    return {
      eliminado: true,
      faenasLiberadas: fila._count.faenas,
      movimientosLiberados: fila.movimientos.length,
      gastosRestaurados: fila.movimientos.filter((m) => m.origenReasignado).length,
    };
  } catch (err) {
    manejarError(err, "eliminar la liquidación parcial");
  }
};

export default { calcular, listarPorNovedad, resumenNovedad, datosReportes, guardar, eliminar, calcularParcial, obtenerParcial, disponiblesParcial, crearParcial, guardarParcial, eliminarParcial };
