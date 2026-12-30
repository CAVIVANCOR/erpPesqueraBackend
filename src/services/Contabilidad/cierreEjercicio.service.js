// src/services/Contabilidad/cierreEjercicio.service.js
// CIERRE DEL EJERCICIO (libro FISCAL, en soles) en dos asientos, ambos en estado PENDIENTE como todo asiento automático del sistema:
//
//  1) ASIENTO DE CIERRE (31/12, período de diciembre, número CIE-<año>-######): salda las cuentas de gestión (clases 6, 7, 8 salvo la 89, y 9) contra la cuenta 89
//     "Determinación del resultado del ejercicio": 891 si hay utilidad, 892 si hay pérdida. La clase 9 se cierra con las demás porque la cuenta 79 (cargas
//     imputables) que la compensa está en la clase 7: al saldarlas juntas el efecto en el resultado es el correcto. Cada cuenta se cierra por centro de costo.
//
//  2) ASIENTO DE APERTURA (01/01 del año siguiente, período de enero, número APE-<año+1>-######, marcado esSaldoInicial): traslada los saldos finales de las cuentas
//     de balance (clases 1 a 5). Las cuentas de terceros se trasladan por entidad y documento para no perder el auxiliar. El resultado del ejercicio todavía no lo
//     aprobó la Junta General de Accionistas: se traslada a Utilidades (o Pérdidas) acumuladas POR REGULARIZAR (591101 / 592101); el asiento a la 5911 lo hace la
//     Junta. Sin cambios de esquema: los asientos se reconocen por su número (prefijos CIE y APE).
//
// Base del cálculo: asientos FISCALES del ejercicio en estado PENDIENTE o APROBADO (igual que el balance de comprobación, el mayor y el diario). Como el sistema
// está en pruebas, el cierre se puede generar con asientos pendientes: la vista previa lo informa y exige una confirmación expresa del usuario.
import prisma from "../../config/prismaClient.js";
import { ValidationError, NotFoundError, ConflictError, DatabaseError } from "../../utils/errors.js";
import { ESTADO_ASIENTO_CONTABLE, ESTADO_PERIODO_CONTABLE } from "../../utils/estados.constants.js";
import { TIPO_LIBRO } from "../../utils/tiposLibroContable.js";
import { MONEDA_SOLES_ID } from "../../utils/letrasCambio.constants.js";

const PREFIJO_CIERRE = "CIE";
const PREFIJO_APERTURA = "APE";
const CLASES_GESTION = ["6", "7", "8", "9"];
const CLASES_BALANCE = ["1", "2", "3", "4", "5"];
const TOLERANCIA = 0.05;
const MESES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];

