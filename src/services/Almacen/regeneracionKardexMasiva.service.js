// src/services/Almacen/regeneracionKardexMasiva.service.js
// REGENERACIÓN MASIVA DEL KARDEX Y DE LOS SALDOS a partir de los movimientos de almacén (botón de la lista de Movimientos de Almacén).
//
// Reaplica a cada movimiento con kardex, en orden cronológico, la misma rutina del botón "Regenerar" de un movimiento (regenerarKardexYSaldosCompletoSAP):
// el kardex valorizado, los saldos por variables y las tablas de saldos se reconstruyen desde cero. NO crea ni borra movimientos, documentos ni asientos.
//
// Todo corre en UNA transacción y en dos modos:
//  - PRUEBA (guardar = false): hace todo, verifica y DESHACE. Devuelve el informe de lo que cambiaría.
//  - GUARDAR (guardar = true): igual, pero confirma solo si no hay problemas y, si hay cambios que revisar, el usuario los aceptó expresamente (confirmar = true).
//
// Se distinguen dos tipos de hallazgos:
//  - PROBLEMAS (bloquean siempre): errores al regenerar un movimiento, saldos que no cuadran, saldos negativos, restos de coma flotante, propiedad mal asignada.
//  - CAMBIOS (se informan y exigen confirmación): un movimiento editado después de generar su kardex (cantidad, peso, lote, ubicación...), costos de ingreso o de
//    salida distintos, filas que aparecen o desaparecen y saldos sin ningún kardex que los respalde (se eliminan). Los asientos de costo ya contabilizados no cambian.
//
// El proceso corre en segundo plano (puede tardar minutos con mucho historial) y el frontend consulta su avance. Un solo proceso a la vez.
import prisma from "../../config/prismaClient.js";
import { ValidationError, ConflictError, NotFoundError } from "../../utils/errors.js";
import { regenerarKardexYSaldosCompletoSAP } from "./kardexSaldosSAP.service.js";

const n = (x) => Number(x);
// Saldos y cantidades se guardan con 2 decimales: error máximo de 0.005 respecto del acumulado exacto
const cerca = (a, b) => Math.abs(n(a) - n(b)) < 0.006;
const texto = (v) => (v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : typeof v === "object" ? String(Number(v)) : String(v));
const LIMITE_LISTA = 60;

// Campos del kardex que vienen del movimiento: si cambian al regenerar, el movimiento se editó después de generar su kardex
const CAMPOS_MOVIMIENTO = ["productoId", "almacenId", "esCustodia", "ingresoCant", "egresoCant", "ingresoPeso", "egresoPeso", "lote", "fechaIngreso", "fechaProduccion", "fechaVencimiento", "numContenedor", "nroSerie", "estadoId", "estadoCalidadId", "ubicacionFisicaId", "fechaMovimientoAlmacen"];
const claveFila = (k) => `${k.detalleMovimientoAlmacenId}|${k.esIngresoEgreso}|${k.almacenId}`;

class Reversion extends Error {}

let trabajo = null; // último proceso (en curso o terminado)

