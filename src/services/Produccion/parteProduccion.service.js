// src/services/Produccion/parteProduccion.service.js
// PARTE DE PRODUCCIÓN DE CONSERVAS. Reúne en un solo documento lo que cuesta producir un lote de producto terminado y genera los movimientos de almacén:
//
//  Líneas del parte (cada una de ORIGEN "STOCK" o "COMPRA", agrupadas en secciones solo para el reporte):
//   - STOCK: lotes del kardex (materia prima, insumos con stock como envases o aceite...) de CUALQUIER almacén o planta. El usuario escribe el COSTO con el que se trabaja en el parte.
//   - COMPRA: líneas de facturas de compra (maquila, ayudín, sal, gasa, etiquetas...). No pasan por el almacén: solo suman al costo. Se consume parte de la línea
//     y el sistema evita cargar dos veces la misma cantidad. Van en soles: una factura en dólares entra al tipo de cambio de su propia fecha.
//
//  Al PROCESAR (en una sola transacción, reversible) se generan:
//   1. Una salida por consumo desde el almacén de CADA lote (materia prima del almacén de materia prima, insumos del almacén de insumos), a los costos del parte.
//   3. Ingreso de los productos terminados (uno o varios), cada uno a su almacén y a su costo unitario. El costo total del parte se reparte entre los productos
//     en proporción a su cantidad en su unidad de medida (si las unidades difieren, por su peso equivalente: cantidad x factor de conversión) o por los
//     porcentajes que escriba el usuario (deben sumar 100). El último producto absorbe el redondeo.
//  Los movimientos llevan la marca parteProduccionId: el kardex valoriza sus salidas al costo del detalle (no al promedio). Los conceptos de movimiento que falten
//  se crean y se informa al usuario. El IGV se muestra aparte y NO es costo (es crédito fiscal).
import prisma from "../../config/prismaClient.js";
import { ValidationError, NotFoundError, ConflictError } from "../../utils/errors.js";
import { TIPO_DOC_ID } from "../../utils/tiposDocumento.constants.js";
import { ESTADO_ORDEN_COMPRA } from "../../utils/estados.constants.js";
import crearMovimientoAlmacenService from "../Almacen/crearMovimientoAlmacen.service.js";
import eliminarMovimientoAlmacenService from "../Almacen/eliminarMovimientoAlmacen.service.js";
import {
  TIPO_MOVIMIENTO,
  TIPO_CONCEPTO,
  TIPO_DOCUMENTO_ALMACEN,
  num,
  r2,
  r4,
  manejarError,
  contextoEmpresa,
  obtenerOCrearConcepto,
  serieDocumento,
  pesoPorFactor,
} from "./transferenciaStock.service.js";

// Secciones del parte (solo agrupan el reporte; la materia prima define el rendimiento). Las secciones de la primera versión se convierten a las nuevas.
const r3 = (v) => Math.round((num(v) + Number.EPSILON) * 1000) / 1000;
const SECCIONES = ["MATERIA_PRIMA", "INSUMO_STOCK", "OTRO_INSUMO", "MAQUILA"];
const SECCION_ANTERIOR = { PESCA: "MATERIA_PRIMA", ACEITE: "INSUMO_STOCK", ENVASE: "INSUMO_STOCK", ETIQUETA: "OTRO_INSUMO", INSUMO: "OTRO_INSUMO", EMPAQUE: "OTRO_INSUMO" };
const normalizarSeccion = (seccion) => SECCION_ANTERIOR[seccion] || seccion;

/**
 * CONTROL DE INSUMOS SIN STOCK (etiquetas, sal, ayudín, gasa, alcohol, sacagrasa, cola sintética...). Cada insumo se registra con su producto, cantidad usada y costo unitario
 * (origen CONSUMO): su costo total es un CONTROL y no suma al costo del parte, porque el costo real es el monto descontado de las facturas de gasto (origen COMPRA, sección
 * Otros insumos). Ambos deben cuadrar: el servidor avisa al guardar y no permite procesar un parte descuadrado.
 */
const TOLERANCIA_CONTROL = 0.05;
const controlInsumosSinStock = (lineas) => {
  const consumo = r2(lineas.filter((l) => l.origen === "CONSUMO").reduce((a, l) => a + num(l.subtotal), 0));
  const facturas = r2(lineas.filter((l) => l.origen === "COMPRA" && l.seccion === "OTRO_INSUMO").reduce((a, l) => a + num(l.subtotal), 0));
  const diferencia = r2(consumo - facturas);
  return { hay: lineas.some((l) => l.origen === "CONSUMO"), consumo, facturas, diferencia, cuadra: Math.abs(diferencia) <= TOLERANCIA_CONTROL };
};
const mensajeControl = (c) =>
  `Los insumos sin stock no cuadran con las facturas de gasto: el consumo (cantidad usada por costo unitario) suma S/ ${c.consumo.toFixed(2)} y lo descontado de las facturas en Otros insumos suma S/ ${c.facturas.toFixed(2)} (diferencia de S/ ${Math.abs(c.diferencia).toFixed(2)}). Ajuste las cantidades o costos del consumo, o el monto descontado de las facturas.`;
const ORIGENES = ["STOCK", "COMPRA", "CONSUMO"];
const ESTADO_MOVIMIENTO_PENDIENTE = 30;
// Estado y calidad de la mercadería cuando el parte no puede heredarlos de un lote (los mismos que usa el ingreso de compras)
const ESTADO_MERCADERIA_DEFECTO = 6;
const ESTADO_CALIDAD_DEFECTO = 10;
const TOLERANCIA = 0.0005;
const LIMITE_LOTES = 300;
const LIMITE_FACTURAS = 400;

const ESTADOS = { BORRADOR: "PARTE PRODUCCION: BORRADOR", PROCESADO: "PARTE PRODUCCION: PROCESADO", ANULADO: "PARTE PRODUCCION: ANULADO" };
const COLOR_ESTADO = { [ESTADOS.BORRADOR]: "warning", [ESTADOS.PROCESADO]: "success", [ESTADOS.ANULADO]: "danger" };
const cacheEstados = new Map();
/** Estado por descripción: si no existe se crea (mismo criterio que préstamos al personal y letras de cambio). */
const estadoPorDescripcion = async (descripcion, db = prisma) => {
  if (cacheEstados.has(descripcion)) return cacheEstados.get(descripcion);
  let estado = await db.estadoMultiFuncion.findFirst({ where: { descripcion } });
  if (!estado) {
    let tipo = await db.tipoProvieneDe.findFirst({ where: { descripcion: "PARTE PRODUCCION" } });
    if (!tipo) tipo = await db.tipoProvieneDe.create({ data: { descripcion: "PARTE PRODUCCION", updatedAt: new Date() } });
    estado = await db.estadoMultiFuncion.create({ data: { descripcion, severityColor: COLOR_ESTADO[descripcion] || "secondary", tipoProvieneDeId: tipo.id, updatedAt: new Date() } });
  }
  cacheEstados.set(descripcion, estado.id);
  return estado.id;
};
const nombreEstado = (descripcion) => String(descripcion || "").replace("PARTE PRODUCCION: ", "");

const mapaNombres = async (db, { productos = [], almacenes = [], entidades = [], personal = [] }) => {
  const [p, a, e, pe] = await Promise.all([
    productos.length ? db.producto.findMany({ where: { id: { in: [...new Set(productos.filter(Boolean).map(BigInt))] } }, select: { id: true, descripcionArmada: true, unidadMedida: { select: { simbolo: true, factorConversion: true } } } }) : [],
    almacenes.length ? db.almacen.findMany({ where: { id: { in: [...new Set(almacenes.filter(Boolean).map(BigInt))] } }, select: { id: true, nombre: true } }) : [],
    entidades.length ? db.entidadComercial.findMany({ where: { id: { in: [...new Set(entidades.filter(Boolean).map(BigInt))] } }, select: { id: true, razonSocial: true, numeroDocumento: true } }) : [],
    personal.length ? db.personal.findMany({ where: { id: { in: [...new Set(personal.filter(Boolean).map(BigInt))] } }, select: { id: true, nombres: true, apellidos: true } }) : [],
  ]);
  return {
    producto: new Map(p.map((x) => [String(x.id), x])),
    almacen: new Map(a.map((x) => [String(x.id), x.nombre])),
    entidad: new Map(e.map((x) => [String(x.id), x])),
    personal: new Map(pe.map((x) => [String(x.id), `${x.apellidos || ""} ${x.nombres || ""}`.trim()])),
  };
};

