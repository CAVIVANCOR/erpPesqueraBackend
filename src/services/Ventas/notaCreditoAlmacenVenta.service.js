// src/services/Ventas/notaCreditoAlmacenVenta.service.js
// Efecto de una NOTA DE CREDITO DE VENTA sobre el almacen (kardex y saldos). Es independiente de su aplicacion (canje) a la cuenta por cobrar.
// Espejo de notaCreditoAlmacenCompra.service.js: alli la mercaderia vuelve al proveedor (sale); aqui el cliente la devuelve (ingresa).
//
// Segun el motivo SUNAT de la nota (catalogo 09):
//  - 06 devolucion total / 07 devolucion por item: el cliente devuelve la mercaderia -> INGRESO de almacen al MISMO costo con que salio.
//  - 01 anulacion de la operacion: si la mercaderia volvio -> INGRESO; si fue solo por papel no se genera nada (el usuario decide).
//  - 02, 03, 04, 05, 08, 09, 10, 11, 12 (error de RUC o descripcion, descuentos, bonificacion, ajustes): NO mueven almacen ni kardex, porque no hay producto que
//    devolver; en una venta un descuento no cambia el costo de lo vendido. Solo se ajustan la venta y el IGV.
//
// Enlace sin cambios de esquema: el movimiento de ingreso queda con pedidoVentaId = la nota de credito (igual que las salidas de venta lo tienen con la venta).
import prisma from "../../config/prismaClient.js";
import { ValidationError, NotFoundError, DatabaseError } from "../../utils/errors.js";
import { TIPO_DOC_ID } from "../../utils/tiposDocumento.constants.js";
import crearMovimientoAlmacenService from "../Almacen/crearMovimientoAlmacen.service.js";
import eliminarMovimientoAlmacenService from "../Almacen/eliminarMovimientoAlmacen.service.js";

const TIPO_MOVIMIENTO_INGRESO = 2;
const TIPO_MOVIMIENTO_SALIDA = 3;
const TIPO_DOCUMENTO_VALE_INGRESO = 13;
const ESTADO_MOVIMIENTO_PENDIENTE = 30;
// Catalogo 20 SUNAT (motivo de traslado): 06 = devolucion. El concepto de ingreso por devolucion de cliente de cada almacen se identifica con este codigo.
const MOTIVO_TRASLADO_DEVOLUCION = "06";
const MODULO_ALMACEN_ID = 6;
const TOLERANCIA = 0.0005;

const ACCION_POR_MOTIVO = {
  "01": { accion: "INGRESO", variante: "ANULACION" },
  "06": { accion: "INGRESO", variante: "DEVOLUCION" },
  "07": { accion: "INGRESO", variante: "DEVOLUCION" },
};

const num = (v) => Number(v || 0);
const r4 = (v) => Math.round((num(v) + Number.EPSILON) * 10000) / 10000;
const esTipoNC = (pf) => Number(pf.tipoDocumentoFinalId || pf.tipoDocumentoId) === Number(TIPO_DOC_ID.NOTA_CREDITO);
const numeroDoc = (pf) => pf.numeroDocumentoFinal || pf.numeroDocumento || String(pf.id);
const tipoNC = [{ tipoDocumentoFinalId: TIPO_DOC_ID.NOTA_CREDITO }, { tipoDocumentoId: TIPO_DOC_ID.NOTA_CREDITO }];