/** Ejecuta la regeneración completa dentro de la transacción y arma el informe. */
const ejecutarEnTransaccion = async (tx, { empresaId, guardar, confirmar }, fotoAntes, movimientos, alProgreso) => {
  const donde = empresaId ? { empresaId: BigInt(empresaId) } : {};
  const problemas = [];
  const cambios = { conversion: [], campos: [], ingresos: [], filas: [], saldosEliminados: [] };

  // El kardex es SIEMPRE en soles al tipo de cambio de la compra. Los ingresos de compras en moneda extranjera que quedaron con el costo en la moneda de la
  // compra (sin convertir) se corrigen aquí, antes de regenerar. Solo se tocan las líneas cuyo costo todavía es igual al precio de la compra.
  const convertidos = await tx.$queryRawUnsafe(
    `UPDATE "DetalleMovimientoAlmacen" D
     SET "costoUnitario" = ROUND(D."costoUnitario" * OC."tipoCambio", 4),
         "costoComercial" = CASE WHEN D."costoComercial" IS NULL THEN NULL ELSE ROUND(D."costoComercial" * OC."tipoCambio", 4) END
     FROM "MovimientoAlmacen" M
     JOIN "OrdenCompra" OC ON OC.ID = M."ordenCompraId"
     JOIN "Moneda" MO ON MO.ID = OC."monedaId"
     JOIN "ConceptoMovAlmacen" C ON C.ID = M."conceptoMovAlmacenId"
     WHERE D."movimientoAlmacenId" = M.ID AND MO."codigoSunat" <> 'PEN' AND OC."tipoCambio" > 0 AND C."tipoMovimientoId" = 2
       ${empresaId ? `AND M."empresaId" = ${Number(empresaId)}` : ""}
       AND EXISTS (SELECT 1 FROM "DetalleOrdenCompra" DOC WHERE DOC."ordenCompraId" = OC.ID AND DOC."productoId" = D."productoId" AND ABS(DOC."precioUnitario" - D."costoUnitario") < 0.001)
     RETURNING M."numeroDocumento" AS DOC, OC."numeroDocumentoFinal" AS COMPRA, MO."codigoSunat" AS MONEDA, OC."tipoCambio" AS TC, D."costoUnitario" AS COSTO`,
  );
  convertidos.forEach((c) => cambios.conversion.push(`Ingreso ${c.doc} de la compra ${c.compra} (${c.moneda}, T/C ${n(c.tc)}): el costo pasa a ${n(c.costo)} soles`));

  let hechos = 0;
  for (const m of movimientos) {
    try {
      const r = await regenerarKardexYSaldosCompletoSAP(m.id, tx);
      if (r.errores?.length) problemas.push(`Movimiento ${m.numeroDocumento}: ${r.errores.map((e) => e.error || e).join("; ")}`);
    } catch (e) {
      // Una validación de negocio no aborta la transacción: se acumula. Un error de base de datos sí la aborta.
      if (e?.code?.startsWith?.("P") || e?.name === "DatabaseError") throw e;
      problemas.push(`Movimiento ${m.numeroDocumento}: ${e.message}`);
    }
    hechos += 1;
    alProgreso(hechos, movimientos.length);
  }

  const empresas = await tx.empresa.findMany({ select: { id: true, entidadComercialId: true } });
  const entidadEmpresa = new Map(empresas.map((e) => [e.id, e.entidadComercialId]));
  const kardex = await tx.kardexAlmacen.findMany({ where: donde, orderBy: [{ fechaMovimientoAlmacen: "asc" }, { esIngresoEgreso: "desc" }, { id: "asc" }] });

  // 0) Comparación antes / después
  const despues = new Map(kardex.map((k) => [claveFila(k), k]));
  let propietariosAjustados = 0;
  let salidasConCostoNuevo = 0;
  let costoSalidasAntes = 0;
  let costoSalidasDespues = 0;
  for (const [c, a] of fotoAntes) {
    const d = despues.get(c);
    if (!d) {
      cambios.filas.push(`Kardex ${a.numDocCompleto}: la fila del producto ${n(a.productoId)} ya no se genera (el movimiento perdió esa línea o su concepto ya no lleva kardex).`);
      continue;
    }
    const distintos = CAMPOS_MOVIMIENTO.filter((f) => texto(a[f]) !== texto(d[f]) && !(typeof a[f] === "object" && a[f] !== null && !(a[f] instanceof Date) && cerca(a[f], d[f])));
    if (distintos.length) cambios.campos.push(`Kardex ${a.numDocCompleto}: ${distintos.map((f) => `${f} (${texto(a[f])} → ${texto(d[f])})`).join(", ")}`);
    if (n(a.clienteId) !== n(d.clienteId)) {
      if (d.esCustodia) problemas.push(`Kardex ${a.numDocCompleto}: en CUSTODIA cambió el cliente (${n(a.clienteId)} → ${n(d.clienteId)}).`);
      else propietariosAjustados += 1;
    }
    if (a.esIngresoEgreso && Math.abs(n(a.ingresoCantCostoUnit) - n(d.ingresoCantCostoUnit)) >= 0.00005) {
      cambios.ingresos.push(`Kardex ${a.numDocCompleto} (producto ${n(a.productoId)}): costo de ingreso ${n(a.ingresoCantCostoUnit)} → ${n(d.ingresoCantCostoUnit)}`);
    }
    if (!a.esIngresoEgreso) {
      costoSalidasAntes += n(a.egresoCantCostoTotal);
      costoSalidasDespues += n(d.egresoCantCostoTotal);
      if (Math.abs(n(a.egresoCantCostoUnit) - n(d.egresoCantCostoUnit)) >= 0.00005) salidasConCostoNuevo += 1;
    }
  }
  for (const [c, d] of despues) if (!fotoAntes.has(c)) cambios.filas.push(`Kardex ${d.numDocCompleto}: aparece una fila nueva (producto ${n(d.productoId)}) que antes no existía.`);

  // 1) La mercadería propia debe estar a nombre de la empresa
  const propiaMal = kardex.filter((k) => !k.esCustodia && n(entidadEmpresa.get(k.empresaId)) !== n(k.clienteId));
  if (propiaMal.length) problemas.push(`${propiaMal.length} fila(s) de kardex de mercadería PROPIA no quedaron a nombre de la empresa (ej. ${propiaMal[0].numDocCompleto}).`);

  // 2) Cadenas del kardex por clave (empresa, almacén, producto, propietario, custodia)
  const claves = new Map();
  for (const k of kardex) {
    const c = [k.empresaId, k.almacenId, k.productoId, k.clienteId, k.esCustodia].join("|");
    if (!claves.has(c)) claves.set(c, []);
    claves.get(c).push(k);
  }
  const claveGeneral = (s) => [s.empresaId, s.almacenId, s.productoId, s.clienteId, s.custodia].join("|");
  const claveDetalle = (d) => [d.empresaId, d.almacenId, d.productoId, d.clienteId, d.esCustodia].join("|");
  let generales = await tx.saldosProductoCliente.findMany({ where: donde });
  let detalle = await tx.saldosDetProductoCliente.findMany({ where: donde });

  // 3) Saldos sin ningún kardex que los respalde: se eliminan (si el usuario confirma al guardar)
  const generalesSinKardex = generales.filter((s) => !claves.has(claveGeneral(s)));
  const detalleSinKardex = detalle.filter((d) => !claves.has(claveDetalle(d)));
  if (generalesSinKardex.length || detalleSinKardex.length) {
    const idsProducto = [...new Set([...generalesSinKardex, ...detalleSinKardex].map((s) => s.productoId))];
    const idsAlmacen = [...new Set([...generalesSinKardex, ...detalleSinKardex].map((s) => s.almacenId))];
    const productos = new Map((await tx.producto.findMany({ where: { id: { in: idsProducto } }, select: { id: true, descripcionArmada: true } })).map((p) => [p.id, p.descripcionArmada]));
    const almacenes = new Map((await tx.almacen.findMany({ where: { id: { in: idsAlmacen } }, select: { id: true, nombre: true } })).map((a) => [a.id, a.nombre]));
    generalesSinKardex.forEach((s) => cambios.saldosEliminados.push(`SALDO GENERAL: ${almacenes.get(s.almacenId) || n(s.almacenId)} | ${productos.get(s.productoId) || n(s.productoId)} | ${s.custodia ? "CUSTODIA" : "PROPIA"} | cantidad ${n(s.saldoCantidad)}`));
    detalleSinKardex.forEach((d) => cambios.saldosEliminados.push(`SALDO POR LOTE: ${almacenes.get(d.almacenId) || n(d.almacenId)} | ${productos.get(d.productoId) || n(d.productoId)} | lote "${d.lote}" | cantidad ${n(d.saldoCantidad)}`));
    if (generalesSinKardex.length) await tx.saldosProductoCliente.deleteMany({ where: { id: { in: generalesSinKardex.map((s) => s.id) } } });
    if (detalleSinKardex.length) await tx.saldosDetProductoCliente.deleteMany({ where: { id: { in: detalleSinKardex.map((d) => d.id) } } });
    generales = generales.filter((s) => claves.has(claveGeneral(s)));
    detalle = detalle.filter((d) => claves.has(claveDetalle(d)));
  }

  // 4) Cadena general: el saldo de cada fila = acumulado = tabla de saldos
  const generalPorClave = new Map(generales.map((s) => [claveGeneral(s), s]));
  for (const [clave, filas] of claves) {
    let acumulado = 0;
    for (const f of filas) {
      acumulado += f.esIngresoEgreso ? n(f.ingresoCant) : -n(f.egresoCant);
      if (acumulado < -0.001) problemas.push(`Kardex ${f.numDocCompleto}: la salida deja el saldo en negativo (${acumulado}); hay una salida sin stock que la respalde.`);
      if (!cerca(f.saldoFinalCant, Math.max(0, acumulado))) {
        problemas.push(`Kardex ${f.numDocCompleto}: saldo ${n(f.saldoFinalCant)} y debería ser ${Math.max(0, acumulado)}.`);
        break;
      }
    }
    const saldo = generalPorClave.get(clave);
    if (acumulado > 0.001 && !saldo) problemas.push(`Una cadena de kardex tiene saldo ${acumulado} y no tiene fila en SaldosProductoCliente.`);
    if (saldo && !cerca(saldo.saldoCantidad, Math.max(0, acumulado))) problemas.push(`SaldosProductoCliente=${n(saldo.saldoCantidad)} y el kardex acumula ${acumulado}.`);
  }
  // 5) El detalle por variables suma lo mismo que el general
  const sumaDetalle = new Map();
  for (const d of detalle) sumaDetalle.set(claveDetalle(d), (sumaDetalle.get(claveDetalle(d)) || 0) + n(d.saldoCantidad));
  for (const [clave, s] of generalPorClave) {
    if (!cerca(sumaDetalle.get(clave) || 0, s.saldoCantidad)) problemas.push(`El detalle por variables suma ${sumaDetalle.get(clave) || 0} y el saldo general ${n(s.saldoCantidad)}.`);
  }
  // 6) Sin restos de coma flotante: cantidades, pesos y saldos con 2 decimales exactos; costos totales con 4 y costos unitarios con 6
  const sucios = n((await tx.$queryRawUnsafe(`SELECT (SELECT COUNT(*) FROM "KardexAlmacen" WHERE "saldoIniCant" <> ROUND("saldoIniCant", 2) OR "saldoFinalCant" <> ROUND("saldoFinalCant", 2) OR "saldoFinalPeso" <> ROUND("saldoFinalPeso", 2) OR "saldoFinalCantVariables" <> ROUND("saldoFinalCantVariables", 2) OR "saldoFinalCostoUnitCant" <> ROUND("saldoFinalCostoUnitCant", 6) OR "saldoFinalCostoTotalCant" <> ROUND("saldoFinalCostoTotalCant", 4) OR "ingresoCantCostoTotal" <> ROUND("ingresoCantCostoTotal", 4) OR "egresoCantCostoUnit" <> ROUND("egresoCantCostoUnit", 6) OR "egresoCantCostoTotal" <> ROUND("egresoCantCostoTotal", 4)) + (SELECT COUNT(*) FROM "SaldosProductoCliente" WHERE "saldoCantidad" <> ROUND("saldoCantidad", 2) OR "saldoPeso" <> ROUND("saldoPeso", 2) OR "costoUnitarioPromedio" <> ROUND("costoUnitarioPromedio", 6)) + (SELECT COUNT(*) FROM "SaldosDetProductoCliente" WHERE "saldoCantidad" <> ROUND("saldoCantidad", 2) OR "saldoPeso" <> ROUND("saldoPeso", 2)) AS N`))[0].n);
  if (sucios > 0) problemas.push(`${sucios} fila(s) conservan cantidades con más de 2 decimales, costos totales con más de 4 o costos unitarios con más de 6.`);

  const hayCambios = cambios.conversion.length + cambios.campos.length + cambios.ingresos.length + cambios.filas.length + cambios.saldosEliminados.length + salidasConCostoNuevo > 0;
  const recortar = (lista) => ({ total: lista.length, detalle: lista.slice(0, LIMITE_LISTA) });
  const informe = {
    movimientos: movimientos.length,
    cadenas: claves.size,
    saldosGenerales: generales.length,
    saldosDetallados: detalle.length,
    propiasPasadasALaEmpresa: propietariosAjustados,
    cambios: {
      conversion: recortar(cambios.conversion),
      campos: recortar(cambios.campos),
      ingresos: recortar(cambios.ingresos),
      filas: recortar(cambios.filas),
      saldosEliminados: recortar(cambios.saldosEliminados),
      salidas: { conCostoNuevo: salidasConCostoNuevo, costoAntes: Math.round(costoSalidasAntes * 100) / 100, costoDespues: Math.round(costoSalidasDespues * 100) / 100 },
    },
    hayCambios,
    problemas: problemas.slice(0, LIMITE_LISTA),
    totalProblemas: problemas.length,
    guardado: false,
  };
  const confirmable = problemas.length === 0 && (!hayCambios || confirmar);
  if (!guardar || !confirmable) throw Object.assign(new Reversion("INFORME"), { informe });
  informe.guardado = true;
  return informe;
};