/** Producto con su unidad de medida y factor de conversión (base del reparto del costo entre productos terminados). */
const infoProductos = async (db, ids) => {
  const unicos = [...new Set(ids.filter(Boolean).map((i) => String(i)))].map(BigInt);
  const filas = unicos.length ? await db.producto.findMany({ where: { id: { in: unicos } }, select: { id: true, descripcionArmada: true, unidadMedidaId: true, unidadMedida: { select: { simbolo: true, factorConversion: true } } } }) : [];
  return new Map(filas.map((f) => [String(f.id), f]));
};

/**
 * Reparte el costo total del parte entre los productos terminados.
 *  - Automático: proporcional a la cantidad de cada producto en su unidad de medida; si las unidades son distintas (cajas con kilos) la base común es el peso
 *    equivalente (cantidad x factor de conversión de la unidad).
 *  - Manual: el usuario escribe el porcentaje de TODOS los productos y deben sumar 100.
 * El último producto absorbe la diferencia de redondeo, de modo que la suma de los costos es exactamente el costo total.
 */
const repartirCostoProductos = (productos, info, costoTotal) => {
  const manual = productos.some((p) => p.porcentajeCosto !== null && p.porcentajeCosto !== undefined && p.porcentajeCosto !== "");
  let porcentajes;
  if (manual) {
    if (!productos.every((p) => p.porcentajeCosto !== null && p.porcentajeCosto !== undefined && p.porcentajeCosto !== "")) {
      throw new ValidationError("Reparto manual del costo: indique el porcentaje de TODOS los productos terminados (o de ninguno, para repartirlo por unidad de medida).");
    }
    porcentajes = productos.map((p) => r4(p.porcentajeCosto));
    const suma = r4(porcentajes.reduce((a, x) => a + x, 0));
    if (Math.abs(suma - 100) > 0.01) throw new ValidationError(`Los porcentajes de costo de los productos terminados suman ${suma} y deben sumar 100.`);
  } else {
    const unidades = new Set(productos.map((p) => String(info.get(String(p.productoId)).unidadMedidaId)));
    const bases = productos.map((p) => {
      const i = info.get(String(p.productoId));
      const base = unidades.size === 1 ? num(p.cantidad) : num(p.cantidad) * num(i.unidadMedida?.factorConversion);
      if (!(base > 0)) throw new ValidationError(`${i.descripcionArmada}: su unidad de medida no tiene factor de conversión, por eso no se puede repartir el costo entre productos de unidades distintas. Escriba los porcentajes de costo a mano.`);
      return base;
    });
    const total = bases.reduce((a, b) => a + b, 0);
    porcentajes = bases.map((b) => r4((b / total) * 100));
    porcentajes[porcentajes.length - 1] = r4(100 - porcentajes.slice(0, -1).reduce((a, x) => a + x, 0));
  }
  let acumulado = 0;
  return productos.map((p, i) => {
    const costo = i === productos.length - 1 ? r2(costoTotal - acumulado) : r2((costoTotal * porcentajes[i]) / 100);
    acumulado = r2(acumulado + costo);
    return { ...p, porcentajeCosto: porcentajes[i], costoTotal: costo, costoUnitario: r4(costo / p.cantidad) };
  });
};

/** Productos terminados de un parte. Un parte anterior al reparto (un solo producto en la cabecera) se presenta como un producto con el 100 % del costo. */
const productosDelParte = async (db, parte) => {
  const filas = await db.parteProduccionProducto.findMany({ where: { parteProduccionId: parte.id }, orderBy: { id: "asc" } });
  if (filas.length) return filas;
  return [{ id: null, productoId: parte.productoTerminadoId, almacenId: parte.almacenProductoTerminadoId, cantidad: parte.cajas, latas: parte.latas, porcentajeCosto: 100, costoTotal: parte.costoTotal, costoUnitario: parte.costoUnitarioCaja }];
};

/** Datos de un producto para el formulario: su unidad de medida y el factor con el que se reparte el costo entre productos de unidades distintas. */
const obtenerProductoInfo = async (id) => {
  try {
    const i = (await infoProductos(prisma, [id])).get(String(id));
    if (!i) throw new NotFoundError("El producto no existe.");
    return { id: Number(i.id), descripcion: i.descripcionArmada, unidadMedidaId: i.unidadMedidaId ? Number(i.unidadMedidaId) : null, unidad: i.unidadMedida?.simbolo || "", factorConversion: num(i.unidadMedida?.factorConversion) };
  } catch (err) {
    manejarError(err, "obtener el producto");
  }
};

// ───────────────────────── Consultas para armar el parte ─────────────────────────

/**
 * Lotes con saldo (cualquier almacén o planta) con su origen: compra, proveedor, guía y costo de ingreso del lote.
 * Filtros: productoId, almacenId, texto (producto, almacén o lote).
 */
const listarLotesStock = async ({ empresaId, productoId, almacenId, centroAlmacenId, texto }) => {
  try {
    const { empresa } = await contextoEmpresa(prisma, empresaId);
    const where = { empresaId: empresa.id, clienteId: empresa.entidadComercialId, esCustodia: false, saldoCantidad: { gt: 0 } };
    if (productoId) where.productoId = BigInt(productoId);
    // Filtro por almacén, por centro de almacén (la planta con todos sus almacenes) o sin filtro (todos los almacenes)
    if (centroAlmacenId) {
      const delCentro = (await prisma.almacen.findMany({ where: { centroAlmacenId: BigInt(centroAlmacenId) }, select: { id: true } })).map((a) => a.id);
      where.almacenId = almacenId ? (delCentro.some((id) => String(id) === String(almacenId)) ? BigInt(almacenId) : { in: [] }) : { in: delCentro };
    } else if (almacenId) where.almacenId = BigInt(almacenId);
    const t = String(texto || "").trim();
    if (t) {
      const [ps, as] = await Promise.all([
        prisma.producto.findMany({ where: { descripcionArmada: { contains: t, mode: "insensitive" } }, select: { id: true }, take: 300 }),
        prisma.almacen.findMany({ where: { nombre: { contains: t, mode: "insensitive" } }, select: { id: true } }),
      ]);
      where.OR = [{ productoId: { in: ps.map((x) => x.id) } }, { almacenId: { in: as.map((x) => x.id) } }, { lote: { contains: t, mode: "insensitive" } }];
    }
    const saldos = await prisma.saldosDetProductoCliente.findMany({ where, orderBy: [{ almacenId: "asc" }, { productoId: "asc" }, { fechaIngreso: "asc" }, { id: "asc" }], take: LIMITE_LOTES });
    const nombres = await mapaNombres(prisma, { productos: saldos.map((s) => s.productoId), almacenes: saldos.map((s) => s.almacenId) });
    const promedios = new Map(
      (await prisma.saldosProductoCliente.findMany({ where: { empresaId: empresa.id, custodia: false, clienteId: empresa.entidadComercialId, productoId: { in: [...new Set(saldos.map((s) => s.productoId))] } }, select: { almacenId: true, productoId: true, costoUnitarioPromedio: true } })).map((c) => [`${c.almacenId}|${c.productoId}`, num(c.costoUnitarioPromedio)]),
    );

    // Origen de cada lote: el último ingreso del kardex con sus mismas características y, si vino de una compra, su proveedor, factura y guía
    const origen = async (s) => {
      const k = await prisma.kardexAlmacen.findFirst({
        where: { empresaId: s.empresaId, almacenId: s.almacenId, productoId: s.productoId, clienteId: s.clienteId, esCustodia: false, esIngresoEgreso: true, lote: s.lote, fechaIngreso: s.fechaIngreso, fechaProduccion: s.fechaProduccion, fechaVencimiento: s.fechaVencimiento, estadoId: s.estadoId, estadoCalidadId: s.estadoCalidadId, numContenedor: s.numContenedor, nroSerie: s.nroSerie, ubicacionFisicaId: s.ubicacionFisicaId },
        orderBy: { id: "desc" },
        select: { ingresoCantCostoUnit: true, movimientoAlmacenId: true },
      });
      if (!k) return {};
      const mov = await prisma.movimientoAlmacen.findUnique({ where: { id: k.movimientoAlmacenId }, select: { numeroDocumento: true, numGuiaSunat: true, ordenCompraId: true, fechaDocumento: true } });
      let compra = null;
      if (mov?.ordenCompraId) compra = await prisma.ordenCompra.findUnique({ where: { id: mov.ordenCompraId }, select: { id: true, numeroDocumentoFinal: true, proveedorId: true, proveedor: { select: { razonSocial: true } } } });
      return {
        costoIngreso: num(k.ingresoCantCostoUnit),
        movimiento: mov?.numeroDocumento || null,
        guia: mov?.numGuiaSunat || null,
        ordenCompraId: compra ? Number(compra.id) : null,
        compra: compra?.numeroDocumentoFinal || null,
        proveedorId: compra ? Number(compra.proveedorId) : null,
        proveedor: compra?.proveedor?.razonSocial || null,
      };
    };
    const filas = [];
    for (let i = 0; i < saldos.length; i += 20) {
      const trozo = saldos.slice(i, i + 20);
      const origenes = await Promise.all(trozo.map(origen));
      trozo.forEach((s, j) => {
        const producto = nombres.producto.get(String(s.productoId));
        filas.push({
          saldoId: Number(s.id),
          almacenId: Number(s.almacenId),
          almacen: nombres.almacen.get(String(s.almacenId)),
          productoId: Number(s.productoId),
          producto: producto?.descripcionArmada,
          unidad: producto?.unidadMedida?.simbolo || "",
          lote: s.lote || "",
          fechaIngreso: s.fechaIngreso,
          saldoCantidad: num(s.saldoCantidad),
          saldoPeso: num(s.saldoPeso),
          costoPromedio: promedios.get(`${s.almacenId}|${s.productoId}`) ?? 0,
          ...origenes[j],
        });
      });
    }
    return { lotes: filas, limitado: saldos.length >= LIMITE_LOTES };
  } catch (err) {
    manejarError(err, "listar los lotes en stock");
  }
};

