// src/services/Compras/notaCreditoAlmacenCompra.service.js
// Efecto de una NOTA DE CREDITO DE COMPRA sobre el almacen (kardex y saldos). Es independiente de su aplicacion (canje) a la cuenta por pagar.
//
// Segun el motivo SUNAT de la nota (catalogo 09):
//  - 06 devolucion total / 07 devolucion por item: la mercaderia vuelve al proveedor  -> SALIDA de almacen al MISMO costo de la factura.
//  - 01 anulacion de la operacion: puede ser una compra duplicada o devuelta         -> SALIDA de almacen (el usuario confirma) al costo de la factura.
//  - 04 descuento global / 05 descuento por item / 09 disminucion en el valor        -> AJUSTE DE COSTO de los ingresos (la cantidad no cambia).
//  - 02, 03, 08, 10, 11, 12 (error de RUC o descripcion, bonificacion, otros)         -> sin movimiento: solo cambian la compra y el IGV.
//
// Como se enlaza (sin cambios de esquema):
//  - SALIDA: el movimiento de almacen queda con ordenCompraId = la nota de credito; el kardex lo valoriza al costo del detalle (ver valorizarClaveGeneralSAP).
//  - AJUSTE DE COSTO: el movimiento de ingreso lleva en sus observaciones la marca "[NC#<id> orig=<detalleId>:<costo>,...]" con los costos originales,
//    de ahi se restituyen al revertir.
import prisma from "../../config/prismaClient.js";
import { ValidationError, NotFoundError, DatabaseError } from "../../utils/errors.js";
import { TIPO_DOC_ID } from "../../utils/tiposDocumento.constants.js";
import crearMovimientoAlmacenService from "../Almacen/crearMovimientoAlmacen.service.js";
import eliminarMovimientoAlmacenService from "../Almacen/eliminarMovimientoAlmacen.service.js";
import { regenerarKardexYSaldosCompletoSAP } from "../Almacen/kardexSaldosSAP.service.js";

const TIPO_MOVIMIENTO_INGRESO = 2;
const TIPO_MOVIMIENTO_SALIDA = 3;
const TIPO_DOCUMENTO_VALE_SALIDA = 14;
const ESTADO_MOVIMIENTO_PENDIENTE = 30;
// Catalogo 20 SUNAT (motivo de traslado): 06 = devolucion. El concepto de salida por devolucion a proveedor de cada almacen se identifica con este codigo.
const MOTIVO_TRASLADO_DEVOLUCION = "06";
const MODULO_ALMACEN_ID = 6;
const TOLERANCIA = 0.0005;

const ACCION_POR_MOTIVO = {
  "01": { accion: "SALIDA", variante: "ANULACION" },
  "06": { accion: "SALIDA", variante: "DEVOLUCION" },
  "07": { accion: "SALIDA", variante: "DEVOLUCION" },
  "04": { accion: "AJUSTE_COSTO", variante: "DESCUENTO" },
  "05": { accion: "AJUSTE_COSTO", variante: "DESCUENTO" },
  "09": { accion: "AJUSTE_COSTO", variante: "DESCUENTO" },
};

const num = (v) => Number(v || 0);
const r2 = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
const r4 = (v) => Math.round((num(v) + Number.EPSILON) * 10000) / 10000;
const esTipoNC = (oc) => Number(oc.tipoDocumentoFinalId || oc.tipoDocumentoId) === Number(TIPO_DOC_ID.NOTA_CREDITO);
const numeroDoc = (oc) => oc.numeroDocumentoFinal || oc.numeroDocumento || String(oc.id);
const marcaNC = (ncId) => `[NC#${ncId} `;