const procesar = async (parametros, alProgreso) => {
  const { empresaId } = parametros;
  const donde = empresaId ? { empresaId: BigInt(empresaId) } : {};
  const ids = (await prisma.kardexAlmacen.findMany({ where: donde, distinct: ["movimientoAlmacenId"], select: { movimientoAlmacenId: true } })).map((k) => k.movimientoAlmacenId);
  const movimientos = await prisma.movimientoAlmacen.findMany({ where: { id: { in: ids } }, orderBy: [{ fechaDocumento: "asc" }, { id: "asc" }], select: { id: true, numeroDocumento: true } });
  const fotoAntes = new Map((await prisma.kardexAlmacen.findMany({ where: donde })).map((k) => [claveFila(k), k]));
  try {
    return await prisma.$transaction((tx) => ejecutarEnTransaccion(tx, parametros, fotoAntes, movimientos, alProgreso), { timeout: 30 * 60 * 1000, maxWait: 30000 });
  } catch (e) {
    if (e instanceof Reversion) return e.informe;
    throw e;
  }
};

/** Inicia el proceso en segundo plano. Un solo proceso a la vez. */
const iniciar = ({ empresaId, guardar = false, confirmar = false }, usuarioId) => {
  if (trabajo?.estado === "EN_CURSO") {
    throw new ConflictError(`Ya hay una regeneración del kardex en curso (${trabajo.progreso.hechos}/${trabajo.progreso.total} movimientos). Espere a que termine.`);
  }
  if (!empresaId) throw new ValidationError("Seleccione la empresa cuyo kardex desea regenerar.");
  const actual = {
    id: `${Date.now()}`,
    estado: "EN_CURSO",
    guardar: Boolean(guardar),
    empresaId: Number(empresaId),
    usuarioId: usuarioId || null,
    iniciadoEn: new Date(),
    progreso: { hechos: 0, total: 0 },
    informe: null,
    error: null,
  };
  trabajo = actual;
  procesar({ empresaId: actual.empresaId, guardar: actual.guardar, confirmar: Boolean(confirmar) }, (hechos, total) => (actual.progreso = { hechos, total }))
    .then((informe) => {
      actual.informe = informe;
      actual.estado = "TERMINADO";
    })
    .catch((e) => {
      actual.error = e.message || "Error al regenerar el kardex";
      actual.estado = "ERROR";
    });
  return { jobId: actual.id };
};

const estado = (jobId) => {
  if (!trabajo || trabajo.id !== String(jobId)) throw new NotFoundError("No se encontró ese proceso de regeneración (el servidor pudo haberse reiniciado). Vuelva a iniciarlo.");
  const { id, estado: est, guardar, progreso, informe, error, iniciadoEn } = trabajo;
  return { jobId: id, estado: est, guardar, progreso, informe, error, iniciadoEn };
};

export { iniciar, estado };
export default { iniciar, estado };