/**
 * Líneas de facturas de compra disponibles para cargar al parte (maquila, gastos). Importes en soles, al tipo de cambio de la propia factura. Muestra lo que ya
 * se cargó a otros partes para no cargarlo dos veces. excluirParteId: el parte que se está editando (sus propias líneas no cuentan como consumidas).
 */
const listarFacturasCompra = async ({ empresaId, texto, desde, hasta, excluirParteId }) => {
  try {
    const t = String(texto || "").trim();
    const fin = hasta ? new Date(hasta) : new Date();
    const inicio = desde ? new Date(desde) : new Date(fin.getTime() - 90 * 24 * 3600 * 1000);
    const where = {
      empresaId: BigInt(empresaId),
      estadoId: ESTADO_ORDEN_COMPRA.FACTURADA,
      fechaDocumento: { gte: inicio, lte: fin },
      NOT: [{ tipoDocumentoFinalId: TIPO_DOC_ID.NOTA_CREDITO }, { tipoDocumentoFinalId: TIPO_DOC_ID.NOTA_DEBITO }],
    };
    if (t) {
      where.OR = [
        { numeroDocumentoFinal: { contains: t, mode: "insensitive" } },
        { proveedor: { razonSocial: { contains: t, mode: "insensitive" } } },
        { detalles: { some: { producto: { descripcionArmada: { contains: t, mode: "insensitive" } } } } },
      ];
    }
    const ocs = await prisma.ordenCompra.findMany({
      where,
      orderBy: { fechaDocumento: "desc" },
      take: LIMITE_FACTURAS,
      select: {
        id: true, numeroDocumentoFinal: true, fechaDocumento: true, subtotal: true, totalIGV: true, tipoCambio: true,
        moneda: { select: { codigoSunat: true, simbolo: true } },
        proveedor: { select: { id: true, razonSocial: true } },
        detalles: { select: { id: true, cantidad: true, precioUnitario: true, subtotal: true, producto: { select: { id: true, descripcionArmada: true, unidadMedida: { select: { simbolo: true } } } } } },
      },
    });
    const idsDetalle = ocs.flatMap((o) => o.detalles.map((d) => d.id));
    const consumidos = idsDetalle.length
      ? await prisma.detalleParteProduccion.groupBy({
          by: ["detalleOrdenCompraId"],
          where: { detalleOrdenCompraId: { in: idsDetalle }, parteProduccion: { estadoId: { not: await estadoPorDescripcion(ESTADOS.ANULADO) }, ...(excluirParteId ? { id: { not: BigInt(excluirParteId) } } : {}) } },
          _sum: { subtotal: true },
        })
      : [];
    const yaCargado = new Map(consumidos.map((c) => [String(c.detalleOrdenCompraId), num(c._sum.subtotal)]));
    const conIngreso = new Set(
      (await prisma.movimientoAlmacen.findMany({ where: { ordenCompraId: { in: ocs.map((o) => o.id) }, conceptoMovAlmacen: { tipoMovimientoId: TIPO_MOVIMIENTO.INGRESO } }, select: { ordenCompraId: true } })).map((m) => String(m.ordenCompraId)),
    );
    const filas = [];
    for (const oc of ocs) {
      const enSoles = !oc.moneda || oc.moneda.codigoSunat === "PEN";
      const tc = enSoles ? 1 : num(oc.tipoCambio);
      const razonIgv = num(oc.subtotal) > 0 ? num(oc.totalIGV) / num(oc.subtotal) : 0;
      for (const d of oc.detalles) {
        const cargado = yaCargado.get(String(d.id)) || 0;
        const montoLinea = r2(num(d.subtotal) * tc);
        filas.push({
          detalleOrdenCompraId: Number(d.id),
          ordenCompraId: Number(oc.id),
          factura: oc.numeroDocumentoFinal,
          fecha: oc.fechaDocumento,
          proveedorId: Number(oc.proveedor.id),
          proveedor: oc.proveedor.razonSocial,
          productoId: Number(d.producto.id),
          producto: d.producto.descripcionArmada,
          unidad: d.producto.unidadMedida?.simbolo || "",
          cantidad: num(d.cantidad),
          // Las facturas de gasto se descuentan por MONTO (S/ sin IGV), no por cantidad: es un monto global que se reparte entre partes
          montoLinea,
          montoCargado: r2(cargado),
          montoDisponible: Math.max(0, r2(montoLinea - cargado)),
          moneda: oc.moneda?.simbolo,
          tipoCambio: enSoles ? null : tc,
          precioUnitario: r4(num(d.precioUnitario) * tc),
          razonIgv: r4(razonIgv),
          tieneIngresoAlmacen: conIngreso.has(String(oc.id)),
        });
      }
    }
    return { facturas: filas, limitado: ocs.length >= LIMITE_FACTURAS, desde: inicio, hasta: fin };
  } catch (err) {
    manejarError(err, "listar las facturas de compra");
  }
};

// ───────────────────────── CRUD del parte ─────────────────────────

const incluirDetalle = { detalles: { orderBy: { id: "asc" } }, productos: { orderBy: { id: "asc" } } };