const manejarError = (err, accion) => {
  if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${accion}`, err.message);
  throw err;
};

/** Datos de la nota, su documento afecto, los ingresos de almacen de ese documento y lo que la nota ya generó. */
const cargarContexto = async (db, ncId) => {
  const nc = await db.ordenCompra.findUnique({
    where: { id: ncId },
    include: {
      motivoNotaCreditoDebito: true,
      detalles: { include: { producto: { select: { id: true, descripcionArmada: true } } } },
    },
  });
  if (!nc) throw new NotFoundError("Nota de crédito no encontrada");
  if (!esTipoNC(nc)) throw new ValidationError("El documento no es una nota de crédito");

  const afecto = nc.dcmtoAfectoNCNDId
    ? await db.ordenCompra.findUnique({
        where: { id: nc.dcmtoAfectoNCNDId },
        include: { detalles: { include: { producto: { select: { id: true, descripcionArmada: true } } } } },
      })
    : null;

  const ingresos = afecto
    ? await db.movimientoAlmacen.findMany({
        where: { ordenCompraId: afecto.id, conceptoMovAlmacen: { tipoMovimientoId: TIPO_MOVIMIENTO_INGRESO } },
        include: { detalles: true },
        orderBy: { id: "asc" },
      })
    : [];
  const kardexIngresos = ingresos.length
    ? await db.kardexAlmacen.findMany({ where: { movimientoAlmacenId: { in: ingresos.map((m) => m.id) }, esIngresoEgreso: true } })
    : [];
  const kardexPorDetalle = new Map(kardexIngresos.map((k) => [String(k.detalleMovimientoAlmacenId), k]));

  const salidasNC = await db.movimientoAlmacen.findMany({
    where: { ordenCompraId: nc.id, conceptoMovAlmacen: { tipoMovimientoId: TIPO_MOVIMIENTO_SALIDA } },
    include: { detalles: true },
    orderBy: { id: "asc" },
  });
  const ingresosAjustados = ingresos.filter((m) => String(m.observaciones || "").includes(marcaNC(nc.id)));

  // Cantidades que OTRAS notas de crédito del mismo documento ya sacaron del almacén
  let yaDevueltoPorProducto = new Map();
  if (afecto) {
    const otrasNC = await db.ordenCompra.findMany({
      where: {
        dcmtoAfectoNCNDId: afecto.id,
        id: { not: nc.id },
        OR: [{ tipoDocumentoFinalId: TIPO_DOC_ID.NOTA_CREDITO }, { tipoDocumentoId: TIPO_DOC_ID.NOTA_CREDITO }],
      },
      select: { id: true },
    });
    if (otrasNC.length) {
      const otras = await db.movimientoAlmacen.findMany({
        where: { ordenCompraId: { in: otrasNC.map((o) => o.id) }, conceptoMovAlmacen: { tipoMovimientoId: TIPO_MOVIMIENTO_SALIDA } },
        include: { detalles: true },
      });
      otras.forEach((m) => m.detalles.forEach((d) => yaDevueltoPorProducto.set(String(d.productoId), (yaDevueltoPorProducto.get(String(d.productoId)) || 0) + num(d.cantidad))));
    }
  }
  return { nc, afecto, ingresos, kardexPorDetalle, salidasNC, ingresosAjustados, yaDevueltoPorProducto };
};

const filtroSaldoDetalle = (k) => ({
  empresaId: k.empresaId,
  almacenId: k.almacenId,
  productoId: k.productoId,
  clienteId: k.clienteId,
  esCustodia: k.esCustodia,
  lote: k.lote,
  fechaIngreso: k.fechaIngreso,
  fechaProduccion: k.fechaProduccion,
  fechaVencimiento: k.fechaVencimiento,
  estadoId: k.estadoId,
  estadoCalidadId: k.estadoCalidadId,
  numContenedor: k.numContenedor,
  nroSerie: k.nroSerie,
  ubicacionFisicaId: k.ubicacionFisicaId,
});

/** Una fila por detalle de ingreso con su costo de factura, su lote y cuánto queda en stock de ese lote. */
const construirLineasIngreso = async (db, ctx) => {
  const almacenes = new Map(
    (await db.almacen.findMany({ where: { id: { in: [...new Set([...ctx.kardexPorDetalle.values()].map((k) => k.almacenId))] } }, select: { id: true, nombre: true } })).map((a) => [String(a.id), a.nombre]),
  );
  const productos = new Map(ctx.afecto.detalles.map((d) => [String(d.productoId), d.producto?.descripcionArmada || String(d.productoId)]));
  const lineas = [];
  for (const mov of ctx.ingresos) {
    for (const det of mov.detalles) {
      const k = ctx.kardexPorDetalle.get(String(det.id));
      if (!k) continue;
      const saldo = await db.saldosDetProductoCliente.findFirst({ where: filtroSaldoDetalle(k), select: { saldoCantidad: true } });
      lineas.push({
        detalleIngresoId: Number(det.id),
        movimientoIngresoId: Number(mov.id),
        ingresoNumero: mov.numeroDocumento,
        ingresoFecha: mov.fechaDocumento,
        productoId: Number(det.productoId),
        producto: productos.get(String(det.productoId)) || `Producto ${det.productoId}`,
        almacenId: Number(k.almacenId),
        almacen: almacenes.get(String(k.almacenId)) || `Almacén ${k.almacenId}`,
        lote: k.lote || "",
        cantidadIngresada: num(det.cantidad),
        costoUnitario: num(det.costoUnitario),
        saldoDisponible: saldo ? num(saldo.saldoCantidad) : 0,
        cantidad: 0,
      });
    }
  }
  return lineas;
};

/** Reparte por producto la cantidad que se quiere sacar entre las líneas de ingreso, sin pasar de lo ingresado ni del stock de cada lote. */
const repartirCantidades = (lineas, deseadoPorProducto) => {
  const restante = new Map(deseadoPorProducto);
  lineas.forEach((l) => {
    const p = String(l.productoId);
    const quiere = restante.get(p) || 0;
    const sacar = Math.max(0, Math.min(quiere, l.cantidadIngresada, l.saldoDisponible));
    l.cantidad = r4(sacar);
    restante.set(p, quiere - sacar);
  });
};

/**
 * Qué debe hacerse en el almacén con esta nota de crédito. Solo lectura: alimenta el diálogo guiado.
 */
const analizarNotaCreditoAlmacen = async (ncId, db = prisma) => {
  const ctx = await cargarContexto(db, ncId);
  const { nc, afecto } = ctx;
  const codigo = nc.motivoNotaCreditoDebito?.codigoSunat || null;
  const regla = codigo ? ACCION_POR_MOTIVO[codigo] : null;
  const salida = {
    notaCreditoId: Number(nc.id),
    numeroNC: numeroDoc(nc),
    motivo: nc.motivoNotaCreditoDebito ? { codigo, descripcion: nc.motivoNotaCreditoDebito.descripcion } : null,
    accion: regla?.accion || "NINGUNA",
    variante: regla?.variante || null,
    estado: "PENDIENTE",
    documentoAfecto: afecto ? { id: Number(afecto.id), numero: numeroDoc(afecto), subtotal: num(afecto.subtotal), total: num(afecto.total) } : null,
    movimientos: [],
    lineas: [],
    ajuste: null,
    avisos: [],
    bloqueos: [],
  };

  if (!nc.motivoNotaCreditoDebito) {
    salida.bloqueos.push("La nota de crédito no tiene motivo: elíjalo en Datos Generales para saber si mueve el almacén.");
    return salida;
  }
  if (salida.accion === "NINGUNA") {
    salida.estado = "NO_APLICA";
    return salida;
  }
  if (!afecto) {
    salida.bloqueos.push("Elija el documento afecto con el buscador y guarde la nota: sin él no se sabe qué ingreso de almacén corregir.");
    return salida;
  }
  if (ctx.ingresos.length === 0) {
    salida.estado = "NO_APLICA";
    salida.avisos.push(`El documento afecto ${numeroDoc(afecto)} no tiene ingresos de almacén: no hay stock que corregir.`);
    return salida;
  }
  const sinKardex = ctx.ingresos.filter((m) => m.detalles.some((d) => !ctx.kardexPorDetalle.has(String(d.id))));
  if (sinKardex.length) {
    salida.bloqueos.push(`El ingreso ${sinKardex.map((m) => m.numeroDocumento).join(", ")} aún no tiene kardex generado: genérelo antes de corregirlo con la nota de crédito.`);
    return salida;
  }

  if (salida.accion === "SALIDA") {
    if (ctx.salidasNC.length) {
      salida.estado = "GENERADO";
      salida.movimientos = ctx.salidasNC.map((m) => ({
        id: Number(m.id),
        numeroDocumento: m.numeroDocumento,
        fecha: m.fechaDocumento,
        cantidad: r4(m.detalles.reduce((a, d) => a + num(d.cantidad), 0)),
        tipo: "SALIDA",
      }));
      return salida;
    }
    const lineas = await construirLineasIngreso(db, ctx);
    // Cantidad sugerida: devolución = lo que dice la nota para los productos que coinciden con el documento; anulación (o nota sin productos del documento) = todo
    // lo ingresado. En ambos casos se descuenta lo que otras notas de crédito del mismo documento ya sacaron.
    const ingresadoPorProducto = new Map();
    lineas.forEach((l) => ingresadoPorProducto.set(String(l.productoId), (ingresadoPorProducto.get(String(l.productoId)) || 0) + l.cantidadIngresada));
    const deNota = new Map();
    ctx.nc.detalles.forEach((d) => {
      const p = String(d.productoId);
      if (ingresadoPorProducto.has(p)) deNota.set(p, (deNota.get(p) || 0) + Math.abs(num(d.cantidad)));
    });
    const deseado = new Map();
    ingresadoPorProducto.forEach((total, p) => {
      const base = regla.variante === "DEVOLUCION" && deNota.size ? deNota.get(p) || 0 : total;
      deseado.set(p, Math.max(0, Math.min(base, total) - (ctx.yaDevueltoPorProducto.get(p) || 0)));
    });
    lineas.forEach((l) => (l.yaDevueltoOtrasNC = r4(ctx.yaDevueltoPorProducto.get(String(l.productoId)) || 0)));
    repartirCantidades(lineas, deseado);
    salida.lineas = lineas;
    const sinStock = lineas.filter((l) => l.saldoDisponible + TOLERANCIA < l.cantidadIngresada);
    if (sinStock.length) {
      salida.avisos.push(
        `Parte de la mercadería de ${[...new Set(sinStock.map((l) => l.producto))].join(", ")} ya no está en stock (se consumió o se vendió): solo se puede sacar lo que queda en cada lote.`,
      );
    }
    if (regla.variante === "ANULACION") {
      salida.avisos.push("Una anulación puede ser una compra duplicada (la mercadería nunca llegó dos veces) o una compra devuelta. En ambos casos el stock debe bajar; si el stock no se cargó dos veces y no desea moverlo, use \"Sin movimiento\".");
    }
    return salida;
  }

  // ----- AJUSTE DE COSTO por descuento / disminución de valor -----
  if (ctx.ingresosAjustados.length) {
    salida.estado = "GENERADO";
    salida.movimientos = ctx.ingresosAjustados.map((m) => ({
      id: Number(m.id),
      numeroDocumento: m.numeroDocumento,
      fecha: m.fechaDocumento,
      cantidad: r4(m.detalles.reduce((a, d) => a + num(d.cantidad), 0)),
      tipo: "AJUSTE_COSTO",
    }));
    return salida;
  }
  const marcados = ctx.ingresos.filter((m) => /\[NC#\d+ /.test(String(m.observaciones || "")));
  if (marcados.length) {
    salida.bloqueos.push(`El ingreso ${marcados.map((m) => m.numeroDocumento).join(", ")} ya tiene un ajuste de costo de otra nota de crédito: revierta ese ajuste primero.`);
    return salida;
  }
  const lineas = await construirLineasIngreso(db, ctx);
  const subtotalAfecto = num(afecto.subtotal) || afecto.detalles.reduce((a, d) => a + num(d.subtotal), 0);
  const montoNC = Math.abs(num(nc.subtotal)) || nc.detalles.reduce((a, d) => a + Math.abs(num(d.subtotal)), 0);
  if (!(subtotalAfecto > 0) || !(montoNC > 0)) {
    salida.bloqueos.push("No se pudo calcular el descuento: la nota o su documento afecto no tienen subtotal.");
    return salida;
  }
  // Descuento por producto cuando la nota detalla productos del documento; si no, el descuento global se reparte proporcional al valor
  const montoNCporProducto = new Map();
  nc.detalles.forEach((d) => montoNCporProducto.set(String(d.productoId), (montoNCporProducto.get(String(d.productoId)) || 0) + Math.abs(num(d.subtotal))));
  const valorAfectoPorProducto = new Map();
  afecto.detalles.forEach((d) => valorAfectoPorProducto.set(String(d.productoId), (valorAfectoPorProducto.get(String(d.productoId)) || 0) + num(d.subtotal)));
  const nombrePorProducto = new Map(afecto.detalles.map((d) => [String(d.productoId), d.producto?.descripcionArmada]));
  const hayProductosEnNC = [...montoNCporProducto.keys()].some((p) => valorAfectoPorProducto.has(p));
  salida.ajuste = {
    montoDescuento: r2(montoNC),
    subtotalDocumento: r2(subtotalAfecto),
    criterio: hayProductosEnNC ? "POR_PRODUCTO" : "GLOBAL_PROPORCIONAL",
    lineas: [],
  };
  lineas.forEach((l) => {
    const p = String(l.productoId);
    let factor;
    if (hayProductosEnNC) {
      const descuento = montoNCporProducto.get(p) || 0;
      const valor = valorAfectoPorProducto.get(p) || 0;
      factor = valor > 0 ? 1 - descuento / valor : 1;
    } else {
      factor = 1 - montoNC / subtotalAfecto;
    }
    if (!(factor > 0) || factor > 1 + 1e-9) {
      salida.bloqueos.push(`El descuento de ${nombrePorProducto.get(p) || l.producto} es mayor que su valor: revise la nota de crédito.`);
    }
    l.factor = factor;
    l.costoNuevo = r4(l.costoUnitario * Math.min(1, Math.max(0, factor)));
  });
  salida.lineas = lineas.filter((l) => l.costoNuevo !== l.costoUnitario);
  salida.ajuste.lineas = salida.lineas.map((l) => ({ ...l }));
  if (salida.lineas.length === 0) salida.avisos.push("Ningún producto del documento cambia de costo con esta nota de crédito.");
  salida.avisos.push("Al bajar el costo de los ingresos se recalcula el costo promedio; las salidas posteriores se revalorizan con el nuevo costo. Los asientos de costo ya contabilizados no cambian: avise a Contabilidad.");
  return salida;
};

const obtenerPersonalResponsable = async (tx, empresaId) => {
  const param = await tx.parametroAprobador.findFirst({
    where: { empresaId, moduloSistemaId: MODULO_ALMACEN_ID, cesado: false },
    orderBy: { vigenteDesde: "desc" },
  });
  if (!param?.personalRespId) throw new ValidationError("No se encontró responsable de almacén configurado para esta empresa.");
  return param.personalRespId;
};

/** Genera el movimiento de almacén de la nota: SALIDA al costo de la factura o AJUSTE DE COSTO del ingreso. */
const generarMovimientoAlmacenNCEnTransaccion = async (tx, ncId, datos = {}, usuarioId) => {
  const propuesta = await analizarNotaCreditoAlmacen(ncId, tx);
  if (propuesta.bloqueos.length) throw new ValidationError(propuesta.bloqueos[0]);
  if (propuesta.estado === "GENERADO") throw new ValidationError("Esta nota de crédito ya tiene su movimiento de almacén: revíselo o revierta el anterior.");
  if (propuesta.estado === "NO_APLICA" || propuesta.accion === "NINGUNA") throw new ValidationError("Esta nota de crédito no mueve el almacén.");
  const ctx = await cargarContexto(tx, ncId);
  if (propuesta.accion === "AJUSTE_COSTO") return aplicarAjusteCosto(tx, ctx, propuesta, usuarioId);
  return generarSalida(tx, ctx, propuesta, datos, usuarioId);
};

const generarMovimientoAlmacenNC = async (ncId, datos = {}, usuarioId) => {
  try {
    return await prisma.$transaction((tx) => generarMovimientoAlmacenNCEnTransaccion(tx, ncId, datos, usuarioId), { timeout: 120000, maxWait: 15000 });
  } catch (err) {
    manejarError(err, "generar el movimiento de almacén de la nota de crédito");
  }
};

const generarSalida = async (tx, ctx, propuesta, datos, usuarioId) => {
  const { nc, afecto } = ctx;
  // Cantidades elegidas por el usuario (por defecto las sugeridas)
  const elegidas = new Map();
  const origen = Array.isArray(datos.lineas) && datos.lineas.length ? datos.lineas : propuesta.lineas.map((l) => ({ detalleIngresoId: l.detalleIngresoId, cantidad: l.cantidad }));
  origen.forEach((l) => elegidas.set(String(l.detalleIngresoId), num(l.cantidad)));
  const lineas = [];
  for (const l of propuesta.lineas) {
    const cantidad = r4(elegidas.get(String(l.detalleIngresoId)) || 0);
    if (!(cantidad > 0)) continue;
    if (cantidad > l.cantidadIngresada + TOLERANCIA) {
      throw new ValidationError(`${l.producto} (ingreso ${l.ingresoNumero}): no puede sacar ${cantidad}, solo se ingresó ${l.cantidadIngresada}.`);
    }
    if (cantidad > l.saldoDisponible + TOLERANCIA) {
      throw new ValidationError(`${l.producto} (ingreso ${l.ingresoNumero}): solo quedan ${l.saldoDisponible} en stock de ese lote (el resto ya se consumió o vendió); no puede sacar ${cantidad}.`);
    }
    lineas.push({ ...l, cantidad });
  }
  if (lineas.length === 0) throw new ValidationError("Indique la cantidad a sacar de al menos una línea: el movimiento no puede quedar en cero.");

  const porProducto = new Map();
  lineas.forEach((l) => porProducto.set(l.productoId, (porProducto.get(l.productoId) || 0) + l.cantidad));
  for (const [productoId, sacar] of porProducto) {
    const ingresado = propuesta.lineas.filter((l) => l.productoId === productoId).reduce((a, l) => a + l.cantidadIngresada, 0);
    const previo = ctx.yaDevueltoPorProducto.get(String(productoId)) || 0;
    if (sacar + previo > ingresado + TOLERANCIA) {
      const nombre = propuesta.lineas.find((l) => l.productoId === productoId).producto;
      throw new ValidationError(`${nombre}: con esta salida se sacarían ${r4(sacar + previo)} y el documento solo ingresó ${r4(ingresado)} (otras notas de crédito ya sacaron ${r4(previo)}).`);
    }
  }

  const personalResp = await obtenerPersonalResponsable(tx, nc.empresaId);
  const fecha = datos.fecha ? new Date(datos.fecha) : nc.fechaDocumento || new Date();
  const detallesIngreso = new Map(ctx.ingresos.flatMap((m) => m.detalles.map((d) => [String(d.id), { det: d, mov: m }])));
  const grupos = new Map();
  lineas.forEach((l) => {
    if (!grupos.has(l.almacenId)) grupos.set(l.almacenId, []);
    grupos.get(l.almacenId).push(l);
  });

  const creados = [];
  for (const [almacenId, lineasAlmacen] of grupos) {
    const concepto = await tx.conceptoMovAlmacen.findFirst({
      where: {
        activo: true,
        tipoMovimientoId: TIPO_MOVIMIENTO_SALIDA,
        llevaKardexOrigen: true,
        llevaKardexDestino: false,
        esCustodia: false,
        almacenOrigenId: almacenId,
        codigoMotivoTrasladoSunat: MOTIVO_TRASLADO_DEVOLUCION,
      },
    });
    if (!concepto) {
      throw new ValidationError(
        `No existe el concepto de movimiento "DEVOLUCION A PROVEEDOR" para el almacén ${lineasAlmacen[0].almacen}. Créelo en Conceptos de Movimiento de Almacén: tipo SALIDA, almacén origen ${lineasAlmacen[0].almacen}, lleva kardex de origen y motivo de traslado SUNAT 06.`,
      );
    }
    const almacen = await tx.almacen.findUnique({ where: { id: almacenId }, select: { tipoAlmacenId: true, nombre: true } });
    const serie = await tx.serieDoc.findFirst({
      where: { empresaId: nc.empresaId, tipoDocumentoId: TIPO_DOCUMENTO_VALE_SALIDA, tipoAlmacenId: almacen.tipoAlmacenId, activo: true },
      orderBy: { id: "asc" },
    });
    if (!serie) {
      throw new ValidationError(`No hay una serie activa de Vale de Salida para el tipo de almacén de "${almacen.nombre}" en esta empresa: créela en Series de Documentos.`);
    }
    const primerIngreso = detallesIngreso.get(String(lineasAlmacen[0].detalleIngresoId)).mov;
    const observacion =
      datos.observaciones ||
      `${propuesta.variante === "ANULACION" ? "Salida por anulación" : "Devolución al proveedor"} - Nota de crédito ${propuesta.numeroNC} sobre ${propuesta.documentoAfecto.numero}`;

    const detalles = lineasAlmacen.map((l) => {
      const { det } = detallesIngreso.get(String(l.detalleIngresoId));
      const k = ctx.kardexPorDetalle.get(String(l.detalleIngresoId));
      const proporcion = num(det.cantidad) > 0 ? l.cantidad / num(det.cantidad) : 1;
      return {
        productoId: det.productoId,
        cantidad: l.cantidad,
        peso: r4(num(det.peso) * proporcion),
        // La salida copia las dimensiones del lote que ingresó para descontar exactamente ese saldo
        lote: k.lote || "",
        fechaProduccion: k.fechaProduccion,
        fechaVencimiento: k.fechaVencimiento,
        fechaIngreso: k.fechaIngreso,
        nroSerie: k.nroSerie || "",
        nroContenedor: k.numContenedor || "",
        estadoMercaderiaId: k.estadoId,
        estadoCalidadId: k.estadoCalidadId,
        entidadComercialId: k.clienteId,
        esCustodia: false,
        empresaId: nc.empresaId,
        // Costo de la factura que ingresó: el kardex valoriza esta salida a este costo (no al promedio)
        costoUnitario: l.costoUnitario,
        cantidadComercial: det.cantidadComercial ? r4(num(det.cantidadComercial) * proporcion) : null,
        costoComercial: det.costoComercial ?? null,
        observaciones: null,
        ubicacionFisicaOrigenId: k.ubicacionFisicaId || null,
        permitirDimensionesNulas: true,
      };
    });
    const resultado = await crearMovimientoAlmacenService.crearMovimientoAlmacenCompleto(
      {
        empresaId: nc.empresaId,
        tipoDocumentoId: TIPO_DOCUMENTO_VALE_SALIDA,
        conceptoMovAlmacenId: concepto.id,
        serieDocId: serie.id,
        fechaDocumento: fecha,
        entidadComercialId: nc.proveedorId,
        estadoDocAlmacenId: ESTADO_MOVIMIENTO_PENDIENTE,
        esCustodia: false,
        personalRespAlmacen: personalResp,
        ordenCompraId: nc.id,
        unidadNegocioId: afecto.unidadNegocioId,
        dirOrigenId: primerIngreso.dirDestinoId || null,
        dirDestinoId: null,
        observaciones: observacion,
      },
      detalles,
      usuarioId,
      tx,
    );
    creados.push({ id: Number(resultado.movimiento.id), numeroDocumento: resultado.movimiento.numeroDocumento, almacen: lineasAlmacen[0].almacen });
  }
  return { accion: "SALIDA", movimientos: creados, mensaje: `Se generó ${creados.length === 1 ? "la salida" : "las salidas"} de almacén ${creados.map((c) => c.numeroDocumento).join(", ")} al costo de la factura.` };
};

const aplicarAjusteCosto = async (tx, ctx, propuesta) => {
  if (propuesta.lineas.length === 0) throw new ValidationError("Ningún producto cambia de costo con esta nota de crédito: no hay nada que ajustar.");
  const porMovimiento = new Map();
  propuesta.lineas.forEach((l) => {
    if (!porMovimiento.has(l.movimientoIngresoId)) porMovimiento.set(l.movimientoIngresoId, []);
    porMovimiento.get(l.movimientoIngresoId).push(l);
  });
  const resumen = [];
  for (const [movimientoId, lineas] of porMovimiento) {
    const originales = [];
    for (const l of lineas) {
      const det = await tx.detalleMovimientoAlmacen.findUnique({ where: { id: l.detalleIngresoId } });
      originales.push(`${l.detalleIngresoId}:${num(det.costoUnitario)}`);
      const factor = num(det.costoUnitario) > 0 ? l.costoNuevo / num(det.costoUnitario) : 1;
      await tx.detalleMovimientoAlmacen.update({
        where: { id: det.id },
        data: { costoUnitario: l.costoNuevo, costoComercial: det.costoComercial !== null ? r4(num(det.costoComercial) * factor) : null },
      });
    }
    const mov = await tx.movimientoAlmacen.findUnique({ where: { id: movimientoId }, select: { observaciones: true, numeroDocumento: true } });
    const texto = `AJUSTE DE COSTO POR NOTA DE CREDITO ${propuesta.numeroNC} ${marcaNC(ctx.nc.id)}orig=${originales.join(",")}]`;
    await tx.movimientoAlmacen.update({ where: { id: movimientoId }, data: { observaciones: [mov.observaciones, texto].filter(Boolean).join(" | ").slice(0, 900) } });
    await regenerarKardexYSaldosCompletoSAP(movimientoId, tx);
    resumen.push({ id: Number(movimientoId), numeroDocumento: mov.numeroDocumento });
  }
  return { accion: "AJUSTE_COSTO", movimientos: resumen, mensaje: `Se ajustó el costo de ${resumen.length === 1 ? "el ingreso" : "los ingresos"} ${resumen.map((r) => r.numeroDocumento).join(", ")} y se recalculó el kardex.` };
};

/** Deshace lo generado por la nota: elimina su salida de almacén o restituye los costos originales de los ingresos. */
const revertirMovimientoAlmacenNCEnTransaccion = async (tx, ncId) => {
        const ctx = await cargarContexto(tx, ncId);
        if (ctx.salidasNC.length === 0 && ctx.ingresosAjustados.length === 0) {
          throw new ValidationError("Esta nota de crédito no tiene movimiento de almacén que revertir.");
        }
        for (const mov of ctx.salidasNC) {
          await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(mov.id, tx);
        }
        for (const mov of ctx.ingresosAjustados) {
          const m = String(mov.observaciones || "").match(new RegExp(`\\[NC#${ctx.nc.id} orig=([^\\]]*)\\]`));
          if (!m) throw new ValidationError(`No se pudo leer el costo original del ingreso ${mov.numeroDocumento}.`);
          for (const par of m[1].split(",")) {
            const [detalleId, costo] = par.split(":");
            const det = await tx.detalleMovimientoAlmacen.findUnique({ where: { id: BigInt(detalleId) } });
            if (!det) continue;
            const factor = num(det.costoUnitario) > 0 ? num(costo) / num(det.costoUnitario) : 1;
            await tx.detalleMovimientoAlmacen.update({
              where: { id: det.id },
              data: { costoUnitario: num(costo), costoComercial: det.costoComercial !== null ? r4(num(det.costoComercial) * factor) : null },
            });
          }
          const limpio = String(mov.observaciones || "")
            .replace(new RegExp(`(\\s\\|\\s)?AJUSTE DE COSTO POR NOTA DE CREDITO [^\\[]*\\[NC#${ctx.nc.id} orig=[^\\]]*\\]`), "")
            .trim();
          await tx.movimientoAlmacen.update({ where: { id: mov.id }, data: { observaciones: limpio || null } });
          await regenerarKardexYSaldosCompletoSAP(mov.id, tx);
        }
        return { revertido: true, mensaje: ctx.salidasNC.length ? "Se eliminó la salida de almacén de la nota de crédito y el stock volvió a su valor anterior." : "Se restituyó el costo original de los ingresos y se recalculó el kardex." };
};

const revertirMovimientoAlmacenNC = async (ncId) => {
  try {
    return await prisma.$transaction((tx) => revertirMovimientoAlmacenNCEnTransaccion(tx, ncId), { timeout: 120000, maxWait: 15000 });
  } catch (err) {
    manejarError(err, "revertir el movimiento de almacén de la nota de crédito");
  }
};

export { analizarNotaCreditoAlmacen, generarMovimientoAlmacenNC, revertirMovimientoAlmacenNC, generarMovimientoAlmacenNCEnTransaccion, revertirMovimientoAlmacenNCEnTransaccion };
export default { analizarNotaCreditoAlmacen, generarMovimientoAlmacenNC, revertirMovimientoAlmacenNC };
