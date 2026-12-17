import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, DatabaseError } from "../../utils/errors.js";
import { MONEDA_SOLES_ID } from "../../utils/letrasCambio.constants.js";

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

/**
 * Calcula la liquidación de una embarcación en una novedad.
 * @param {Object} [edicion] valores en edición que aún no se guardaron: { numeroLiquidacion, fechaLiquidacion, observaciones, parametros, lineas }
 */
const calcular = async (novedadId, embarcacionId, edicion = null) => {
  try {
    const novedad = await prisma.novedadPescaConsumo.findUnique({
      where: { id: BigInt(novedadId) },
      include: { empresa: { select: { id: true, razonSocial: true, ruc: true, logo: true, direccion: true } } },
    });
    if (!novedad) throw new NotFoundError(`La novedad de pesca consumo ${novedadId} no existe.`);
    const embarcacion = await prisma.embarcacion.findUnique({ where: { id: BigInt(embarcacionId) }, include: { activo: { select: { nombre: true } } } });
    if (!embarcacion) throw new NotFoundError(`La embarcación ${embarcacionId} no existe.`);

    const [faenas, guardada] = await Promise.all([
      cargarFaenas(novedadId, embarcacionId),
      prisma.liquidacionPescaConsumo.findUnique({
        where: { novedadPescaConsumoId_embarcacionId: { novedadPescaConsumoId: BigInt(novedadId), embarcacionId: BigInt(embarcacionId) } },
        include: { lineas: true, faenas: true },
      }),
    ]);
    if (faenas.length === 0) {
      throw new ValidationError(`La embarcación ${embarcacion.activo?.nombre || embarcacion.matricula} no tiene faenas en la novedad "${novedad.nombre}": no hay nada que liquidar.`);
    }

    const advertencias = [];
    const editadas = new Map((edicion?.lineas || []).map((l) => [String(l.descargaId), l]));
    const guardadas = new Map((guardada?.lineas || []).map((l) => [String(l.descargaFaenaConsumoId), l]));
    // Precios editados por faena (petróleo y katana): lo que se está editando y, si no, lo guardado
    const editadasFaena = new Map((edicion?.faenas || []).map((f) => [String(f.faenaId), f]));
    const guardadasFaena = new Map((guardada?.faenas || []).map((f) => [String(f.faenaPescaConsumoId), f]));
    const precioEditadoFaena = (faenaId, campo) => elegir(editadasFaena.get(String(faenaId))?.[campo], guardadasFaena.get(String(faenaId))?.[campo]);

    // ── INGRESOS: una fila por descarga ──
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
      if (kg <= 0) advertencias.push(`La descarga ${descarga.id} (${descarga.especie?.nombre || "sin especie"}) no tiene peso: indique las cubetas y los kg por cubeta.`);
      if (precioPorKg <= 0) advertencias.push(`La descarga ${descarga.id} (${descarga.especie?.nombre || "sin especie"}) no tiene precio por kg: indíquelo para que genere ingreso.`);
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
    lineas.sort((a, b) => new Date(a.fecha || 0) - new Date(b.fecha || 0));
    const totalCubetas = r2(lineas.reduce((s, l) => s + l.nroCubetas, 0));
    const totalKg = r3(lineas.reduce((s, l) => s + l.kg, 0));
    const totalTm = r3(totalKg / 1000);
    const totalIngresos = r2(lineas.reduce((s, l) => s + l.total, 0));
    if (lineas.length === 0) advertencias.push("La embarcación no tiene descargas en esta novedad: no hay ingresos.");

    // ── PARÁMETROS (editable: lo que se está editando, lo guardado o el de la novedad) ──
    const p = edicion?.parametros || {};
    const defectoParametros = {
      porcentajeBaseLiqPesca: n(novedad.porcentajeBaseLiqPesca),
      cantPersonalCalcComisionMotorista: n(novedad.cantPersonalCalcComisionMotorista),
      cantDivisoriaCalcComisionMotorista: n(novedad.cantDivisoriaCalcComisionMotorista),
      precioxKgCalculoComisionPatron: n(novedad.precioxKgCalculoComisionPatron),
      // La katana se paga, por defecto, al precio promedio por kg de lo descargado
      precioKatanaPorKg: totalKg > 0 ? r2(totalIngresos / totalKg) : 0,
      precioGalonPetroleo: null,
    };
    const parametros = {
      porcentajeBaseLiqPesca: n(elegir(p.porcentajeBaseLiqPesca, guardada?.porcentajeBaseLiqPesca, defectoParametros.porcentajeBaseLiqPesca)),
      cantPersonalCalcComisionMotorista: n(elegir(p.cantPersonalCalcComisionMotorista, guardada?.cantPersonalCalcComisionMotorista, defectoParametros.cantPersonalCalcComisionMotorista)),
      cantDivisoriaCalcComisionMotorista: n(elegir(p.cantDivisoriaCalcComisionMotorista, guardada?.cantDivisoriaCalcComisionMotorista, defectoParametros.cantDivisoriaCalcComisionMotorista)),
      precioxKgCalculoComisionPatron: n(elegir(p.precioxKgCalculoComisionPatron, guardada?.precioxKgCalculoComisionPatron, defectoParametros.precioxKgCalculoComisionPatron)),
      precioKatanaPorKg: n(elegir(p.precioKatanaPorKg, guardada?.precioKatanaPorKg, defectoParametros.precioKatanaPorKg)),
      precioGalonPetroleo: hayValor(elegir(p.precioGalonPetroleo, guardada?.precioGalonPetroleo)) ? n(elegir(p.precioGalonPetroleo, guardada?.precioGalonPetroleo)) : null,
    };
    // Cuáles valores fueron editados (grabados o en edición): la pantalla solo envía esos y el resto sigue el valor por defecto
    const parametrosEditados = Object.fromEntries(Object.keys(defectoParametros).map((k) => [k, hayValor(elegir(p[k], guardada?.[k]))]));
    if (parametros.porcentajeBaseLiqPesca <= 0) advertencias.push("El porcentaje base de la liquidación es 0: indíquelo aquí o en los parámetros de la novedad.");

    // ── EGRESOS: petróleo CONSUMIDO por faena (editable en la faena) ──
    const petroleoLineas = faenas
      .filter((f) => n(f.combustibleConsumido) > 0)
      .map((f) => {
        const precioFaena = n(f.PrecioGalonPetroleoSoles);
        const editadoFaena = precioEditadoFaena(f.id, "precioGalonPetroleo");
        const precioGalon = hayValor(editadoFaena) ? n(editadoFaena) : (parametros.precioGalonPetroleo ?? precioFaena);
        return {
          faenaId: f.id,
          fecha: f.fechaDescarga || f.fechaSalida,
          galones: n(f.combustibleConsumido),
          precioGalon,
          precioGalonFaena: precioFaena,
          total: r2(n(f.combustibleConsumido) * precioGalon),
        };
      });
    for (const l of petroleoLineas) {
      if (l.precioGalon <= 0) advertencias.push(`La faena ${l.faenaId} consumió ${l.galones} galones de petróleo pero no tiene precio del galón: indíquelo en la faena o en la tabla "Precios por faena" de esta liquidación.`);
    }
    const totalPetroleo = r2(petroleoLineas.reduce((s, l) => s + l.total, 0));
    const totalGalones = r2(petroleoLineas.reduce((s, l) => s + l.galones, 0));

    // ── EGRESOS: gastos de las entregas a rendir de la novedad para esta embarcación (igual que Industrial: marcados y validados) ──
    const movimientos = await prisma.detMovsEntRendirPescaConsumo.findMany({
      where: {
        embarcacionId: BigInt(embarcacionId),
        formaParteCalculoLiquidacionTripulantes: true,
        validadoTesoreria: true,
        entregaARendirPescaConsumo: { novedadPescaConsumoId: BigInt(novedadId) },
      },
      orderBy: [{ fechaMovimiento: "asc" }, { id: "asc" }],
      include: {
        producto: { select: { descripcionBase: true, descripcionExtendida: true } },
        tipoMovimiento: { select: { nombre: true, esIngreso: true, categoria: { select: { nombre: true } } } },
        moneda: { select: { simbolo: true } },
      },
    });
    const gastos = [];
    const adelantos = [];
    for (const mov of movimientos) {
      if (mov.tipoMovimiento?.esIngreso) continue;
      if (hayValor(mov.monedaId) && Number(mov.monedaId) !== MONEDA_SOLES_ID) {
        advertencias.push(`El movimiento ${mov.id} (${mov.descripcion || "sin descripción"}) está en ${mov.moneda?.simbolo || "otra moneda"} y NO se incluyó: la liquidación se hace en soles.`);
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
    const grupos = [...new Set(gastos.map((g) => g.grupo))].map((grupo) => ({
      grupo,
      lineas: gastos.filter((g) => g.grupo === grupo),
      total: r2(gastos.filter((g) => g.grupo === grupo).reduce((s, l) => s + l.monto, 0)),
    }));

    // ── RESUMEN ──
    const totalEgresos = r2(totalPetroleo + totalGastos);
    const utilidad = r2(totalIngresos - totalEgresos);
    const baseTripulantes = r2((utilidad * parametros.porcentajeBaseLiqPesca) / 100);
    const totalPorCobrar = r2(baseTripulantes - totalAdelantos);
    const divisor = parametros.cantPersonalCalcComisionMotorista * parametros.cantDivisoriaCalcComisionMotorista;
    const motorista = divisor > 0 ? r2(baseTripulantes / divisor) : 0;
    if (divisor <= 0) advertencias.push("La cantidad de personal o el divisor del motorista es 0: la comisión del motorista sale en 0.");
    const patron = r2(totalKg * parametros.precioxKgCalculoComisionPatron);
    const totalPorPagar = r2(totalPorCobrar + motorista + patron);

    // ── KATANA: por embarcación, según el total de TN descargadas (rango de la tabla de la empresa) ──
    const rangos = await prisma.katanaTripulacion.findMany({ where: { empresaId: novedad.empresaId }, orderBy: { rangoInicialTn: "asc" } });
    const rango = rangos.find((r) => totalTm >= n(r.rangoInicialTn) && totalTm < n(r.rangoFinaTn)) || null;
    const katanaKg = rango ? n(rango.kgOtorgadoCalculo) : 0;
    if (!rango && totalTm > 0) advertencias.push(`Las ${totalTm} TN de la embarcación no caen en ningún rango de katana de la empresa: no se otorga katana.`);
    // Kg e ingresos de cada faena (las descargas ya traen los valores editados): base del reparto de la katana y del precio promedio por defecto
    const kgPorFaena = new Map();
    const ingresoPorFaena = new Map();
    for (const l of lineas) {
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
      const editadoKatana = precioEditadoFaena(f.id, "precioKatanaPorKg");
      const precioKatana = hayValor(editadoKatana) ? n(editadoKatana) : parametrosEditados.precioKatanaPorKg ? parametros.precioKatanaPorKg : defectoKatana;
      // Reparto proporcional a los kg descargados; la última faena con kg toma el resto para que la suma sea exactamente la del rango
      const kgKatana = kg <= 0 || totalKg <= 0 ? 0 : clave === ultimaConKg ? r3(kgKatanaPorRepartir) : r3((katanaKg * kg) / totalKg);
      kgKatanaPorRepartir -= kgKatana;
      const precioFaena = n(f.PrecioGalonPetroleoSoles);
      const editadoGalon = precioEditadoFaena(f.id, "precioGalonPetroleo");
      const precioGalon = hayValor(editadoGalon) ? n(editadoGalon) : (parametros.precioGalonPetroleo ?? precioFaena);
      if (kgKatana > 0 && precioKatana <= 0) advertencias.push(`La faena ${f.id} recibe ${kgKatana} kg de katana pero no tiene precio por kg: indíquelo en la tabla "Precios por faena" de esta liquidación.`);
      return {
        faenaId: f.id,
        fecha: f.fechaDescarga || f.fechaSalida,
        kg,
        tm: r3(kg / 1000),
        galones: n(f.combustibleConsumido),
        precioGalon,
        precioGalonDefecto: precioFaena,
        totalPetroleo: r2(n(f.combustibleConsumido) * precioGalon),
        kgKatana,
        precioKatana,
        precioKatanaDefecto: defectoKatana,
        totalKatana: r2(kgKatana * precioKatana),
        editado: { precioGalonPetroleo: hayValor(editadoGalon), precioKatanaPorKg: hayValor(editadoKatana) },
      };
    });
    const totalKatana = r2(faenasPrecios.reduce((suma, f) => suma + f.totalKatana, 0));
    const katana = {
      tnTotal: totalTm,
      rango: rango ? { inicial: n(rango.rangoInicialTn), final: n(rango.rangoFinaTn) } : null,
      kg: katanaKg,
      // Precio promedio ponderado de las faenas (cada una se valoriza a su propio precio)
      precioPorKg: katanaKg > 0 ? r2(totalKatana / katanaKg) : parametros.precioKatanaPorKg,
      total: totalKatana,
    };
    const totalFinal = r2(totalPorPagar + katana.total);

    // Patrón y motorista de la embarcación: los de la última faena que los tenga
    const ultimaConPatron = [...faenas].reverse().find((f) => f.patron);
    const ultimaConMotorista = [...faenas].reverse().find((f) => f.motorista);

    return {
      novedad: {
        id: novedad.id,
        nombre: novedad.nombre,
        numeroResolucion: novedad.numeroResolucion,
        fechaInicio: novedad.fechaInicio,
        fechaFin: novedad.fechaFin,
        empresa: novedad.empresa,
      },
      embarcacion: { id: embarcacion.id, nombre: embarcacion.activo?.nombre || embarcacion.matricula, matricula: embarcacion.matricula },
      patron: nombrePersona(ultimaConPatron?.patron),
      motorista: nombrePersona(ultimaConMotorista?.motorista),
      liquidacion: {
        id: guardada?.id ?? null,
        numeroLiquidacion: elegir(edicion?.numeroLiquidacion, guardada?.numeroLiquidacion) ?? "",
        fechaLiquidacion: elegir(edicion?.fechaLiquidacion, guardada?.fechaLiquidacion),
        observaciones: elegir(edicion?.observaciones, guardada?.observaciones) ?? "",
        urlLiquidacionPdf: guardada?.urlLiquidacionPdf ?? null,
      },
      parametros,
      parametrosEditados,
      defectoParametros,
      ingresos: { lineas, totalCubetas, totalKg, totalTm, total: totalIngresos },
      petroleo: { lineas: petroleoLineas, totalGalones, total: totalPetroleo },
      faenas: faenasPrecios,
      gastos: { grupos, lineas: gastos, total: totalGastos },
      adelantos: { lineas: adelantos, total: totalAdelantos },
      resumen: {
        totalIngresos,
        totalPetroleo,
        totalGastos,
        totalEgresos,
        utilidad,
        baseTripulantes,
        totalAdelantos,
        totalPorCobrar,
        motorista,
        patron,
        totalPorPagar,
        katana,
        totalFinal,
      },
      advertencias,
    };
  } catch (err) {
    manejarError(err, "calcular la liquidación de la embarcación");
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

/** Guarda el número, la fecha, los valores editados y las líneas editadas de la liquidación de una embarcación. */
const guardar = async (novedadId, embarcacionId, data = {}, usuarioId = null) => {
  try {
    const faenas = await cargarFaenas(novedadId, embarcacionId);
    if (faenas.length === 0) throw new ValidationError("La embarcación no tiene faenas en esta novedad: no se puede guardar su liquidación.");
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
    const descargasValidas = new Set(faenas.map((f) => String(f.descargaFaenaConsumo?.id)).filter((id) => id !== "undefined"));
    const lineas = (data.lineas || []).map((l) => {
      if (!descargasValidas.has(String(l.descargaId))) throw new ValidationError(`La descarga ${l.descargaId} no pertenece a esta embarcación en la novedad.`);
      return {
        descargaFaenaConsumoId: BigInt(l.descargaId),
        nroCubetas: aDecimalOpcional(l.nroCubetas, "Las cubetas"),
        kgPorCubeta: aDecimalOpcional(l.kgPorCubeta, "Los kg por cubeta"),
        precioPorKg: aDecimalOpcional(l.precioPorKg, "El precio por kg"),
      };
    });

    // Precios editados por faena (petróleo y katana): solo se guardan las faenas con algún precio escrito
    const faenasValidas = new Set(faenas.map((f) => String(f.id)));
    const preciosFaena = (data.faenas || []).map((f) => {
      if (!faenasValidas.has(String(f.faenaId))) throw new ValidationError(`La faena ${f.faenaId} no pertenece a esta embarcación en la novedad.`);
      return {
        faenaPescaConsumoId: BigInt(f.faenaId),
        precioGalonPetroleo: aDecimalOpcional(f.precioGalonPetroleo, `El precio del galón de petróleo de la faena ${f.faenaId}`),
        precioKatanaPorKg: aDecimalOpcional(f.precioKatanaPorKg, `El precio por kg de katana de la faena ${f.faenaId}`),
      };
    });

    await prisma.$transaction(async (tx) => {
      const cabecera = await tx.liquidacionPescaConsumo.upsert({
        where: { novedadPescaConsumoId_embarcacionId: { novedadPescaConsumoId: BigInt(novedadId), embarcacionId: BigInt(embarcacionId) } },
        create: { novedadPescaConsumoId: BigInt(novedadId), embarcacionId: BigInt(embarcacionId), ...campos, creadoPor: usuarioId, actualizadoPor: usuarioId },
        update: { ...campos, actualizadoPor: usuarioId },
      });
      // Solo se guardan las líneas con algún valor editado; una sin ediciones vuelve a usar los valores de la descarga
      await tx.liquidacionPescaConsumoLinea.deleteMany({ where: { liquidacionPescaConsumoId: cabecera.id } });
      const conEdicion = lineas.filter((l) => hayValor(l.nroCubetas) || hayValor(l.kgPorCubeta) || hayValor(l.precioPorKg));
      if (conEdicion.length > 0) {
        await tx.liquidacionPescaConsumoLinea.createMany({ data: conEdicion.map((l) => ({ ...l, liquidacionPescaConsumoId: cabecera.id })) });
      }
      await tx.liquidacionPescaConsumoFaena.deleteMany({ where: { liquidacionPescaConsumoId: cabecera.id } });
      const faenasConPrecio = preciosFaena.filter((f) => hayValor(f.precioGalonPetroleo) || hayValor(f.precioKatanaPorKg));
      if (faenasConPrecio.length > 0) {
        await tx.liquidacionPescaConsumoFaena.createMany({ data: faenasConPrecio.map((f) => ({ ...f, liquidacionPescaConsumoId: cabecera.id })) });
      }
    });
    return await calcular(novedadId, embarcacionId);
  } catch (err) {
    manejarError(err, "guardar la liquidación de la embarcación");
  }
};

const eliminar = async (novedadId, embarcacionId) => {
  try {
    const existente = await prisma.liquidacionPescaConsumo.findUnique({
      where: { novedadPescaConsumoId_embarcacionId: { novedadPescaConsumoId: BigInt(novedadId), embarcacionId: BigInt(embarcacionId) } },
    });
    if (!existente) throw new NotFoundError("La embarcación no tiene una liquidación guardada en esta novedad.");
    await prisma.liquidacionPescaConsumo.delete({ where: { id: existente.id } });
    return { eliminado: true };
  } catch (err) {
    manejarError(err, "eliminar la liquidación de la embarcación");
  }
};

export default { calcular, listarPorNovedad, resumenNovedad, datosReportes, guardar, eliminar };