const armarParte = async (parte) => {
  const nombres = await mapaNombres(prisma, {
    productos: [parte.productoTerminadoId, ...parte.detalles.map((d) => d.productoId), ...(parte.productos || []).map((x) => x.productoId)],
    almacenes: [parte.almacenProcesoId, parte.almacenProductoTerminadoId, ...parte.detalles.map((d) => d.almacenOrigenId), ...(parte.productos || []).map((x) => x.almacenId)],
    entidades: parte.detalles.map((d) => d.proveedorId),
    personal: [parte.responsableId],
  });
  const empresa = await prisma.empresa.findUnique({ where: { id: parte.empresaId }, select: { razonSocial: true, ruc: true } });
  const estado = await prisma.estadoMultiFuncion.findUnique({ where: { id: parte.estadoId }, select: { descripcion: true } });
  const movimientos = await prisma.movimientoAlmacen.findMany({ where: { parteProduccionId: parte.id }, orderBy: { id: "asc" }, select: { id: true, numeroDocumento: true, conceptoMovAlmacen: { select: { tipoMovimientoId: true } } } });
  const orden = await prisma.ordenCompra.findMany({ where: { id: { in: parte.detalles.map((d) => d.ordenCompraId).filter(Boolean) } }, select: { id: true, numeroDocumentoFinal: true } });
  const facturaPorOC = new Map(orden.map((o) => [String(o.id), o.numeroDocumentoFinal]));
  const PT = nombres.producto.get(String(parte.productoTerminadoId));
  const filasProducto = parte.productos?.length ? parte.productos : [{ id: null, productoId: parte.productoTerminadoId, almacenId: parte.almacenProductoTerminadoId, cantidad: parte.cajas, latas: parte.latas, porcentajeCosto: 100, costoTotal: parte.costoTotal, costoUnitario: parte.costoUnitarioCaja }];
  const productosArmados = filasProducto.map((x) => ({
    id: x.id ? Number(x.id) : null,
    productoId: Number(x.productoId),
    producto: nombres.producto.get(String(x.productoId))?.descripcionArmada,
    unidad: nombres.producto.get(String(x.productoId))?.unidadMedida?.simbolo || "",
    almacenId: Number(x.almacenId),
    almacen: nombres.almacen.get(String(x.almacenId)),
    cantidad: num(x.cantidad),
    latas: x.latas === null ? null : num(x.latas),
    porcentajeCosto: num(x.porcentajeCosto),
    costoTotal: num(x.costoTotal),
    costoUnitario: num(x.costoUnitario),
  }));
  return {
    id: Number(parte.id),
    empresaId: Number(parte.empresaId),
    empresa: empresa?.razonSocial,
    empresaRuc: empresa?.ruc,
    numeroParte: parte.numeroParte,
    fechaParte: parte.fechaParte,
    etiqueta: parte.etiqueta,
    almacenProcesoId: Number(parte.almacenProcesoId),
    almacenProceso: nombres.almacen.get(String(parte.almacenProcesoId)),
    almacenProductoTerminadoId: Number(parte.almacenProductoTerminadoId),
    almacenProductoTerminado: nombres.almacen.get(String(parte.almacenProductoTerminadoId)),
    productoTerminadoId: Number(parte.productoTerminadoId),
    productoTerminado: PT?.descripcionArmada,
    unidadProductoTerminado: PT?.unidadMedida?.simbolo || "",
    productos: productosArmados,
    cajas: num(parte.cajas),
    latas: parte.latas === null ? null : num(parte.latas),
    pesoMateriaPrimaKg: num(parte.pesoMateriaPrimaKg),
    rendimiento: parte.rendimiento === null ? null : num(parte.rendimiento),
    costoTotal: num(parte.costoTotal),
    costoUnitarioCaja: num(parte.costoUnitarioCaja),
    estadoId: Number(parte.estadoId),
    estado: nombreEstado(estado?.descripcion),
    observaciones: parte.observaciones,
    responsableId: parte.responsableId ? Number(parte.responsableId) : null,
    responsable: parte.responsableId ? nombres.personal.get(String(parte.responsableId)) : null,
    movimientos: movimientos.map((m) => ({ id: Number(m.id), numeroDocumento: m.numeroDocumento, tipo: Number(m.conceptoMovAlmacen.tipoMovimientoId) === TIPO_MOVIMIENTO.TRANSFERENCIA ? "TRANSFERENCIA" : Number(m.conceptoMovAlmacen.tipoMovimientoId) === TIPO_MOVIMIENTO.SALIDA ? "SALIDA" : "INGRESO" })),
    detalles: parte.detalles.map((d) => ({
      id: Number(d.id),
      seccion: normalizarSeccion(d.seccion),
      origen: d.origen,
      productoId: d.productoId ? Number(d.productoId) : null,
      producto: d.productoId ? nombres.producto.get(String(d.productoId))?.descripcionArmada : d.descripcion,
      unidad: d.productoId ? nombres.producto.get(String(d.productoId))?.unidadMedida?.simbolo || "" : "",
      descripcion: d.descripcion,
      proveedorId: d.proveedorId ? Number(d.proveedorId) : null,
      proveedor: d.proveedorId ? nombres.entidad.get(String(d.proveedorId))?.razonSocial : null,
      almacenOrigenId: d.almacenOrigenId ? Number(d.almacenOrigenId) : null,
      almacenOrigen: d.almacenOrigenId ? nombres.almacen.get(String(d.almacenOrigenId)) : null,
      saldoDetProductoClienteId: d.saldoDetProductoClienteId ? Number(d.saldoDetProductoClienteId) : null,
      guiaIngresoPlanta: d.guiaIngresoPlanta,
      guiaFactura: d.guiaFactura,
      fechaIngresoPlanta: d.fechaIngresoPlanta,
      cubetas: d.cubetas === null ? null : num(d.cubetas),
      kgPorCubeta: d.kgPorCubeta === null ? null : num(d.kgPorCubeta),
      ordenCompraId: d.ordenCompraId ? Number(d.ordenCompraId) : null,
      factura: d.ordenCompraId ? facturaPorOC.get(String(d.ordenCompraId)) : null,
      detalleOrdenCompraId: d.detalleOrdenCompraId ? Number(d.detalleOrdenCompraId) : null,
      cantidad: num(d.cantidad),
      pesoKg: d.pesoKg === null ? null : num(d.pesoKg),
      mermaMaquina: d.mermaMaquina === null || d.mermaMaquina === undefined ? null : num(d.mermaMaquina),
      mermaCierre: d.mermaCierre === null || d.mermaCierre === undefined ? null : num(d.mermaCierre),
      abolladasFabrica: d.abolladasFabrica === null || d.abolladasFabrica === undefined ? null : num(d.abolladasFabrica),
      produccionBuena: d.produccionBuena === null || d.produccionBuena === undefined ? null : num(d.produccionBuena),
      unidadesPorEmpaque: d.unidadesPorEmpaque === null || d.unidadesPorEmpaque === undefined ? null : num(d.unidadesPorEmpaque),
      precioUnitario: num(d.precioUnitario),
      costoKardexReferencia: d.costoKardexReferencia === null ? null : num(d.costoKardexReferencia),
      subtotal: num(d.subtotal),
      igv: num(d.igv),
      total: num(d.total),
    })),
  };
};

const obtener = async (id) => {
  try {
    const parte = await prisma.parteProduccion.findUnique({ where: { id: BigInt(id) }, include: incluirDetalle });
    if (!parte) throw new NotFoundError("El parte de producción no existe.");
    return await armarParte(parte);
  } catch (err) {
    manejarError(err, "obtener el parte de producción");
  }
};

const listar = async ({ empresaId, desde, hasta }) => {
  try {
    if (!empresaId) return [];
    const where = { empresaId: BigInt(empresaId) };
    if (desde || hasta) where.fechaParte = { ...(desde ? { gte: new Date(desde) } : {}), ...(hasta ? { lte: new Date(hasta) } : {}) };
    const partes = await prisma.parteProduccion.findMany({ where, orderBy: [{ fechaParte: "desc" }, { id: "desc" }], take: 500, include: { productos: { orderBy: { id: "asc" } } } });
    const nombres = await mapaNombres(prisma, { productos: [...partes.map((p) => p.productoTerminadoId), ...partes.flatMap((p) => p.productos.map((x) => x.productoId))], almacenes: partes.map((p) => p.almacenProcesoId) });
    const estados = new Map((await prisma.estadoMultiFuncion.findMany({ where: { id: { in: [...new Set(partes.map((p) => p.estadoId))] } }, select: { id: true, descripcion: true, severityColor: true } })).map((e) => [String(e.id), e]));
    return partes.map((p) => ({
      id: Number(p.id),
      numeroParte: p.numeroParte,
      fechaParte: p.fechaParte,
      etiqueta: p.etiqueta,
      almacenProceso: nombres.almacen.get(String(p.almacenProcesoId)),
      productoTerminado: p.productos.length > 1 ? `${nombres.producto.get(String(p.productos[0].productoId))?.descripcionArmada} (+${p.productos.length - 1} más)` : nombres.producto.get(String(p.productoTerminadoId))?.descripcionArmada,
      cajas: num(p.cajas),
      rendimiento: p.rendimiento === null ? null : num(p.rendimiento),
      costoTotal: num(p.costoTotal),
      costoUnitarioCaja: num(p.costoUnitarioCaja),
      estado: nombreEstado(estados.get(String(p.estadoId))?.descripcion),
      severidad: estados.get(String(p.estadoId))?.severityColor || "secondary",
    }));
  } catch (err) {
    manejarError(err, "listar los partes de producción");
  }
};