const num = (v) => Number(v || 0);
const r2 = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
// Las fechas del sistema se guardan a medianoche de Perú (05:00 UTC)
const fechaLima = (anio, mes, dia) => new Date(Date.UTC(anio, mes - 1, dia, 5, 0, 0));

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${contexto}`, err.message);
  throw err;
};

// Asientos del ejercicio que cuentan para el cierre: fiscales, vigentes (pendientes y aprobados), sin el cierre del propio año ni la apertura del siguiente
const BASE = (anio) => `
  FROM "DetalleAsientoContable" D
  JOIN "AsientoContable" A ON A.ID = D."asientoContableId"
  JOIN "PeriodoContable" PC ON PC.ID = A."periodoContableId"
  JOIN "PlanCuentasContable" P ON P.ID = D."planCuentaId"
  WHERE A."empresaId" = $1 AND PC.ANIO = $2 AND A."esGerencial" = FALSE
    AND A."estadoId" IN (${ESTADO_ASIENTO_CONTABLE.PENDIENTE}, ${ESTADO_ASIENTO_CONTABLE.APROBADO})
    AND A."numeroAsiento" NOT LIKE '${PREFIJO_CIERRE}-${anio}-%' AND A."numeroAsiento" NOT LIKE '${PREFIJO_APERTURA}-${anio + 1}-%'`;

const listaClases = (clases) => clases.map((c) => `'${c}'`).join(",");

const validarParametros = (empresaId, anio) => {
  empresaId = Number(empresaId);
  anio = Number(anio);
  if (!empresaId) throw new ValidationError("Seleccione la empresa del cierre.");
  if (!Number.isInteger(anio) || anio < 2000 || anio > 2100) throw new ValidationError("Indique un ejercicio (año) válido para el cierre.");
  return { empresaId, anio };
};

/** Primera cuenta imputable y activa del plan cuyo código empieza con alguno de los prefijos (en orden de preferencia). */
const cuentaImputable = async (db, prefijos, descripcion) => {
  for (const prefijo of prefijos) {
    const cuenta = await db.planCuentasContable.findFirst({
      where: { codigoCuenta: { startsWith: prefijo }, esImputable: true, activo: true },
      orderBy: { codigoCuenta: "asc" },
    });
    if (cuenta) return cuenta;
  }
  throw new ValidationError(
    `El plan de cuentas no tiene una cuenta imputable y activa para ${descripcion} (código que empiece con ${prefijos.join(" o ")}). Créela en el plan de cuentas para poder generar el asiento.`,
  );
};

const asientosExistentes = async (db, empresaId, anio) => {
  const filas = await db.asientoContable.findMany({
    where: {
      empresaId: BigInt(empresaId),
      estadoId: { in: [ESTADO_ASIENTO_CONTABLE.PENDIENTE, ESTADO_ASIENTO_CONTABLE.APROBADO] },
      OR: [{ numeroAsiento: { startsWith: `${PREFIJO_CIERRE}-${anio}-` } }, { numeroAsiento: { startsWith: `${PREFIJO_APERTURA}-${anio + 1}-` } }],
    },
    select: { id: true, numeroAsiento: true, estadoId: true, fechaAsiento: true, totalDebe: true, glosa: true },
    orderBy: { id: "asc" },
  });
  return filas.map((a) => ({
    id: Number(a.id),
    numeroAsiento: a.numeroAsiento,
    tipo: a.numeroAsiento.startsWith(PREFIJO_CIERRE) ? "CIERRE" : "APERTURA",
    estado: Number(a.estadoId) === ESTADO_ASIENTO_CONTABLE.APROBADO ? "APROBADO" : "PENDIENTE",
    fecha: a.fechaAsiento,
    total: num(a.totalDebe),
  }));
};

/**
 * Vista previa (solo lectura) de los dos asientos, con todo lo que el usuario debe saber antes de generarlos. Los avisos con requiereConfirmacion
 * deben aceptarse expresamente al generar.
 */
const calcular = async ({ empresaId, anio }, db = prisma) => {
  ({ empresaId, anio } = validarParametros(empresaId, anio));
  const empresa = await db.empresa.findUnique({ where: { id: BigInt(empresaId) }, select: { id: true, razonSocial: true } });
  if (!empresa) throw new NotFoundError("La empresa del cierre no existe.");

  const avisos = [];
  const aviso = (nivel, texto, requiereConfirmacion = false) => avisos.push({ nivel, texto, requiereConfirmacion });

  const periodoDiciembre = await db.periodoContable.findFirst({ where: { empresaId: BigInt(empresaId), anio, mes: 12 } });
  const periodoEnero = await db.periodoContable.findFirst({ where: { empresaId: BigInt(empresaId), anio: anio + 1, mes: 1 } });
  const bloqueos = [];
  if (!periodoDiciembre) bloqueos.push(`No existe el período contable Diciembre ${anio}: créelo para poder registrar el asiento de cierre.`);
  else if (Number(periodoDiciembre.estadoId) !== ESTADO_PERIODO_CONTABLE.ABIERTO) bloqueos.push(`El período Diciembre ${anio} no está abierto: ábralo para registrar el asiento de cierre.`);
  if (periodoEnero && Number(periodoEnero.estadoId) !== ESTADO_PERIODO_CONTABLE.ABIERTO) bloqueos.push(`El período Enero ${anio + 1} existe pero no está abierto: ábralo para registrar el asiento de apertura.`);
  if (!periodoEnero) aviso("info", `El período Enero ${anio + 1} no existe: se creará abierto al generar la apertura.`);

  // ── 1. Cierre de cuentas de gestión ──
  const gestion = await db.$queryRawUnsafe(
    `SELECT P.ID AS CUENTA_ID, P."codigoCuenta" AS CODIGO, P."nombreCuenta" AS NOMBRE, D."centroCostoId" AS CC,
            ROUND(SUM(D.DEBE), 2) AS DEBE, ROUND(SUM(D.HABER), 2) AS HABER
     ${BASE(anio)} AND LEFT(P."codigoCuenta", 1) IN (${listaClases(CLASES_GESTION)}) AND P."codigoCuenta" NOT LIKE '89%'
     GROUP BY P.ID, P."codigoCuenta", P."nombreCuenta", D."centroCostoId"
     HAVING ROUND(SUM(D.DEBE) - SUM(D.HABER), 2) <> 0
     ORDER BY P."codigoCuenta", D."centroCostoId"`,
    empresaId,
    anio,
  );
  const lineasCierre = gestion.map((g) => {
    const saldo = r2(num(g.debe) - num(g.haber)); // saldo deudor (+) o acreedor (-)
    return {
      planCuentaId: Number(g.cuenta_id),
      codigoCuenta: g.codigo,
      nombreCuenta: g.nombre,
      centroCostoId: g.cc ? Number(g.cc) : null,
      saldoActual: saldo,
      // Se cancela el saldo: lo deudor (gastos) se acredita y lo acreedor (ingresos) se debita
      debe: saldo < 0 ? r2(-saldo) : 0,
      haber: saldo > 0 ? r2(saldo) : 0,
    };
  });
  const totalIngresos = r2(lineasCierre.reduce((a, l) => a + l.debe, 0));
  const totalGastos = r2(lineasCierre.reduce((a, l) => a + l.haber, 0));
  const resultado = r2(totalIngresos - totalGastos); // > 0 utilidad, < 0 pérdida
  if (lineasCierre.length === 0) bloqueos.push(`No hay cuentas de gestión (clases 6, 7, 8 y 9) con saldo en ${anio}: no hay nada que cerrar.`);

  // ── 2. Apertura: saldos de las cuentas de balance ──
  const balance = await db.$queryRawUnsafe(
    `SELECT P.ID AS CUENTA_ID, P."codigoCuenta" AS CODIGO, P."nombreCuenta" AS NOMBRE,
            CASE WHEN P."requiereEntidad" THEN D."entidadComercialId" END AS ENTIDAD,
            CASE WHEN P."requiereEntidad" THEN D."numeroDocumentoOrigen" END AS DOCUMENTO,
            MAX(D."fechaDocumentoOrigen") AS FECHA_DOC, MAX(D."fechaVenceDocumentoOrigen") AS FECHA_VENCE,
            ROUND(SUM(D.DEBE), 2) AS DEBE, ROUND(SUM(D.HABER), 2) AS HABER,
            ROUND(SUM(COALESCE(D."debeMonedaExtranjera", 0)), 2) AS DEBE_ME, ROUND(SUM(COALESCE(D."haberMonedaExtranjera", 0)), 2) AS HABER_ME
     ${BASE(anio)} AND LEFT(P."codigoCuenta", 1) IN (${listaClases(CLASES_BALANCE)})
     GROUP BY P.ID, P."codigoCuenta", P."nombreCuenta", P."requiereEntidad", 4, 5
     HAVING ROUND(SUM(D.DEBE) - SUM(D.HABER), 2) <> 0
     ORDER BY P."codigoCuenta", 4, 5`,
    empresaId,
    anio,
  );
  const lineasApertura = balance.map((b) => {
    const saldo = r2(num(b.debe) - num(b.haber));
    const saldoME = r2(num(b.debe_me) - num(b.haber_me));
    return {
      planCuentaId: Number(b.cuenta_id),
      codigoCuenta: b.codigo,
      nombreCuenta: b.nombre,
      entidadComercialId: b.entidad ? Number(b.entidad) : null,
      numeroDocumentoOrigen: b.documento || null,
      fechaDocumentoOrigen: b.fecha_doc || null,
      fechaVenceDocumentoOrigen: b.fecha_vence || null,
      debe: saldo > 0 ? saldo : 0,
      haber: saldo < 0 ? r2(-saldo) : 0,
      debeME: saldoME > 0 ? saldoME : null,
      haberME: saldoME < 0 ? r2(-saldoME) : null,
    };
  });
  const netoBalance = r2(lineasApertura.reduce((a, l) => a + l.debe - l.haber, 0));
  // El resultado que arrastra el balance debe ser igual al del cierre; si no, hay asientos descuadrados o cuentas fuera del PCGE
  if (Math.abs(netoBalance - resultado) > TOLERANCIA) {
    aviso(
      "alerta",
      `Los saldos de balance (clases 1 a 5) arrastran un resultado de ${netoBalance.toFixed(2)} y el cierre de gestión calcula ${resultado.toFixed(2)}: diferencia de ${r2(netoBalance - resultado).toFixed(2)}. Suele deberse a asientos descuadrados o a cuentas con código fuera del PCGE. La apertura trasladará a la cuenta 59 el resultado de los saldos de balance (${netoBalance.toFixed(2)}).`,
      true,
    );
  }
  const resultadoApertura = netoBalance;

  // ── 3. Todo lo que el usuario debe saber ──
  const pendientes = await db.$queryRawUnsafe(
    `SELECT PC.MES AS MES, COUNT(DISTINCT A.ID) AS ASIENTOS,
            COUNT(DISTINCT A.ID) FILTER (WHERE LEFT(P."codigoCuenta", 1) IN (${listaClases(CLASES_GESTION)})) AS EN_GESTION
     ${BASE(anio)} AND A."estadoId" = ${ESTADO_ASIENTO_CONTABLE.PENDIENTE}
     GROUP BY PC.MES ORDER BY PC.MES`,
    empresaId,
    anio,
  );
  const totalPendientes = pendientes.reduce((a, f) => a + Number(f.asientos), 0);
  if (totalPendientes > 0) {
    const detalle = pendientes.map((f) => `${MESES[Number(f.mes) - 1]}: ${Number(f.asientos)}`).join(", ");
    aviso(
      "alerta",
      `Hay ${totalPendientes} asientos PENDIENTES de aprobación en ${anio} (${detalle}). El cierre los incluye en sus saldos: si luego se anulan o cambian, el asiento de cierre quedará desactualizado y habrá que revertirlo y generarlo de nuevo.`,
      true,
    );
  }
  const descuadrados = await db.$queryRawUnsafe(
    `SELECT DISTINCT A."numeroAsiento" AS NUMERO ${BASE(anio)} AND ABS(A."totalDebe" - A."totalHaber") > 0.01 ORDER BY 1 LIMIT 6`,
    empresaId,
    anio,
  );
  if (descuadrados.length > 0) {
    aviso("alerta", `Hay asientos descuadrados en ${anio} (por ejemplo ${descuadrados.slice(0, 5).map((d) => d.numero).join(", ")}). Corríjalos antes de cerrar.`, true);
  }
  const fueraPcgE = await db.$queryRawUnsafe(
    `SELECT P."codigoCuenta" AS CODIGO, ROUND(SUM(D.DEBE) - SUM(D.HABER), 2) AS SALDO ${BASE(anio)} AND LEFT(P."codigoCuenta", 1) !~ '[0-9]' GROUP BY 1`,
    empresaId,
    anio,
  );
  if (fueraPcgE.length > 0) {
    aviso("alerta", `Hay movimientos en cuentas con código fuera del PCGE (${fueraPcgE.map((c) => `${c.codigo}: ${num(c.saldo).toFixed(2)}`).join(", ")}): no se incluyen en el cierre ni en la apertura.`, true);
  }
  const difCambio = await db.$queryRawUnsafe(
    `SELECT COUNT(*) AS N ${BASE(anio)} AND PC.MES = 12 AND (P."codigoCuenta" LIKE '676%' OR P."codigoCuenta" LIKE '776%')`,
    empresaId,
    anio,
  );
  if (Number(difCambio[0].n) === 0) {
    aviso("info", "No se encontró en diciembre ningún asiento de diferencia de cambio (cuentas 676 / 776). Verifique que las partidas monetarias en dólares estén ajustadas al tipo de cambio de cierre antes de generar el cierre.");
  }
  const sinImpuestoRenta = lineasCierre.every((l) => !l.codigoCuenta.startsWith("88"));
  if (sinImpuestoRenta) aviso("info", "El cierre no incluye impuesto a la renta (cuenta 88) porque no tiene saldo: el resultado es antes de impuestos. Si ya calculó la renta anual, regístrela antes de cerrar.");
  aviso("info", "La clase 9 se cierra junto con las clases 6 y 7: la cuenta 79 (cargas imputables) compensa los cargos a las cuentas 9x, por lo que el resultado no se duplica.");

  const existentes = await asientosExistentes(db, empresaId, anio);
  if (existentes.length > 0) bloqueos.push(`Ya existen asientos de cierre o apertura vigentes (${existentes.map((e) => e.numeroAsiento).join(", ")}). Revierta el cierre antes de generarlo de nuevo.`);

  // Cuentas del resultado: solo se exigen las que se usarán
  let cuentaResultadoCierre = null;
  let cuentaResultadoApertura = null;
  try {
    if (resultado !== 0) cuentaResultadoCierre = await cuentaImputable(db, resultado > 0 ? ["891"] : ["892"], resultado > 0 ? "la utilidad del ejercicio (891)" : "la pérdida del ejercicio (892)");
  } catch (e) {
    bloqueos.push(e.message);
  }
  try {
    // Saldos de balance con más debe que haber = el resultado es utilidad (crédito a Utilidades acumuladas por regularizar); al revés, pérdida
    if (resultadoApertura !== 0) cuentaResultadoApertura = await cuentaImputable(db, resultadoApertura > 0 ? ["591101", "591"] : ["592101", "592"], resultadoApertura > 0 ? "utilidades acumuladas por regularizar (591101)" : "pérdidas acumuladas (592101)");
  } catch (e) {
    bloqueos.push(e.message);
  }

  const cuentasApertura = new Map();
  lineasApertura.forEach((l) => {
    const c = cuentasApertura.get(l.planCuentaId) || { codigoCuenta: l.codigoCuenta, nombreCuenta: l.nombreCuenta, debe: 0, haber: 0, lineas: 0 };
    c.debe = r2(c.debe + l.debe);
    c.haber = r2(c.haber + l.haber);
    c.lineas += 1;
    cuentasApertura.set(l.planCuentaId, c);
  });

  return {
    empresa: { id: Number(empresa.id), razonSocial: empresa.razonSocial },
    anio,
    fechaCierre: fechaLima(anio, 12, 31),
    fechaApertura: fechaLima(anio + 1, 1, 1),
    periodos: { diciembre: periodoDiciembre ? { id: Number(periodoDiciembre.id), abierto: Number(periodoDiciembre.estadoId) === ESTADO_PERIODO_CONTABLE.ABIERTO } : null, enero: periodoEnero ? { id: Number(periodoEnero.id), abierto: Number(periodoEnero.estadoId) === ESTADO_PERIODO_CONTABLE.ABIERTO } : null },
    cierre: {
      lineas: lineasCierre,
      totalIngresos,
      totalGastos,
      resultado,
      tipoResultado: resultado > 0 ? "UTILIDAD" : resultado < 0 ? "PERDIDA" : "NULO",
      cuentaResultado: cuentaResultadoCierre ? { id: Number(cuentaResultadoCierre.id), codigoCuenta: cuentaResultadoCierre.codigoCuenta, nombreCuenta: cuentaResultadoCierre.nombreCuenta } : null,
    },
    apertura: {
      totalLineas: lineasApertura.length,
      cuentas: [...cuentasApertura.values()],
      totalDebe: r2(lineasApertura.reduce((a, l) => a + l.debe, 0)),
      totalHaber: r2(lineasApertura.reduce((a, l) => a + l.haber, 0)),
      resultadoTrasladado: resultadoApertura,
      cuentaResultado: cuentaResultadoApertura ? { id: Number(cuentaResultadoApertura.id), codigoCuenta: cuentaResultadoApertura.codigoCuenta, nombreCuenta: cuentaResultadoApertura.nombreCuenta } : null,
    },
    pendientes: { total: totalPendientes, porMes: pendientes.map((f) => ({ mes: Number(f.mes), asientos: Number(f.asientos), enGestion: Number(f.en_gestion) })) },
    existentes,
    avisos,
    bloqueos,
    requiereConfirmacion: avisos.some((a) => a.requiereConfirmacion),
    _lineasApertura: lineasApertura,
    _cuentaResultadoCierre: cuentaResultadoCierre,
    _cuentaResultadoApertura: cuentaResultadoApertura,
  };
};

/** Vista previa para el frontend: sin las estructuras internas de la generación. */
const vistaPrevia = async (parametros) => {
  try {
    const { _lineasApertura, _cuentaResultadoCierre, _cuentaResultadoApertura, ...resto } = await calcular(parametros);
    return resto;
  } catch (err) {
    manejarError(err, "calcular el cierre del ejercicio");
  }
};

/** Crea un asiento fiscal en soles con sus líneas ya calculadas, en estado PENDIENTE. Numeración propia (CIE / APE) para reconocerlo después. */
const crearAsiento = async (tx, { empresaId, periodo, prefijo, anioNumero, fecha, glosa, esSaldoInicial, lineas, usuarioId }) => {
  const estadoPendiente = await tx.estadoMultiFuncion.findUnique({ where: { id: Number(ESTADO_ASIENTO_CONTABLE.PENDIENTE) } });
  if (!estadoPendiente) throw new NotFoundError("No se encontró el estado PENDIENTE para asientos contables.");
  const totalDebe = r2(lineas.reduce((a, l) => a + num(l.debe), 0));
  const totalHaber = r2(lineas.reduce((a, l) => a + num(l.haber), 0));
  if (Math.abs(totalDebe - totalHaber) > 0.01) {
    throw new ValidationError(`El asiento ${prefijo} no cuadra (debe ${totalDebe.toFixed(2)} / haber ${totalHaber.toFixed(2)}): no se generó nada. Revise los asientos del ejercicio.`);
  }
  const ultimo = await tx.asientoContable.findFirst({ where: { empresaId: BigInt(empresaId), periodoContableId: periodo.id }, orderBy: { correlativo: "desc" } });
  const correlativo = (ultimo?.correlativo || 0) + 1;
  const auditoria = usuarioId ? BigInt(usuarioId) : null;
  return tx.asientoContable.create({
    data: {
      empresaId: BigInt(empresaId),
      periodoContableId: periodo.id,
      numeroAsiento: `${prefijo}-${anioNumero}-${String(correlativo).padStart(6, "0")}`,
      correlativo,
      fechaAsiento: fecha,
      glosa,
      tipoLibro: "FISCAL",
      tipoLibroId: TIPO_LIBRO.DIARIO,
      esGerencial: false,
      esSaldoInicial,
      origenAsiento: "AUTOMATICO",
      estadoId: estadoPendiente.id,
      totalDebe,
      totalHaber,
      diferencia: 0,
      estaCuadrado: true,
      monedaId: BigInt(MONEDA_SOLES_ID),
      tipoCambio: 1,
      creadoPor: auditoria,
      detalles: {
        create: lineas.map((l, i) => ({
          numeroLinea: i + 1,
          planCuentaId: BigInt(l.planCuentaId),
          glosa: l.glosa || glosa,
          debe: r2(l.debe),
          haber: r2(l.haber),
          monedaId: BigInt(MONEDA_SOLES_ID),
          tipoCambio: 1,
          debeMonedaExtranjera: l.debeME ?? null,
          haberMonedaExtranjera: l.haberME ?? null,
          centroCostoId: l.centroCostoId ? BigInt(l.centroCostoId) : null,
          entidadComercialId: l.entidadComercialId ? BigInt(l.entidadComercialId) : null,
          numeroDocumentoOrigen: l.numeroDocumentoOrigen || null,
          fechaDocumentoOrigen: l.fechaDocumentoOrigen || null,
          fechaVenceDocumentoOrigen: l.fechaVenceDocumentoOrigen || null,
          creadoPor: auditoria,
        })),
      },
    },
  });
};

const generarEnTransaccion = async (tx, { empresaId, anio, confirmar = false, generarApertura = true }, usuarioId) => {
  const p = await calcular({ empresaId, anio }, tx);
  if (p.bloqueos.length > 0) throw new ValidationError(p.bloqueos[0]);
  if (p.requiereConfirmacion && !confirmar) {
    const e = new ValidationError(`El cierre requiere su confirmación expresa: ${p.avisos.filter((a) => a.requiereConfirmacion).map((a) => a.texto).join(" | ")}`);
    e.codigo = "ERR_CONFIRMACION_CIERRE";
    throw e;
  }
  const periodoDiciembre = await tx.periodoContable.findFirst({ where: { empresaId: BigInt(empresaId), anio: p.anio, mes: 12 } });

  // Asiento de cierre
  const lineasCierre = p.cierre.lineas.map((l) => ({ ...l, glosa: `CIERRE DE LA CUENTA ${l.codigoCuenta} - ${l.nombreCuenta}` }));
  if (p.cierre.resultado > 0) lineasCierre.push({ planCuentaId: p.cierre.cuentaResultado.id, debe: 0, haber: p.cierre.resultado, glosa: `UTILIDAD DEL EJERCICIO ${p.anio}` });
  else if (p.cierre.resultado < 0) lineasCierre.push({ planCuentaId: p.cierre.cuentaResultado.id, debe: r2(-p.cierre.resultado), haber: 0, glosa: `PERDIDA DEL EJERCICIO ${p.anio}` });
  const cierre = await crearAsiento(tx, {
    empresaId,
    periodo: periodoDiciembre,
    prefijo: PREFIJO_CIERRE,
    anioNumero: p.anio,
    fecha: p.fechaCierre,
    glosa: `ASIENTO DE CIERRE DEL EJERCICIO ${p.anio} - SALDO DE LAS CUENTAS DE GESTION (CLASES 6, 7, 8 Y 9) CONTRA LA CUENTA 89 RESULTADO DEL EJERCICIO`,
    esSaldoInicial: false,
    lineas: lineasCierre,
    usuarioId,
  });
  const resultadoGenerado = { cierre: { id: Number(cierre.id), numeroAsiento: cierre.numeroAsiento, total: num(cierre.totalDebe), lineas: lineasCierre.length }, apertura: null, periodoEneroCreado: false };

  // Asiento de apertura del año siguiente
  if (generarApertura) {
    let periodoEnero = await tx.periodoContable.findFirst({ where: { empresaId: BigInt(empresaId), anio: p.anio + 1, mes: 1 } });
    if (!periodoEnero) {
      periodoEnero = await tx.periodoContable.create({
        data: {
          empresaId: BigInt(empresaId),
          anio: p.anio + 1,
          mes: 1,
          nombrePeriodo: `Enero ${p.anio + 1}`,
          fechaInicio: fechaLima(p.anio + 1, 1, 1),
          fechaFin: fechaLima(p.anio + 1, 1, 31),
          estadoId: BigInt(ESTADO_PERIODO_CONTABLE.ABIERTO),
          creadoPor: usuarioId ? BigInt(usuarioId) : null,
        },
      });
      resultadoGenerado.periodoEneroCreado = true;
    }
    const lineasApertura = p._lineasApertura.map((l) => ({ ...l, glosa: `SALDO AL 31/12/${p.anio} DE LA CUENTA ${l.codigoCuenta} - ${l.nombreCuenta}` }));
    const traslado = p.apertura.resultadoTrasladado;
    if (traslado > 0) lineasApertura.push({ planCuentaId: p.apertura.cuentaResultado.id, debe: 0, haber: traslado, glosa: `RESULTADO DEL EJERCICIO ${p.anio} POR REGULARIZAR (PENDIENTE DE APROBACION DE LA JUNTA GENERAL)` });
    else if (traslado < 0) lineasApertura.push({ planCuentaId: p.apertura.cuentaResultado.id, debe: r2(-traslado), haber: 0, glosa: `RESULTADO DEL EJERCICIO ${p.anio} POR REGULARIZAR (PENDIENTE DE APROBACION DE LA JUNTA GENERAL)` });
    const apertura = await crearAsiento(tx, {
      empresaId,
      periodo: periodoEnero,
      prefijo: PREFIJO_APERTURA,
      anioNumero: p.anio + 1,
      fecha: p.fechaApertura,
      glosa: `ASIENTO DE APERTURA DEL EJERCICIO ${p.anio + 1} - SALDOS FINALES AL 31/12/${p.anio} DE LAS CUENTAS DE BALANCE (CLASES 1 A 5)`,
      esSaldoInicial: true,
      lineas: lineasApertura,
      usuarioId,
    });
    resultadoGenerado.apertura = { id: Number(apertura.id), numeroAsiento: apertura.numeroAsiento, total: num(apertura.totalDebe), lineas: lineasApertura.length };
  }
  return resultadoGenerado;
};

const generar = async (datos, usuarioId) => {
  try {
    const { empresaId, anio } = validarParametros(datos.empresaId, datos.anio);
    return await prisma.$transaction((tx) => generarEnTransaccion(tx, { ...datos, empresaId, anio }, usuarioId), { timeout: 120000, maxWait: 15000 });
  } catch (err) {
    manejarError(err, "generar el cierre del ejercicio");
  }
};

/**
 * Deshace el cierre: los asientos PENDIENTES se eliminan y los APROBADOS se anulan (con el motivo indicado). No toca el período de enero que se haya creado.
 */
const revertirEnTransaccion = async (tx, { empresaId, anio, motivo }, usuarioId) => {
  const asientos = await tx.asientoContable.findMany({
    where: {
      empresaId: BigInt(empresaId),
      estadoId: { in: [ESTADO_ASIENTO_CONTABLE.PENDIENTE, ESTADO_ASIENTO_CONTABLE.APROBADO] },
      OR: [{ numeroAsiento: { startsWith: `${PREFIJO_CIERRE}-${anio}-` } }, { numeroAsiento: { startsWith: `${PREFIJO_APERTURA}-${anio + 1}-` } }],
    },
    include: { periodoContable: { select: { estadoId: true, mes: true, anio: true } } },
  });
  if (asientos.length === 0) throw new ValidationError(`No hay asientos de cierre o apertura vigentes del ejercicio ${anio} para revertir.`);
  const aprobados = asientos.filter((a) => Number(a.estadoId) === ESTADO_ASIENTO_CONTABLE.APROBADO);
  if (aprobados.length > 0 && !String(motivo || "").trim()) {
    throw new ValidationError("Indique el motivo: hay asientos APROBADOS que se deben anular.");
  }
  const cerrados = asientos.find((a) => Number(a.periodoContable.estadoId) === ESTADO_PERIODO_CONTABLE.BLOQUEADO);
  if (cerrados) throw new ConflictError(`El período ${cerrados.periodoContable.mes}/${cerrados.periodoContable.anio} está BLOQUEADO: no se puede revertir ${cerrados.numeroAsiento}.`);
  const resumen = { eliminados: [], anulados: [] };
  for (const a of asientos) {
    if (Number(a.estadoId) === ESTADO_ASIENTO_CONTABLE.PENDIENTE) {
      await tx.detalleAsientoContable.deleteMany({ where: { asientoContableId: a.id } });
      await tx.asientoContable.delete({ where: { id: a.id } });
      resumen.eliminados.push(a.numeroAsiento);
    } else {
      await tx.asientoContable.update({
        where: { id: a.id },
        data: { estadoId: ESTADO_ASIENTO_CONTABLE.ANULADO, fechaAnulacion: new Date(), anuladoPor: usuarioId ? BigInt(usuarioId) : null, motivoAnulacion: String(motivo).trim() },
      });
      resumen.anulados.push(a.numeroAsiento);
    }
  }
  return resumen;
};

const revertir = async (datos, usuarioId) => {
  try {
    const { empresaId, anio } = validarParametros(datos.empresaId, datos.anio);
    return await prisma.$transaction((tx) => revertirEnTransaccion(tx, { empresaId, anio, motivo: datos.motivo }, usuarioId), { timeout: 120000, maxWait: 15000 });
  } catch (err) {
    manejarError(err, "revertir el cierre del ejercicio");
  }
};

export { vistaPrevia, generar, revertir, calcular, generarEnTransaccion, revertirEnTransaccion };
export default { vistaPrevia, generar, revertir };