const manejarError = (err, accion) => {
  if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${accion}`, err.message);
  throw err;
};

const cargarContexto = async (db, ncId) => {
  const nc = await db.preFactura.findUnique({
    where: { id: ncId },
    include: {
      motivoNotaCreditoDebito: true,
      detalles: { include: { producto: { select: { id: true, descripcionArmada: true } } } },
    },
  });
  if (!nc) throw new NotFoundError("Nota de crédito no encontrada");
  if (!esTipoNC(nc)) throw new ValidationError("El documento no es una nota de crédito");

  const afecto = nc.dcmtoAfectoNCNDId
    ? await db.preFactura.findUnique({
        where: { id: nc.dcmtoAfectoNCNDId },
        include: { detalles: { include: { producto: { select: { id: true, descripcionArmada: true } } } } },
      })
    : null;

  // Salidas de almacén de la venta original (una por almacén) y el kardex de cada línea: ahí está el costo con que salió
  const salidas = afecto
    ? await db.movimientoAlmacen.findMany({
        where: {
          conceptoMovAlmacen: { tipoMovimientoId: TIPO_MOVIMIENTO_SALIDA },
          OR: [{ pedidoVentaId: afecto.id }, ...(afecto.movSalidaAlmacenId ? [{ id: afecto.movSalidaAlmacenId }] : [])],
        },
        include: { detalles: true },
        orderBy: { id: "asc" },
      })
    : [];
  const kardexSalidas = salidas.length
    ? await db.kardexAlmacen.findMany({ where: { movimientoAlmacenId: { in: salidas.map((m) => m.id) }, esIngresoEgreso: false } })
    : [];
  const kardexPorDetalle = new Map(kardexSalidas.map((k) => [String(k.detalleMovimientoAlmacenId), k]));

  const ingresosNC = await db.movimientoAlmacen.findMany({
    where: { pedidoVentaId: nc.id, conceptoMovAlmacen: { tipoMovimientoId: TIPO_MOVIMIENTO_INGRESO } },
    include: { detalles: true },
    orderBy: { id: "asc" },
  });

  // Cantidades que OTRAS notas de crédito del mismo documento ya devolvieron al almacén
  const yaDevueltoPorProducto = new Map();
  if (afecto) {
    const otrasNC = await db.preFactura.findMany({ where: { dcmtoAfectoNCNDId: afecto.id, id: { not: nc.id }, OR: tipoNC }, select: { id: true } });
    if (otrasNC.length) {
      const otras = await db.movimientoAlmacen.findMany({
        where: { pedidoVentaId: { in: otrasNC.map((o) => o.id) }, conceptoMovAlmacen: { tipoMovimientoId: TIPO_MOVIMIENTO_INGRESO } },
        include: { detalles: true },
      });
      otras.forEach((m) => m.detalles.forEach((d) => yaDevueltoPorProducto.set(String(d.productoId), (yaDevueltoPorProducto.get(String(d.productoId)) || 0) + num(d.cantidad))));
    }
  }
  return { nc, afecto, salidas, kardexPorDetalle, ingresosNC, yaDevueltoPorProducto };
};

/**
 * Qué debe hacerse en el almacén con esta nota de crédito. Solo lectura: alimenta el diálogo guiado.
 * Las líneas usan los mismos nombres que la nota de compra para reutilizar el panel: "ingreso*" = documento de origen (aquí, la salida de la venta).
 */
const analizarNotaCreditoAlmacenVenta = async (ncId, db = prisma) => {
  const ctx = await cargarContexto(db, ncId);
  const { nc, afecto } = ctx;
  const codigo = nc.motivoNotaCreditoDebito?.codigoSunat || null;
  const regla = codigo ? ACCION_POR_MOTIVO[codigo] : null;
  const salida = {
    notaCreditoId: Number(nc.id),
    numeroNC: numeroDoc(nc),
    lado: "VENTA",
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
  if (ctx.ingresosNC.length) {
    salida.estado = "GENERADO";
    salida.movimientos = ctx.ingresosNC.map((m) => ({
      id: Number(m.id),
      numeroDocumento: m.numeroDocumento,
      fecha: m.fechaDocumento,
      cantidad: r4(m.detalles.reduce((a, d) => a + num(d.cantidad), 0)),
      tipo: "INGRESO",
    }));
    return salida;
  }
  if (!afecto) {
    salida.bloqueos.push("Elija el documento afecto con el buscador y guarde la nota: sin él no se sabe qué salida de almacén devolver.");
    return salida;
  }
  if (ctx.salidas.length === 0) {
    salida.estado = "NO_APLICA";
    salida.avisos.push(`La venta ${numeroDoc(afecto)} no tiene salidas de almacén: no hay mercadería que reingresar.`);
    return salida;
  }
  const sinKardex = ctx.salidas.filter((m) => m.detalles.some((d) => !ctx.kardexPorDetalle.has(String(d.id))));
  if (sinKardex.length) {
    salida.bloqueos.push(`La salida ${sinKardex.map((m) => m.numeroDocumento).join(", ")} no tiene kardex generado: no se conoce el costo con que salió la mercadería.`);
    return salida;
  }
  if ([...ctx.kardexPorDetalle.values()].some((k) => k.esCustodia)) {
    salida.bloqueos.push("La venta incluye mercadería en custodia: su devolución no se genera desde aquí.");
    return salida;
  }

  const almacenes = new Map(
    (await db.almacen.findMany({ where: { id: { in: [...new Set([...ctx.kardexPorDetalle.values()].map((k) => k.almacenId))] } }, select: { id: true, nombre: true } })).map((a) => [String(a.id), a.nombre]),
  );
  const productos = new Map(afecto.detalles.map((d) => [String(d.productoId), d.producto?.descripcionArmada || String(d.productoId)]));
  const lineas = [];
  for (const mov of ctx.salidas) {
    for (const det of mov.detalles) {
      const k = ctx.kardexPorDetalle.get(String(det.id));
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
        // Costo con que salió: el que el kardex valorizó en la salida (promedio de ese momento)
        costoUnitario: num(k.egresoCantCostoUnit) || num(det.costoUnitario),
        saldoDisponible: null,
        cantidad: 0,
      });
    }
  }

  // Cantidad sugerida: devolución = lo que dice la nota para los productos de la venta; anulación (o nota sin esos productos) = todo lo vendido.
  // En ambos casos se descuenta lo que otras notas de crédito del mismo documento ya devolvieron.
  const vendidoPorProducto = new Map();
  lineas.forEach((l) => vendidoPorProducto.set(String(l.productoId), (vendidoPorProducto.get(String(l.productoId)) || 0) + l.cantidadIngresada));
  const deNota = new Map();
  nc.detalles.forEach((d) => {
    const p = String(d.productoId);
    if (vendidoPorProducto.has(p)) deNota.set(p, (deNota.get(p) || 0) + Math.abs(num(d.cantidad)));
  });
  const restante = new Map();
  vendidoPorProducto.forEach((total, p) => {
    const base = regla.variante === "DEVOLUCION" && deNota.size ? deNota.get(p) || 0 : total;
    restante.set(p, Math.max(0, Math.min(base, total) - (ctx.yaDevueltoPorProducto.get(p) || 0)));
  });
  lineas.forEach((l) => {
    const p = String(l.productoId);
    const sacar = Math.max(0, Math.min(restante.get(p) || 0, l.cantidadIngresada));
    l.cantidad = r4(sacar);
    l.yaDevueltoOtrasNC = r4(ctx.yaDevueltoPorProducto.get(p) || 0);
    restante.set(p, (restante.get(p) || 0) - sacar);
  });
  salida.lineas = lineas;
  if (regla.variante === "ANULACION") {
    salida.avisos.push("Una anulación puede ser una venta que se devolvió (la mercadería volvió al almacén) o una anulación solo por papel. Si la mercadería NO volvió, no genere el ingreso.");
  }
  salida.avisos.push("Cuente la mercadería que realmente llegó: la cantidad a ingresar puede ser menor que la vendida si la devolución es parcial.");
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

const generarIngresoAlmacenNCEnTransaccion = async (tx, ncId, datos = {}, usuarioId) => {
  const propuesta = await analizarNotaCreditoAlmacenVenta(ncId, tx);
  if (propuesta.bloqueos.length) throw new ValidationError(propuesta.bloqueos[0]);
  if (propuesta.estado === "GENERADO") throw new ValidationError("Esta nota de crédito ya tiene su ingreso de almacén: revíselo o revierta el anterior.");
  if (propuesta.estado === "NO_APLICA" || propuesta.accion === "NINGUNA") throw new ValidationError("Esta nota de crédito no mueve el almacén.");
  const ctx = await cargarContexto(tx, ncId);
  const { nc, afecto } = ctx;

  const elegidas = new Map();
  const origen = Array.isArray(datos.lineas) && datos.lineas.length ? datos.lineas : propuesta.lineas.map((l) => ({ detalleIngresoId: l.detalleIngresoId, cantidad: l.cantidad }));
  origen.forEach((l) => elegidas.set(String(l.detalleIngresoId), num(l.cantidad)));
  const lineas = [];
  for (const l of propuesta.lineas) {
    const cantidad = r4(elegidas.get(String(l.detalleIngresoId)) || 0);
    if (!(cantidad > 0)) continue;
    if (cantidad > l.cantidadIngresada + TOLERANCIA) {
      throw new ValidationError(`${l.producto} (salida ${l.ingresoNumero}): no puede ingresar ${cantidad}, solo salieron ${l.cantidadIngresada}.`);
    }
    lineas.push({ ...l, cantidad });
  }
  if (lineas.length === 0) throw new ValidationError("Indique la cantidad a ingresar de al menos una línea: el movimiento no puede quedar en cero.");
  const porProducto = new Map();
  lineas.forEach((l) => porProducto.set(l.productoId, (porProducto.get(l.productoId) || 0) + l.cantidad));
  for (const [productoId, ingresar] of porProducto) {
    const vendido = propuesta.lineas.filter((l) => l.productoId === productoId).reduce((a, l) => a + l.cantidadIngresada, 0);
    const previo = ctx.yaDevueltoPorProducto.get(String(productoId)) || 0;
    if (ingresar + previo > vendido + TOLERANCIA) {
      const nombre = propuesta.lineas.find((l) => l.productoId === productoId).producto;
      throw new ValidationError(`${nombre}: con este ingreso se devolverían ${r4(ingresar + previo)} y la venta solo sacó ${r4(vendido)} (otras notas de crédito ya devolvieron ${r4(previo)}).`);
    }
  }

  const personalResp = await obtenerPersonalResponsable(tx, nc.empresaId);
  const fecha = datos.fecha ? new Date(datos.fecha) : nc.fechaDocumento || new Date();
  const detallesSalida = new Map(ctx.salidas.flatMap((m) => m.detalles.map((d) => [String(d.id), d])));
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
        tipoMovimientoId: TIPO_MOVIMIENTO_INGRESO,
        llevaKardexDestino: true,
        llevaKardexOrigen: false,
        esCustodia: false,
        almacenDestinoId: almacenId,
        codigoMotivoTrasladoSunat: MOTIVO_TRASLADO_DEVOLUCION,
      },
    });
    if (!concepto) {
      throw new ValidationError(
        `No existe el concepto de movimiento "DEVOLUCION DE CLIENTE" para el almacén ${lineasAlmacen[0].almacen}. Créelo en Conceptos de Movimiento de Almacén: tipo INGRESO, almacén destino ${lineasAlmacen[0].almacen}, lleva kardex de destino y motivo de traslado SUNAT 06.`,
      );
    }
    const almacen = await tx.almacen.findUnique({ where: { id: almacenId }, select: { tipoAlmacenId: true, nombre: true } });
    const serie = await tx.serieDoc.findFirst({
      where: { empresaId: nc.empresaId, tipoDocumentoId: TIPO_DOCUMENTO_VALE_INGRESO, tipoAlmacenId: almacen.tipoAlmacenId, activo: true },
      orderBy: { id: "asc" },
    });
    if (!serie) {
      throw new ValidationError(`No hay una serie activa de Vale de Ingreso para el tipo de almacén de "${almacen.nombre}" en esta empresa: créela en Series de Documentos.`);
    }
    const detalles = lineasAlmacen.map((l) => {
      const det = detallesSalida.get(String(l.detalleIngresoId));
      const k = ctx.kardexPorDetalle.get(String(l.detalleIngresoId));
      const proporcion = num(det.cantidad) > 0 ? l.cantidad / num(det.cantidad) : 1;
      return {
        productoId: det.productoId,
        cantidad: l.cantidad,
        peso: r4(num(det.peso) * proporcion),
        // El reingreso conserva las dimensiones del lote del que salió: vuelve al mismo saldo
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
        // Ingresa al MISMO costo con que salió
        costoUnitario: l.costoUnitario,
        cantidadComercial: det.cantidadComercial ? r4(num(det.cantidadComercial) * proporcion) : null,
        costoComercial: det.costoComercial ?? null,
        observaciones: null,
        ubicacionFisicaDestinoId: k.ubicacionFisicaId || null,
        permitirDimensionesNulas: true,
      };
    });
    const resultado = await crearMovimientoAlmacenService.crearMovimientoAlmacenCompleto(
      {
        empresaId: nc.empresaId,
        tipoDocumentoId: TIPO_DOCUMENTO_VALE_INGRESO,
        conceptoMovAlmacenId: concepto.id,
        serieDocId: serie.id,
        fechaDocumento: fecha,
        entidadComercialId: nc.clienteId,
        estadoDocAlmacenId: ESTADO_MOVIMIENTO_PENDIENTE,
        esCustodia: false,
        personalRespAlmacen: personalResp,
        pedidoVentaId: nc.id,
        unidadNegocioId: afecto.unidadNegocioId,
        dirOrigenId: null,
        dirDestinoId: null,
        observaciones: datos.observaciones || `${propuesta.variante === "ANULACION" ? "Ingreso por anulación" : "Devolución de cliente"} - Nota de crédito ${propuesta.numeroNC} sobre ${propuesta.documentoAfecto.numero}`,
      },
      detalles,
      usuarioId,
      tx,
    );
    creados.push({ id: Number(resultado.movimiento.id), numeroDocumento: resultado.movimiento.numeroDocumento, almacen: lineasAlmacen[0].almacen });
  }
  return { accion: "INGRESO", movimientos: creados, mensaje: `Se generó ${creados.length === 1 ? "el ingreso" : "los ingresos"} de almacén ${creados.map((c) => c.numeroDocumento).join(", ")} al costo con que salió la mercadería.` };
};

const generarIngresoAlmacenNC = async (ncId, datos = {}, usuarioId) => {
  try {
    return await prisma.$transaction((tx) => generarIngresoAlmacenNCEnTransaccion(tx, ncId, datos, usuarioId), { timeout: 120000, maxWait: 15000 });
  } catch (err) {
    manejarError(err, "generar el ingreso de almacén de la nota de crédito");
  }
};

const revertirIngresoAlmacenNCEnTransaccion = async (tx, ncId) => {
  const ctx = await cargarContexto(tx, ncId);
  if (ctx.ingresosNC.length === 0) throw new ValidationError("Esta nota de crédito no tiene ingreso de almacén que revertir.");
  for (const mov of ctx.ingresosNC) {
    await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(mov.id, tx);
  }
  return { revertido: true, mensaje: "Se eliminó el ingreso de almacén de la nota de crédito: el stock y el costo volvieron a su valor anterior." };
};

const revertirIngresoAlmacenNC = async (ncId) => {
  try {
    return await prisma.$transaction((tx) => revertirIngresoAlmacenNCEnTransaccion(tx, ncId), { timeout: 120000, maxWait: 15000 });
  } catch (err) {
    manejarError(err, "revertir el ingreso de almacén de la nota de crédito");
  }
};

export { analizarNotaCreditoAlmacenVenta, generarIngresoAlmacenNC, revertirIngresoAlmacenNC, generarIngresoAlmacenNCEnTransaccion, revertirIngresoAlmacenNCEnTransaccion };
export default { analizarNotaCreditoAlmacenVenta, generarIngresoAlmacenNC, revertirIngresoAlmacenNC };