/** Valida las líneas y calcula importes y totales en el servidor (el frontend solo muestra). */
const prepararLineas = async (tx, { empresa, datos, parteIdActual }) => {
  const lineasEntrada = Array.isArray(datos.detalles) ? datos.detalles : [];
  if (lineasEntrada.length === 0) throw new ValidationError("Agregue al menos una línea al parte: lotes del stock o facturas de compra.");
  const idsSaldo = lineasEntrada.filter((l) => l.origen === "STOCK").map((l) => BigInt(l.saldoDetProductoClienteId || 0));
  const saldos = new Map((await tx.saldosDetProductoCliente.findMany({ where: { id: { in: idsSaldo } } })).map((s) => [String(s.id), s]));
  const idsDetOC = lineasEntrada.filter((l) => l.origen === "COMPRA").map((l) => BigInt(l.detalleOrdenCompraId || 0));
  const detallesOC = new Map(
    (await tx.detalleOrdenCompra.findMany({ where: { id: { in: idsDetOC } }, include: { ordenCompra: { select: { id: true, empresaId: true, numeroDocumentoFinal: true, proveedorId: true, subtotal: true, totalIGV: true, tipoCambio: true, moneda: { select: { codigoSunat: true } } } } } })).map((d) => [String(d.id), d]),
  );
  const yaCargado = new Map(
    (await tx.detalleParteProduccion.groupBy({
      by: ["detalleOrdenCompraId"],
      where: { detalleOrdenCompraId: { in: idsDetOC }, parteProduccion: { estadoId: { not: await estadoPorDescripcion(ESTADOS.ANULADO, tx) }, ...(parteIdActual ? { id: { not: BigInt(parteIdActual) } } : {}) } },
      _sum: { subtotal: true },
    })).map((c) => [String(c.detalleOrdenCompraId), num(c._sum.subtotal)]),
  );
  const consumoPorCompra = new Map();
  const productosConsumo = new Map(
    (await tx.producto.findMany({ where: { id: { in: lineasEntrada.filter((l) => l.origen === "CONSUMO").map((l) => BigInt(l.productoId || 0)) } }, select: { id: true, descripcionArmada: true } })).map((x) => [String(x.id), x]),
  );

  return lineasEntrada.map((l, i) => {
    const etiqueta = `Línea ${i + 1}`;
    // Los insumos sin stock siempre van en Otros insumos
    const seccion = l.origen === "CONSUMO" ? "OTRO_INSUMO" : normalizarSeccion(l.seccion);
    if (!SECCIONES.includes(seccion)) throw new ValidationError(`${etiqueta}: la sección "${l.seccion}" no es válida (use materia prima, insumos con stock, otros insumos o servicio de maquila).`);
    if (!ORIGENES.includes(l.origen)) throw new ValidationError(`${etiqueta}: el origen debe ser STOCK, COMPRA o CONSUMO.`);
    // Línea de FACTURA: es un monto global a descontar (S/ sin IGV), no se pide cantidad (queda en 1 y el precio es el monto). Línea de STOCK: cantidad x costo unitario.
    const esCompra = l.origen === "COMPRA";
    const monto = esCompra ? r2(l.monto ?? num(l.cantidad) * num(l.precioUnitario)) : null;
    if (esCompra && !(monto > 0)) throw new ValidationError(`${etiqueta} (${seccion}): indique el monto a descontar de la factura.`);
    // Control de envases (solo insumos con stock): el total utilizado es la suma de merma por máquina, merma por cierre, abolladas de fábrica y producción buena (en unidades,
    // p. ej. latas). La cantidad del kardex es ese total entre las unidades por caja. Todo el total utilizado, mermas incluidas, es costo del producto.
    const NOMBRE_CONTROL = { mermaMaquina: "la merma por máquina", mermaCierre: "la merma por cierre", abolladasFabrica: "las abolladas de fábrica", produccionBuena: "la producción (buenas)" };
    const vacio = (v) => v === null || v === undefined || v === "";
    const hayControl = l.origen === "STOCK" && seccion === "INSUMO_STOCK" && Object.keys(NOMBRE_CONTROL).some((c) => !vacio(l[c]));
    let control = {};
    let cantidadControl = null;
    if (hayControl) {
      let total = 0;
      for (const c of Object.keys(NOMBRE_CONTROL)) {
        const v = vacio(l[c]) ? 0 : num(l[c]);
        if (v < 0) throw new ValidationError(`${etiqueta} (${seccion}): ${NOMBRE_CONTROL[c]} no puede ser negativa.`);
        control[c] = vacio(l[c]) ? null : r3(v);
        total += v;
      }
      if (!(total > 0)) throw new ValidationError(`${etiqueta} (${seccion}): el total utilizado de envases es 0; escriba al menos la producción (buenas).`);
      if (!(num(l.unidadesPorEmpaque) > 0)) throw new ValidationError(`${etiqueta} (${seccion}): indique las unidades por caja (por ejemplo 48 latas por caja) para convertir el total utilizado en la cantidad del kardex.`);
      control.unidadesPorEmpaque = r3(l.unidadesPorEmpaque);
      cantidadControl = r3(total / num(l.unidadesPorEmpaque));
    }
    const cantidad = esCompra ? 1 : cantidadControl ?? r4(l.cantidad);
    if (!(cantidad > 0)) throw new ValidationError(`${etiqueta} (${seccion}): indique la cantidad.`);
    const precio = esCompra ? monto : r4(l.precioUnitario);
    if (!esCompra && (!(precio >= 0) || l.precioUnitario === "" || l.precioUnitario === null || l.precioUnitario === undefined)) throw new ValidationError(`${etiqueta} (${seccion}): indique el costo unitario con el que se trabaja en el parte.`);
    const base = { ...control, seccion, origen: l.origen, cantidad, precioUnitario: precio, pesoKg: l.pesoKg === null || l.pesoKg === undefined || l.pesoKg === "" ? null : r4(l.pesoKg), guiaIngresoPlanta: l.guiaIngresoPlanta || null, guiaFactura: l.guiaFactura || null, fechaIngresoPlanta: l.fechaIngresoPlanta ? new Date(l.fechaIngresoPlanta) : null, cubetas: l.cubetas ?? null, kgPorCubeta: l.kgPorCubeta ?? null, descripcion: l.descripcion || null };
    const subtotal = r2(cantidad * precio);
    if (l.origen === "STOCK") {
      const s = saldos.get(String(l.saldoDetProductoClienteId));
      if (!s) throw new ValidationError(`${etiqueta} (${seccion}): el lote elegido ya no existe. Vuelva a seleccionarlo.`);
      if (String(s.empresaId) !== String(empresa.id)) throw new ValidationError(`${etiqueta}: el lote no pertenece a la empresa del parte.`);
      return { ...base, productoId: s.productoId, almacenOrigenId: s.almacenId, saldoDetProductoClienteId: s.id, proveedorId: l.proveedorId ? BigInt(l.proveedorId) : null, costoKardexReferencia: l.costoKardexReferencia === null || l.costoKardexReferencia === undefined ? null : r4(l.costoKardexReferencia), subtotal, igv: 0, total: subtotal };
    }
    if (l.origen === "CONSUMO") {
      const prod = productosConsumo.get(String(l.productoId));
      if (!prod) throw new ValidationError(`${etiqueta} (${seccion}): seleccione el insumo (producto) que se consumió.`);
      return { ...base, productoId: prod.id, almacenOrigenId: null, saldoDetProductoClienteId: null, ordenCompraId: null, detalleOrdenCompraId: null, proveedorId: null, costoKardexReferencia: null, subtotal, igv: 0, total: subtotal };
    }
    const d = detallesOC.get(String(l.detalleOrdenCompraId));
    if (!d) throw new ValidationError(`${etiqueta} (${seccion}): la línea de la factura ya no existe. Vuelva a seleccionarla.`);
    if (String(d.ordenCompra.empresaId) !== String(empresa.id)) throw new ValidationError(`${etiqueta}: la factura ${d.ordenCompra.numeroDocumentoFinal} no pertenece a la empresa del parte.`);
    // La factura está en soles (o en su moneda convertida al tipo de cambio de su propia fecha): se compara el monto con lo que queda de la línea
    const tc = !d.ordenCompra.moneda || d.ordenCompra.moneda.codigoSunat === "PEN" ? 1 : num(d.ordenCompra.tipoCambio);
    const montoLinea = r2(num(d.subtotal) * tc);
    const usado = r2((consumoPorCompra.get(String(d.id)) || 0) + monto);
    consumoPorCompra.set(String(d.id), usado);
    const cargado = yaCargado.get(String(d.id)) || 0;
    const disponible = r2(montoLinea - cargado);
    if (usado > disponible + 0.01) {
      throw new ValidationError(`${etiqueta}: de la factura ${d.ordenCompra.numeroDocumentoFinal} solo quedan S/ ${disponible.toFixed(2)} por descontar (la línea es de S/ ${montoLinea.toFixed(2)} y ya se descontaron S/ ${r2(cargado).toFixed(2)} en otros partes) y usted indicó S/ ${usado.toFixed(2)}.`);
    }
    const razonIgv = num(d.ordenCompra.subtotal) > 0 ? num(d.ordenCompra.totalIGV) / num(d.ordenCompra.subtotal) : 0;
    const igv = r2(subtotal * razonIgv);
    return { ...base, productoId: d.productoId, ordenCompraId: d.ordenCompraId, detalleOrdenCompraId: d.id, proveedorId: d.ordenCompra.proveedorId, almacenOrigenId: null, saldoDetProductoClienteId: null, costoKardexReferencia: null, subtotal, igv, total: r2(subtotal + igv) };
  });
};

const guardar = async (datos, usuarioId) => {
  try {
    return await prisma.$transaction(
      async (tx) => {
        const { empresa } = await contextoEmpresa(tx, datos.empresaId);
        const id = datos.id ? BigInt(datos.id) : null;
        const borrador = await estadoPorDescripcion(ESTADOS.BORRADOR, tx);
        if (id) {
          const actual = await tx.parteProduccion.findUnique({ where: { id }, select: { estadoId: true, empresaId: true } });
          if (!actual) throw new NotFoundError("El parte de producción no existe.");
          if (String(actual.empresaId) !== String(empresa.id)) throw new ValidationError("El parte no pertenece a esa empresa.");
          if (actual.estadoId !== borrador) throw new ConflictError("Solo se puede editar un parte en BORRADOR. Si está procesado, revierta primero sus movimientos de almacén.");
        }
        if (!datos.fechaParte) throw new ValidationError("La fecha del parte es obligatoria.");
        if (!datos.almacenProcesoId) throw new ValidationError("Seleccione el almacén de proceso de la planta.");
        // Productos terminados: uno o varios. Un parte enviado con los campos antiguos (un solo producto) sigue funcionando
        const productosEntrada = Array.isArray(datos.productos) && datos.productos.length ? datos.productos : datos.productoTerminadoId ? [{ productoId: datos.productoTerminadoId, almacenId: datos.almacenProductoTerminadoId, cantidad: datos.cajas, latas: datos.latas }] : [];
        if (productosEntrada.length === 0) throw new ValidationError("Agregue al menos un producto terminado con su cantidad y el almacén donde ingresa.");
        const info = await infoProductos(tx, productosEntrada.map((p) => p.productoId));
        const vistos = new Set();
        const productos = productosEntrada.map((p, i) => {
          const etiqueta = `Producto terminado ${i + 1}`;
          if (!p.productoId || !info.has(String(p.productoId))) throw new ValidationError(`${etiqueta}: seleccione el producto.`);
          const nombre = info.get(String(p.productoId)).descripcionArmada;
          if (!p.almacenId) throw new ValidationError(`${etiqueta} (${nombre}): seleccione el almacén donde ingresa.`);
          const cantidad = r4(p.cantidad);
          if (!(cantidad > 0)) throw new ValidationError(`${etiqueta} (${nombre}): indique la cantidad producida.`);
          const clave = `${p.productoId}|${p.almacenId}`;
          if (vistos.has(clave)) throw new ValidationError(`${etiqueta} (${nombre}): está repetido para el mismo almacén; sume sus cantidades en una sola fila.`);
          vistos.add(clave);
          return { productoId: BigInt(p.productoId), almacenId: BigInt(p.almacenId), cantidad, latas: p.latas === null || p.latas === undefined || p.latas === "" ? null : r4(p.latas), porcentajeCosto: p.porcentajeCosto };
        });
        // Con varios productos, el rendimiento y el costo por unidad de la cabecera usan la suma de las cantidades de todos (criterio del usuario)
        const cajas = r4(productos.reduce((a, p) => a + p.cantidad, 0));

        const lineas = await prepararLineas(tx, { empresa, datos, parteIdActual: id });
        // El consumo de insumos sin stock es solo control: el costo del parte son los consumos del stock y las facturas descontadas
        const costoTotal = r2(lineas.filter((l) => l.origen !== "CONSUMO").reduce((a, l) => a + l.subtotal, 0));
        const control = controlInsumosSinStock(lineas);
        const avisos = control.hay && !control.cuadra ? [mensajeControl(control)] : [];
        // Los kilos de la sección MATERIA PRIMA definen el rendimiento (unidades producidas por tonelada)
        const pesoKg = r4(lineas.filter((l) => l.seccion === "MATERIA_PRIMA").reduce((a, l) => a + (l.pesoKg ?? l.cantidad), 0));
        const rendimiento = pesoKg > 0 ? r2(cajas / (pesoKg / 1000)) : null;
        const repartidos = repartirCostoProductos(productos, info, costoTotal);
        const cabecera = {
          fechaParte: new Date(datos.fechaParte),
          etiqueta: datos.etiqueta ? String(datos.etiqueta).trim().slice(0, 100) : null,
          almacenProcesoId: BigInt(datos.almacenProcesoId),
          // La cabecera conserva el primer producto (compatibilidad con los partes anteriores); el detalle completo está en ParteProduccionProducto
          almacenProductoTerminadoId: productos[0].almacenId,
          productoTerminadoId: productos[0].productoId,
          cajas,
          latas: productos.some((p) => p.latas !== null) ? r4(productos.reduce((a, p) => a + num(p.latas), 0)) : null,
          pesoMateriaPrimaKg: pesoKg,
          rendimiento,
          costoTotal,
          costoUnitarioCaja: r4(costoTotal / cajas),
          observaciones: datos.observaciones || null,
          responsableId: datos.responsableId ? BigInt(datos.responsableId) : null,
        };
        const detallesCrear = lineas.map((l) => ({ ...l }));
        const productosCrear = repartidos.map((x) => ({ productoId: x.productoId, almacenId: x.almacenId, cantidad: x.cantidad, latas: x.latas, porcentajeCosto: x.porcentajeCosto, costoTotal: x.costoTotal, costoUnitario: x.costoUnitario }));
        if (id) {
          await tx.detalleParteProduccion.deleteMany({ where: { parteProduccionId: id } });
          await tx.parteProduccionProducto.deleteMany({ where: { parteProduccionId: id } });
          await tx.parteProduccion.update({ where: { id }, data: { ...cabecera, actualizadoPor: usuarioId ? BigInt(usuarioId) : null, detalles: { create: detallesCrear }, productos: { create: productosCrear } } });
          return { id: Number(id), avisos, controlInsumos: control };
        }
        const anio = new Date(datos.fechaParte).getUTCFullYear();
        const previos = await tx.parteProduccion.findMany({ where: { empresaId: empresa.id, numeroParte: { endsWith: `/${anio}` } }, select: { numeroParte: true } });
        const siguiente = previos.reduce((m, p) => Math.max(m, Number(String(p.numeroParte).split("/")[0]) || 0), 0) + 1;
        const creado = await tx.parteProduccion.create({
          data: { ...cabecera, empresaId: empresa.id, numeroParte: `${String(siguiente).padStart(3, "0")}/${anio}`, estadoId: borrador, creadoPor: usuarioId ? BigInt(usuarioId) : null, detalles: { create: detallesCrear }, productos: { create: productosCrear } },
        });
        return { id: Number(creado.id), numeroParte: creado.numeroParte, avisos, controlInsumos: control };
      },
      { timeout: 60000, maxWait: 10000 },
    );
  } catch (err) {
    manejarError(err, "guardar el parte de producción");
  }
};

const eliminar = async (id) => {
  try {
    const parte = await prisma.parteProduccion.findUnique({ where: { id: BigInt(id) }, select: { estadoId: true, numeroParte: true } });
    if (!parte) throw new NotFoundError("El parte de producción no existe.");
    if (parte.estadoId !== (await estadoPorDescripcion(ESTADOS.BORRADOR))) throw new ConflictError(`El parte ${parte.numeroParte} está procesado: revierta primero sus movimientos de almacén.`);
    await prisma.parteProduccion.delete({ where: { id: BigInt(id) } });
    return { eliminado: true };
  } catch (err) {
    manejarError(err, "eliminar el parte de producción");
  }
};

// ───────────────────────── Procesar y revertir ─────────────────────────

const procesar = async (id, usuarioId) => {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "ParteProduccion" WHERE id = ${BigInt(id)} FOR UPDATE`;
        const parte = await tx.parteProduccion.findUnique({ where: { id: BigInt(id) }, include: incluirDetalle });
        if (!parte) throw new NotFoundError("El parte de producción no existe.");
        if (parte.estadoId !== (await estadoPorDescripcion(ESTADOS.BORRADOR, tx))) throw new ConflictError(`El parte ${parte.numeroParte} ya fue procesado.`);
        const { empresa, personalRespAlmacen } = await contextoEmpresa(tx, parte.empresaId);
        const avisos = [];
        const conceptosCreados = [];
        const lineasStock = parte.detalles.filter((d) => d.origen === "STOCK");
        const controlProceso = controlInsumosSinStock(parte.detalles.map((d) => ({ origen: d.origen, seccion: normalizarSeccion(d.seccion), subtotal: num(d.subtotal) })));
        if (controlProceso.hay && !controlProceso.cuadra) throw new ValidationError(mensajeControl(controlProceso));
        if (lineasStock.length === 0) throw new ValidationError("El parte no tiene lotes de stock que consumir: agregue la materia prima y los insumos del kardex.");

        // 1) Salida por consumo DESDE EL ALMACÉN DE CADA LOTE, al costo escrito en el parte: la materia prima sale del almacén de materia prima y cada insumo del almacén de
        //    insumos. No se mezclan tipos de mercadería ni se transfiere a un almacén común. Un movimiento de salida por almacén de origen.
        const saldos = new Map((await tx.saldosDetProductoCliente.findMany({ where: { id: { in: lineasStock.map((d) => d.saldoDetProductoClienteId) } } })).map((x) => [String(x.id), x]));
        const producto = new Map((await tx.producto.findMany({ where: { id: { in: [...new Set(lineasStock.map((d) => d.productoId))] } }, select: { id: true, descripcionArmada: true, unidadMedida: { select: { factorConversion: true } } } })).map((x) => [String(x.id), x]));
        const nombresAlmacen = await mapaNombres(tx, { almacenes: [...new Set([...saldos.values()].map((x) => x.almacenId))] });
        for (const d of lineasStock) {
          const s = saldos.get(String(d.saldoDetProductoClienteId));
          const nombreProducto = producto.get(String(d.productoId))?.descripcionArmada;
          if (!s) throw new ValidationError(`${nombreProducto}: el lote elegido ya no existe. Abra el parte y vuelva a seleccionarlo.`);
          if (String(s.empresaId) !== String(empresa.id) || s.esCustodia || String(s.clienteId) !== String(empresa.entidadComercialId)) {
            throw new ValidationError(`${nombreProducto}: el lote no es mercadería propia de ${empresa.razonSocial}; el parte solo consume stock propio.`);
          }
          if (num(d.cantidad) > num(s.saldoCantidad) + TOLERANCIA) {
            throw new ValidationError(`${nombreProducto} (${nombresAlmacen.almacen.get(String(s.almacenId))}, lote "${s.lote || "-"}"): solo hay ${num(s.saldoCantidad)} y el parte consume ${num(d.cantidad)}.`);
          }
        }
        const porOrigen = new Map();
        lineasStock.forEach((d) => {
          const k = String(saldos.get(String(d.saldoDetProductoClienteId)).almacenId);
          if (!porOrigen.has(k)) porOrigen.set(k, []);
          porOrigen.get(k).push(d);
        });
        const salidas = [];
        const detalleSalidaPorLinea = new Map();
        for (const [almacenOrigenId, grupo] of porOrigen) {
          const { concepto: conceptoSalida, creado: creadoSalida } = await obtenerOCrearConcepto(tx, { tipoMovimientoId: TIPO_MOVIMIENTO.SALIDA, tipoConceptoId: TIPO_CONCEPTO.PRODUCCION, almacenOrigenId: BigInt(almacenOrigenId), descripcion: "PROCESO CONCLUIDO" });
          if (creadoSalida) conceptosCreados.push(conceptoSalida.descripcionArmada);
          const serieSalida = await serieDocumento(tx, { empresaId: empresa.id, tipoDocumentoId: TIPO_DOCUMENTO_ALMACEN.VALE_SALIDA, almacenId: almacenOrigenId, avisos });
          const detallesSalida = grupo.map((d) => {
            const s = saldos.get(String(d.saldoDetProductoClienteId));
            const proporcion = num(s.saldoCantidad) > 0 ? num(d.cantidad) / num(s.saldoCantidad) : 1;
            return {
              productoId: d.productoId,
              cantidad: d.cantidad,
              peso: num(s.saldoPeso) > 0 ? r4(num(s.saldoPeso) * proporcion) : pesoPorFactor(producto.get(String(d.productoId)), d.cantidad),
              lote: s.lote || "",
              fechaProduccion: s.fechaProduccion,
              fechaVencimiento: s.fechaVencimiento,
              fechaIngreso: s.fechaIngreso,
              nroSerie: s.nroSerie || "",
              nroContenedor: s.numContenedor || "",
              estadoMercaderiaId: s.estadoId,
              estadoCalidadId: s.estadoCalidadId,
              entidadComercialId: s.clienteId,
              esCustodia: false,
              empresaId: empresa.id,
              costoUnitario: d.precioUnitario,
              ubicacionFisicaOrigenId: s.ubicacionFisicaId || null,
              permitirDimensionesNulas: true,
            };
          });
          const salida = await crearMovimientoAlmacenService.crearMovimientoAlmacenCompleto(
            { empresaId: empresa.id, tipoDocumentoId: TIPO_DOCUMENTO_ALMACEN.VALE_SALIDA, conceptoMovAlmacenId: conceptoSalida.id, serieDocId: serieSalida.id, fechaDocumento: parte.fechaParte, entidadComercialId: empresa.entidadComercialId, estadoDocAlmacenId: ESTADO_MOVIMIENTO_PENDIENTE, esCustodia: false, personalRespAlmacen, parteProduccionId: parte.id, observaciones: `Parte de producción ${parte.numeroParte}: consumo desde ${nombresAlmacen.almacen.get(almacenOrigenId)}` },
            detallesSalida,
            usuarioId,
            tx,
          );
          const detallesCreados = await tx.detalleMovimientoAlmacen.findMany({ where: { movimientoAlmacenId: salida.movimiento.id }, orderBy: { id: "asc" }, select: { id: true } });
          grupo.forEach((d, i) => detalleSalidaPorLinea.set(String(d.id), detallesCreados[i].id));
          salidas.push({ id: Number(salida.movimiento.id), numeroDocumento: salida.movimiento.numeroDocumento, almacenOrigen: nombresAlmacen.almacen.get(almacenOrigenId) });
        }

        // 3) Ingreso de los productos terminados: cada uno a su almacén y a su costo unitario (el costo del parte repartido entre ellos). Un movimiento por almacén.
        const productosParte = await productosDelParte(tx, parte);
        const infoPT = await infoProductos(tx, productosParte.map((x) => x.productoId));
        const primerLote = lineasStock.map((d) => saldos.get(String(d.saldoDetProductoClienteId))).find(Boolean);
        const porAlmacen = new Map();
        productosParte.forEach((x) => {
          const k = String(x.almacenId);
          if (!porAlmacen.has(k)) porAlmacen.set(k, []);
          porAlmacen.get(k).push(x);
        });
        const ingresos = [];
        for (const [almacenId, grupo] of porAlmacen) {
          const { concepto: conceptoIngreso, creado: creadoIngreso } = await obtenerOCrearConcepto(tx, { tipoMovimientoId: TIPO_MOVIMIENTO.INGRESO, tipoConceptoId: TIPO_CONCEPTO.PRODUCCION, almacenDestinoId: BigInt(almacenId), descripcion: "PRODUCTO FINAL" });
          if (creadoIngreso) conceptosCreados.push(conceptoIngreso.descripcionArmada);
          const serieIngreso = await serieDocumento(tx, { empresaId: empresa.id, tipoDocumentoId: TIPO_DOCUMENTO_ALMACEN.VALE_INGRESO, almacenId, avisos });
          const ingreso = await crearMovimientoAlmacenService.crearMovimientoAlmacenCompleto(
            {
              empresaId: empresa.id,
              tipoDocumentoId: TIPO_DOCUMENTO_ALMACEN.VALE_INGRESO,
              conceptoMovAlmacenId: conceptoIngreso.id,
              serieDocId: serieIngreso.id,
              fechaDocumento: parte.fechaParte,
              entidadComercialId: empresa.entidadComercialId,
              estadoDocAlmacenId: ESTADO_MOVIMIENTO_PENDIENTE,
              esCustodia: false,
              personalRespAlmacen,
              parteProduccionId: parte.id,
              observaciones: `Parte de producción ${parte.numeroParte}: ingreso de producto terminado`,
            },
            grupo.map((x) => ({
              productoId: x.productoId,
              cantidad: x.cantidad,
              peso: pesoPorFactor(infoPT.get(String(x.productoId)), x.cantidad),
              // El lote del producto terminado es el número del parte: así se rastrea de qué producción salió
              lote: parte.numeroParte,
              fechaProduccion: parte.fechaParte,
              fechaVencimiento: null,
              fechaIngreso: parte.fechaParte,
              nroSerie: "",
              nroContenedor: "",
              estadoMercaderiaId: primerLote?.estadoId ?? ESTADO_MERCADERIA_DEFECTO,
              estadoCalidadId: primerLote?.estadoCalidadId ?? ESTADO_CALIDAD_DEFECTO,
              entidadComercialId: empresa.entidadComercialId,
              esCustodia: false,
              empresaId: empresa.id,
              costoUnitario: x.costoUnitario,
              permitirDimensionesNulas: true,
            })),
            usuarioId,
            tx,
          );
          const detallesIngreso = await tx.detalleMovimientoAlmacen.findMany({ where: { movimientoAlmacenId: ingreso.movimiento.id }, orderBy: { id: "asc" }, select: { id: true } });
          for (let i = 0; i < grupo.length; i += 1) {
            if (grupo[i].id) await tx.parteProduccionProducto.update({ where: { id: grupo[i].id }, data: { detalleMovimientoAlmacenId: detallesIngreso[i].id } });
          }
          ingresos.push({ id: Number(ingreso.movimiento.id), numeroDocumento: ingreso.movimiento.numeroDocumento });
        }

        // 4) El parte queda PROCESADO y cada línea de stock conserva el detalle de su salida
        for (let i = 0; i < lineasStock.length; i += 1) {
          await tx.detalleParteProduccion.update({ where: { id: lineasStock[i].id }, data: { detalleMovimientoAlmacenId: detalleSalidaPorLinea.get(String(lineasStock[i].id)) } });
        }
        await tx.parteProduccion.update({ where: { id: parte.id }, data: { estadoId: await estadoPorDescripcion(ESTADOS.PROCESADO, tx), actualizadoPor: usuarioId ? BigInt(usuarioId) : null } });

        const movimientos = [...salidas.map((m) => ({ ...m, tipo: "SALIDA" })), ...ingresos.map((m) => ({ ...m, tipo: "INGRESO" }))];
        return {
          id: Number(parte.id),
          movimientos,
          conceptosCreados,
          avisos,
          mensaje: `Parte ${parte.numeroParte} procesado: ${movimientos.map((m) => `${m.tipo.toLowerCase()} ${m.numeroDocumento}`).join(", ")}. Costo total S/ ${num(parte.costoTotal).toFixed(2)} y costo por caja S/ ${num(parte.costoUnitarioCaja).toFixed(4)}.${conceptosCreados.length ? ` Se crearon los conceptos de movimiento: ${conceptosCreados.join("; ")}.` : ""}`,
        };
      },
      { timeout: 180000, maxWait: 15000 },
    );
  } catch (err) {
    manejarError(err, "procesar el parte de producción");
  }
};

/**
 * Qué conceptos de movimiento usará el parte al procesarse y cuáles se crearán (el usuario lo ve ANTES de procesar). Corre la misma búsqueda-o-creación del
 * procesamiento dentro de una transacción que se deshace: no deja ningún dato.
 */
class Simulacion extends Error {}
const vistaPreviaProceso = async (id) => {
  try {
    const parte = await prisma.parteProduccion.findUnique({ where: { id: BigInt(id) }, include: incluirDetalle });
    if (!parte) throw new NotFoundError("El parte de producción no existe.");
    if (parte.estadoId !== (await estadoPorDescripcion(ESTADOS.BORRADOR))) throw new ConflictError(`El parte ${parte.numeroParte} ya fue procesado.`);
    const saldos = await prisma.saldosDetProductoCliente.findMany({ where: { id: { in: parte.detalles.filter((d) => d.origen === "STOCK").map((d) => d.saldoDetProductoClienteId).filter(Boolean) } }, select: { almacenId: true } });
    const origenes = [...new Set(saldos.map((s) => String(s.almacenId)))];
    const destinos = [...new Set((await productosDelParte(prisma, parte)).map((x) => String(x.almacenId)))];
    const nombres = await mapaNombres(prisma, { almacenes: [...origenes, ...destinos] });
    const nombre = (a) => nombres.almacen.get(String(a)) || `almacén ${a}`;
    const conceptos = [];
    try {
      await prisma.$transaction(async (tx) => {
        for (const o of origenes) {
          const salida = await obtenerOCrearConcepto(tx, { tipoMovimientoId: TIPO_MOVIMIENTO.SALIDA, tipoConceptoId: TIPO_CONCEPTO.PRODUCCION, almacenOrigenId: BigInt(o), descripcion: "PROCESO CONCLUIDO" });
          conceptos.push({ uso: `Salida por consumo desde ${nombre(o)}`, descripcion: salida.concepto.descripcionArmada, creado: salida.creado });
        }
        for (const d of destinos) {
          const ingreso = await obtenerOCrearConcepto(tx, { tipoMovimientoId: TIPO_MOVIMIENTO.INGRESO, tipoConceptoId: TIPO_CONCEPTO.PRODUCCION, almacenDestinoId: BigInt(d), descripcion: "PRODUCTO FINAL" });
          conceptos.push({ uso: `Ingreso del producto terminado a ${nombre(d)}`, descripcion: ingreso.concepto.descripcionArmada, creado: ingreso.creado });
        }
        throw new Simulacion();
      });
    } catch (e) {
      if (!(e instanceof Simulacion)) throw e;
    }
    return { conceptos, nuevos: conceptos.filter((c) => c.creado).length };
  } catch (err) {
    manejarError(err, "calcular los conceptos del parte de producción");
  }
};

const revertir = async (id) => {
  try {
    return await prisma.$transaction(
      async (tx) => {
        const parte = await tx.parteProduccion.findUnique({ where: { id: BigInt(id) }, select: { id: true, numeroParte: true, estadoId: true } });
        if (!parte) throw new NotFoundError("El parte de producción no existe.");
        if (parte.estadoId !== (await estadoPorDescripcion(ESTADOS.PROCESADO, tx))) throw new ConflictError(`El parte ${parte.numeroParte} no está procesado: no hay movimientos que revertir.`);
        const movimientos = await tx.movimientoAlmacen.findMany({ where: { parteProduccionId: parte.id }, orderBy: { id: "desc" }, select: { id: true, numeroDocumento: true } });
        // Se eliminan en orden inverso al de su creación: producto terminado, consumo y transferencias
        for (const m of movimientos) await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(m.id, tx);
        await tx.detalleParteProduccion.updateMany({ where: { parteProduccionId: parte.id }, data: { detalleMovimientoAlmacenId: null } });
        await tx.parteProduccionProducto.updateMany({ where: { parteProduccionId: parte.id }, data: { detalleMovimientoAlmacenId: null } });
        await tx.parteProduccion.update({ where: { id: parte.id }, data: { estadoId: await estadoPorDescripcion(ESTADOS.BORRADOR, tx) } });
        return { id: Number(parte.id), eliminados: movimientos.map((m) => m.numeroDocumento), mensaje: `Parte ${parte.numeroParte} revertido: se eliminaron ${movimientos.length} movimientos de almacén y el parte volvió a BORRADOR.` };
      },
      { timeout: 180000, maxWait: 15000 },
    );
  } catch (err) {
    manejarError(err, "revertir el parte de producción");
  }
};

export { listarLotesStock, listarFacturasCompra, obtener, obtenerProductoInfo, listar, guardar, eliminar, vistaPreviaProceso, procesar, revertir };
export default { listarLotesStock, listarFacturasCompra, obtener, obtenerProductoInfo, listar, guardar, eliminar, vistaPreviaProceso, procesar, revertir };
