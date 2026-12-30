import prisma from "../../config/prismaClient.js";
import {
  NotFoundError,
  DatabaseError,
  ValidationError,
  ConflictError,
} from "../../utils/errors.js";
import { resolverCuentaAnticipoProveedor } from "../../utils/cuentaAnticipoProveedor.js";
import crearMovimientoAlmacenService from "../Almacen/crearMovimientoAlmacen.service.js";
import { validarTipoCambio, validarTipoCambioDocumento, obtenerTipoCambioEfectivo } from "../../utils/tipoCambio.util.js";
import { ESTADO_ORDEN_COMPRA, ESTADO_PERIODO_CONTABLE, ESTADO_ASIENTO_CONTABLE, ESTADO_CUENTA_POR_PAGAR } from "../../utils/estados.constants.js";
import {
  capturarCombinacionesAfectadas,
  eliminarKardexDeMovimiento,
  recalcularSaldosAfectados,
} from "../Almacen/kardexGenerico.service.js";
import { aplicarSignoMonto, TIPO_DOC_ID } from '../../utils/tiposDocumento.constants.js';
import { TIPO_LIBRO } from "../../utils/tiposLibroContable.js";
import { SUBMODULO_ORIGEN } from "../../utils/submodulos.constants.js";
import { sincronizarCxPDesdeOrdenCompra } from "../CuentasPorCobrarPagar/sincronizarCxPConOrdenCompra.service.js";
import { detraccionesDeProductos } from "../../utils/detraccionLinea.js";
import { observacionImprimible } from "../../utils/observacionLinea.js";

// ========================================
// CONSTANTES PARA IMPUESTOS TRIBUTARIOS
// Definidos en EstadoMultiFuncion
// ========================================
const ESTADOS_DETRACCION = {
  PENDIENTE: 126,
  VALIDADO: 127,
  PARCIAL: 128
};

const ESTADOS_RETENCION = {
  PENDIENTE: 129,
  VALIDADO: 130,
  PARCIAL: 131
};

const ESTADOS_PERCEPCION = {
  PENDIENTE: 132,
  VALIDADO: 133,
  PARCIAL: 134
};

const BANCO_NACION_ID = 7; // Banco de la Nación

async function validarForaneas(data) {
  if (data.empresaId) {
    const empresa = await prisma.empresa.findUnique({
      where: { id: data.empresaId },
    });
    if (!empresa)
      throw new ValidationError("La empresa referenciada no existe.");
  }

  if (data.tipoDocumentoId) {
    const tipoDoc = await prisma.tipoDocumento.findUnique({
      where: { id: data.tipoDocumentoId },
    });
    if (!tipoDoc)
      throw new ValidationError("El tipo de documento referenciado no existe.");
  }

  if (data.serieDocId) {
    const serieDoc = await prisma.serieDoc.findUnique({
      where: { id: data.serieDocId },
    });
    if (!serieDoc)
      throw new ValidationError(
        "La serie de documento referenciada no existe.",
      );
  }

  if (data.proveedorId) {
    const proveedor = await prisma.entidadComercial.findUnique({
      where: { id: data.proveedorId },
    });
    if (!proveedor)
      throw new ValidationError("El proveedor referenciado no existe.");
  }

  if (data.requerimientoCompraId) {
    const req = await prisma.requerimientoCompra.findUnique({
      where: { id: data.requerimientoCompraId },
    });
    if (!req)
      throw new ValidationError(
        "El requerimiento de compra referenciado no existe.",
      );
  }
}

// Forma completa de una orden de compra (histórica). Es la que reciben los reportes y la lista sin filtros.
const INCLUDE_ORDEN_COMPLETO = {
  empresa: true,
  centroCosto: {
    include: {
      categoria: true
    }
  },
  tipoDocumento: true,
  serieDoc: true,
  requerimientoCompra: true,
  proveedor: {
    include: {
      tipoDocumento: true
    }
  },
  formaPago: true,
  moneda: true,
  estado: true,
  periodoContable: true,
  tipoDocumentoFinal: true,
  ordenCompraOrigen: true,
  unidadNegocio: true,
  submoduloOrigen: true,
  motivoNotaCreditoDebito: true,
  tipoOperacionSunat: true,
  tipoDetraccion: true,
  dcmtoAfectoNCND: {
    include: {
      tipoDocumentoFinal: true
    }
  },
  // ⭐ AGREGADO: Incluir activo afecto con tipo para trazabilidad de gastos
  // Permite identificar a qué activo pertenece el gasto de esta orden de compra
  activoAfecto: {
    include: {
      tipo: true
    }
  },
  detalles: {
    include: {
      producto: {
        include: {
          unidadMedida: true
        }
      },
      tipoAfectacionIGV: true,
      tipoDetraccion: true
    },
  },
};

// Forma liviana de la lista de compras: todas las columnas propias de la OrdenCompra, pero de cada relación solo lo
// que la pantalla muestra o usa en sus filtros. El resto se carga por id al abrir un documento o al exportar.
const INCLUDE_ORDEN_LISTA = {
  // entidadComercialId (direcciones de la empresa) y la serie con su tipo de almacén los necesita el diálogo de Generar Kardex
  empresa: { select: { id: true, razonSocial: true, entidadComercialId: true } },
  serieDoc: { select: { id: true, serie: true, tipoAlmacenId: true } },
  centroCosto: {
    select: {
      id: true,
      Codigo: true,
      Nombre: true,
      Descripcion: true,
      ParentCentroID: true,
      categoria: { select: { id: true, nombre: true } },
    },
  },
  tipoDocumento: { select: { id: true, codigo: true, descripcion: true } },
  requerimientoCompra: { select: { id: true, numeroDocumento: true } },
  proveedor: { select: { id: true, razonSocial: true, numeroDocumento: true } },
  moneda: { select: { id: true, codigoSunat: true, simbolo: true, colorFondo: true } },
  estado: { select: { id: true, descripcion: true } },
  tipoDocumentoFinal: { select: { id: true, codigo: true, codigoSunat: true, descripcion: true } },
  submoduloOrigen: { select: { id: true, nombre: true, nombreModeloOrigen: true } },
  activoAfecto: { select: { id: true, nombre: true, tipo: { select: { id: true, nombre: true } } } },
  detalles: {
    select: {
      id: true,
      tipoAfectacionIGVId: true,
      tipoAfectacionIGV: { select: { id: true, codigo: true, nombre: true } },
      producto: { select: { id: true, descripcionArmada: true } },
    },
  },
};

// Agrega montos en PEN para reportes SUNAT.
// El TC aplicado sigue la regla centralizada en obtenerTipoCambioEfectivo():
// NC/ND usan el TC del documento afectado; FAC/BV el propio. Se expone
// `tipoCambioAplicado` para que Excel/PDF muestren el mismo TC con el que se convirtió.
const agregarMontosPEN = (ordenes) =>
  ordenes.map((oc) => {
    const { tc } = obtenerTipoCambioEfectivo(oc);
    return {
      ...oc,
      tipoCambioAplicado: tc,
      subtotalPEN: Number(oc.subtotal || 0) * tc,
      totalIGVPEN: Number(oc.totalIGV || 0) * tc,
      totalPEN: Number(oc.total || 0) * tc,
      totalDescuentosPEN: Number(oc.totalDescuentos || 0) * tc,
      montoDetraccionPEN: Number(oc.montoDetraccion || 0) * tc,
      montoImpuestoRentaPEN: Number(oc.montoImpuestoRenta || 0) * tc
    };
  });

const parsearFechaFiltro = (valor, etiqueta) => {
  const fecha = new Date(valor);
  if (Number.isNaN(fecha.getTime())) throw new ValidationError(`${etiqueta} no es una fecha válida.`);
  return fecha;
};

// Filtro de tipo de libro (mismo criterio que la pantalla): fiscal = esGerencial false; los saldos iniciales se
// reconocen por el código "SI*" o la descripción "SALDO INICIAL" del tipo de documento interno.
const filtroTipoLibroLista = (tipoLibro) => {
  const esSaldoInicial = {
    OR: [
      { codigo: { startsWith: "SI" } },
      { codigo: { contains: "SI-" } },
      { descripcion: { contains: "SALDO INICIAL", mode: "insensitive" } },
    ],
  };
  if (tipoLibro === "FISCAL_SSI") return { esGerencial: false, NOT: { tipoDocumento: esSaldoInicial } };
  if (tipoLibro === "FISCAL_CSI") return { esGerencial: false };
  if (tipoLibro === "GERENCIAL") return { esGerencial: true };
  return {};
};


const ESTADOS_CON_RECEPCION = [ESTADO_ORDEN_COMPRA.APROBADO, ESTADO_ORDEN_COMPRA.PARTICIONADA, ESTADO_ORDEN_COMPRA.FACTURADA];

/**
 * Estado de recepción de cada orden para la lista de compras: SIN_RECIBIR, PARCIAL, COMPLETA o EXCESO. Solo aplica a órdenes aprobadas (o ya
 * facturadas) con productos cuya subfamilia lleva kardex; el resto no tiene control de recepción (null). Se calcula con tres consultas
 * agrupadas para todas las órdenes, no orden por orden.
 */
const resumenRecepcionOrdenes = async (ordenes) => {
  const candidatas = ordenes.filter((o) => ESTADOS_CON_RECEPCION.includes(Number(o.estadoId)));
  const resultado = new Map();
  if (candidatas.length === 0) return resultado;
  const ids = candidatas.map((o) => Number(o.id));

  const [lineas, recibidos, ingresos] = await Promise.all([
    prisma.detalleOrdenCompra.findMany({
      where: { ordenCompraId: { in: ids }, producto: { subfamilia: { llevaKardex: true } } },
      select: { ordenCompraId: true, productoId: true, cantidad: true, producto: { select: { descripcionBase: true } } },
    }),
    prisma.$queryRaw`
      SELECT o.id AS "ordenId", d."productoId" AS "productoId", SUM(d.cantidad)::float8 AS cantidad
      FROM "OrdenCompra" o
      JOIN "MovimientoAlmacen" m ON (m."ordenCompraId" = o.id OR o."movIngresoAlmacenId" = m.id)
      JOIN "DetalleMovimientoAlmacen" d ON d."movimientoAlmacenId" = m.id
      WHERE o.id = ANY(${ids})
      GROUP BY o.id, d."productoId"`,
    prisma.$queryRaw`
      SELECT o.id AS "ordenId", COUNT(DISTINCT m.id)::int AS ingresos
      FROM "OrdenCompra" o
      JOIN "MovimientoAlmacen" m ON (m."ordenCompraId" = o.id OR o."movIngresoAlmacenId" = m.id)
      WHERE o.id = ANY(${ids})
      GROUP BY o.id`,
  ]);

  const pedidoPorOrden = new Map();
  lineas.forEach((l) => {
    const orden = String(l.ordenCompraId);
    if (!pedidoPorOrden.has(orden)) pedidoPorOrden.set(orden, new Map());
    const productos = pedidoPorOrden.get(orden);
    const actual = productos.get(String(l.productoId)) || { descripcion: l.producto?.descripcionBase || `Producto ${l.productoId}`, pedido: 0 };
    actual.pedido += Number(l.cantidad || 0);
    productos.set(String(l.productoId), actual);
  });
  const recibidoPorOrden = new Map();
  recibidos.forEach((r) => {
    const orden = String(r.ordenId);
    if (!recibidoPorOrden.has(orden)) recibidoPorOrden.set(orden, new Map());
    recibidoPorOrden.get(orden).set(String(r.productoId), Number(r.cantidad || 0));
  });
  const ingresosPorOrden = new Map(ingresos.map((i) => [String(i.ordenId), Number(i.ingresos)]));

  for (const orden of candidatas) {
    const productos = pedidoPorOrden.get(String(orden.id));
    if (!productos || productos.size === 0) continue; // sin productos de kardex: no se controla
    const recibidoOrden = recibidoPorOrden.get(String(orden.id)) || new Map();
    const faltantes = [];
    let exceso = 0;
    let fraccion = 0;
    productos.forEach((info, productoId) => {
      const recibido = recibidoOrden.get(productoId) || 0;
      const pendiente = Math.max(0, info.pedido - recibido);
      if (pendiente > TOLERANCIA_CANTIDAD) faltantes.push({ descripcion: info.descripcion, pendiente: r4(pendiente) });
      exceso += Math.max(0, recibido - info.pedido);
      fraccion += info.pedido > 0 ? Math.min(recibido, info.pedido) / info.pedido : 1;
    });
    const nIngresos = ingresosPorOrden.get(String(orden.id)) || 0;
    const estado = nIngresos === 0 ? "SIN_RECIBIR" : faltantes.length > 0 ? "PARCIAL" : exceso > TOLERANCIA_CANTIDAD ? "EXCESO" : "COMPLETA";
    resultado.set(String(orden.id), {
      estado,
      porcentaje: Math.round((fraccion / productos.size) * 100),
      ingresos: nIngresos,
      exceso: r4(exceso),
      faltantes: faltantes.slice(0, 5),
      totalFaltantes: faltantes.length,
    });
  }
  return resultado;
};

/**
 * Lista de órdenes de compra. Sin filtros devuelve la forma histórica completa (compatibilidad). Con filtros (empresa,
 * rango de fechaDocumento y/o tipo de libro) filtra en la base de datos y devuelve la forma liviana, sin tope de rango.
 */
const listar = async (filtros = {}) => {
  try {
    const { empresaId, desde, hasta, tipoLibro } = filtros;
    const filtrada = Boolean(empresaId || desde || hasta || tipoLibro);

    const where = { ...(filtrada ? filtroTipoLibroLista(tipoLibro) : {}) };
    if (empresaId) where.empresaId = Number(empresaId);
    if (desde || hasta) {
      where.fechaDocumento = {
        ...(desde ? { gte: parsearFechaFiltro(desde, "La fecha desde") } : {}),
        ...(hasta ? { lte: parsearFechaFiltro(hasta, "La fecha hasta") } : {}),
      };
    }

    const ordenes = await prisma.ordenCompra.findMany({
      where,
      include: filtrada ? INCLUDE_ORDEN_LISTA : INCLUDE_ORDEN_COMPLETO,
      orderBy: { fechaDocumento: "desc" },
    });

    // Estado de recepción de la mercadería de cada orden (para el semáforo y el filtro de la lista)
    const recepciones = await resumenRecepcionOrdenes(ordenes);
    const resultado = filtrada ? ordenes : agregarMontosPEN(ordenes);
    return resultado.map((o) => ({ ...o, recepcion: recepciones.get(String(o.id)) || null }));
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Detalle completo (forma histórica con montos en PEN) de las órdenes indicadas. Lo usan los reportes de la
 * pantalla: la lista es liviana y el detalle viaja solo para los documentos que se exportan.
 */
const listarDetalleExportacion = async (ids) => {
  try {
    const lista = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Boolean))];
    if (lista.length === 0) throw new ValidationError("Indique los documentos a exportar.");
    const ordenes = await prisma.ordenCompra.findMany({
      where: { id: { in: lista } },
      include: INCLUDE_ORDEN_COMPLETO,
      orderBy: { fechaDocumento: "desc" },
    });
    return agregarMontosPEN(ordenes);
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};
/**
 * Obtener todas las órdenes de compra con filtros personalizados
 * @param {Object} where - Condiciones de filtrado Prisma
 * @returns {Promise<Array>} Lista de órdenes de compra
 */
const obtenerTodos = async (where = {}) => {
  try {
    const ordenes = await prisma.ordenCompra.findMany({
      where,
      include: {
        empresa: { select: { razonSocial: true } },
        proveedor: { select: { razonSocial: true } },
        tipoDocumento: { select: { descripcion: true, codigo: true } },
        estado: { select: { descripcion: true } },
        moneda: { select: { codigoSunat: true, simbolo: true } },
        // Necesarios para resolver el TC efectivo de NC/ND (obtenerTipoCambioEfectivo)
        tipoDocumentoFinal: { select: { codigoSunat: true } },
        dcmtoAfectoNCND: { select: { tipoCambio: true } },
      },
      orderBy: [
        { fechaDocumento: 'desc' },
        { id: 'desc' }
      ],
    });

    // Agregar montos en PEN para reportes SUNAT (misma regla de TC que listar)
    return ordenes.map(oc => {
      const { tc } = obtenerTipoCambioEfectivo(oc);
      return {
        ...oc,
        tipoCambioAplicado: tc,
        subtotalPEN: Number(oc.subtotal || 0) * tc,
        totalIGVPEN: Number(oc.totalIGV || 0) * tc,
        totalPEN: Number(oc.total || 0) * tc,
        totalDescuentosPEN: Number(oc.totalDescuentos || 0) * tc,
        montoDetraccionPEN: Number(oc.montoDetraccion || 0) * tc,
        montoImpuestoRentaPEN: Number(oc.montoImpuestoRenta || 0) * tc
      };
    });
  } catch (error) {
    throw new DatabaseError("Error al obtener órdenes de compra: " + error.message);
  }
};

const obtenerPorId = async (id) => {
  try {
    const orden = await prisma.ordenCompra.findUnique({
      where: { id },
      include: {
        empresa: true,
        centroCosto: {
          include: {
            categoria: true
          }
        },
        tipoDocumento: true,
        serieDoc: true,
        requerimientoCompra: {
          include: {
            detalles: {
              include: {
                producto: {
                  include: {
                    unidadMedida: true,
                  },
                },
              },
            },
          },
        },
        proveedor: {
          include: {
            tipoDocumento: true,
          },
        },
        formaPago: true,
        moneda: true,
        unidadNegocio: true,
        periodoContable: true,
        // ⭐ AGREGADO: Incluir activo afecto con tipo para edición y visualización
        // Necesario para cargar el activo cuando se edita una orden de compra
        activoAfecto: {
          include: {
            tipo: true
          }
        },
        asientosContables: {
          include: {
            estado: true,
            moneda: true,
            detalles: {
              include: {
                planCuenta: true,
                centroCosto: true,
                entidadComercial: true,
              },
              orderBy: { numeroLinea: "asc" },
            },
          },
          orderBy: { fechaAsiento: "desc" },
        },
        estado: true,
        detalles: {
          include: {
            producto: {
              include: {
                unidadMedida: true,
                marca: true,
                familia: true,
                subfamilia: true,
              },
            },
            tipoAfectacionIGV: true,
          },
        },
        datosAdicionales: {
          where: {
            imprimirEnOC: true,
          },
          orderBy: {
            id: "asc",
          },
        },
      },
    });
    if (!orden) throw new NotFoundError("OrdenCompra no encontrada");

    if (orden.solicitanteId) {
      const solicitante = await prisma.personal.findUnique({
        where: { id: orden.solicitanteId },
        include: {
          cargo: true,
        },
      });
      if (solicitante) {
        solicitante.nombreCompleto =
          `${solicitante.nombres} ${solicitante.apellidos}`.trim();
        orden.solicitante = solicitante;
      }
    }

    if (orden.aprobadoPorId) {
      const aprobadoPor = await prisma.personal.findUnique({
        where: { id: orden.aprobadoPorId },
        include: {
          cargo: true,
        },
      });
      if (aprobadoPor) {
        aprobadoPor.nombreCompleto =
          `${aprobadoPor.nombres} ${aprobadoPor.apellidos}`.trim();
        orden.aprobadoPor = aprobadoPor;
      }
    }

    if (orden.centroCostoId) {
      const centroCosto = await prisma.centroCosto.findUnique({
        where: { id: orden.centroCostoId },
      });
      if (centroCosto) {
        centroCosto.nombre = centroCosto.Nombre;
        centroCosto.codigo = centroCosto.Codigo;
        centroCosto.descripcion = centroCosto.Descripcion;
        orden.centroCosto = centroCosto;
      }
    }

    // ⭐ CONSTRUCCIÓN MANUAL: Dirección de Recepción en Almacén
    if (orden.direccionRecepcionAlmacenId) {
      const direccion = await prisma.direccionEntidad.findUnique({
        where: { id: orden.direccionRecepcionAlmacenId },
        include: {
          ubigeo: true,
        },
      });
      if (direccion) {
        orden.direccionRecepcionAlmacen = direccion;
      }
    }

    // ⭐ CONSTRUCCIÓN MANUAL: Contacto del Proveedor
    if (orden.contactoProveedorId) {
      const contacto = await prisma.contactoEntidad.findUnique({
        where: { id: orden.contactoProveedorId },
      });
      if (contacto) {
        orden.contactoProveedor = contacto;
      }
    }

    return orden;
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    throw new DatabaseError("Error al obtener OrdenCompra", err.message);
  }
};

const crear = async (data) => {
  try {
    // ✅ Validaciones iniciales
    if (!data.empresaId || !data.tipoDocumentoId || !data.proveedorId) {
      throw new ValidationError(
        "Los campos empresaId, tipoDocumentoId y proveedorId son obligatorios.",
      );
    }
    if (!data.serieDocId) {
      throw new ValidationError("El campo serieDocId es obligatorio.");
    }

    await validarForaneas(data);

    // ✅ Validar y obtener tipo de cambio si es necesario
    const tipoCambioFinal = await validarTipoCambioDocumento(prisma, {
      tipoCambio: data.tipoCambio,
      fechaDocumento: data.fechaDocumento || new Date(),
      tipoDocumentoFinalId: data.tipoDocumentoFinalId,
      fechaDcmtoAfectoNCND: data.fechaDcmtoAfectoNCND,
    });

    return await prisma.$transaction(async (tx) => {
      // ✅ Obtener empresa y serie en paralelo
      const [empresa, serie] = await Promise.all([
        tx.empresa.findUnique({
          where: { id: Number(data.empresaId) },
        }),
        tx.serieDoc.findUnique({
          where: { id: Number(data.serieDocId) },
        }),
      ]);

      if (!empresa) {
        throw new ValidationError("Empresa no encontrada.");
      }

      if (!serie) {
        throw new ValidationError("Serie de documento no encontrada.");
      }

      // ✅ Generar correlativo y número de documento
      const nuevoCorrelativo = Number(serie.correlativo) + 1;
      const numSerie = String(serie.serie).padStart(serie.numCerosIzqSerie, "0");
      const numCorre = String(nuevoCorrelativo).padStart(serie.numCerosIzqCorre, "0");
      const numeroDocumento = `${numSerie}-${numCorre}`;

      // ✅ Actualizar correlativo de serie
      await tx.serieDoc.update({
        where: { id: Number(data.serieDocId) },
        data: { correlativo: nuevoCorrelativo },
      });

      // ✅ Obtener estado inicial
      const estadoInicial = await tx.estadoMultiFuncion.findFirst({
        where: { id: ESTADO_ORDEN_COMPRA.PENDIENTE },
      });

      if (!estadoInicial) {
        throw new ValidationError(
          `No se encontró el estado inicial PENDIENTE (id=${ESTADO_ORDEN_COMPRA.PENDIENTE})`,
        );
      }

      // ✅ Crear orden de compra
      const ordenCreada = await tx.ordenCompra.create({
        data: {
          empresaId: data.empresaId,
          tipoDocumentoId: data.tipoDocumentoId,
          serieDocId: data.serieDocId,
          numSerieDoc: numSerie,
          numCorreDoc: numCorre,
          numeroDocumento,
          fechaDocumento: data.fechaDocumento || new Date(),
          fechaContable: data.fechaContable,
          periodoContableId: data.periodoContableId,
          requerimientoCompraId: data.requerimientoCompraId,
          proveedorId: data.proveedorId,
          formaPagoId: data.formaPagoId,
          monedaId: data.monedaId,
          tipoCambio: tipoCambioFinal,
          fechaEntrega: data.fechaEntrega,
          fechaRecepcion: data.fechaRecepcion,
          fechaVencimiento: data.fechaVencimiento,
          solicitanteId: data.solicitanteId,
          aprobadoPorId: data.aprobadoPorId,
          estadoId: estadoInicial.id,
          centroCostoId: data.centroCostoId,
          activoAfectoId: data.activoAfectoId, // ⭐ AGREGADO: Activo afecto para trazabilidad de gastos
          movIngresoAlmacenId: data.movIngresoAlmacenId,
          observaciones: data.observaciones,
          urlOrdenCompraPdf: data.urlOrdenCompraPdf,
          urlDocumentoRef: data.urlDocumentoRef,
          unidadNegocioId: data.unidadNegocioId,
          creadoEn: data.creadoEn || new Date(),
          actualizadoEn: data.actualizadoEn || new Date(),
          creadoPor: data.creadoPor,
          actualizadoPor: data.actualizadoPor,
          porcentajeIGV: data.porcentajeIGV !== undefined ? data.porcentajeIGV : empresa.porcentajeIgv,
          aplicaImpuestoRenta: data.aplicaImpuestoRenta || false,
          porcentajeImpuestoRenta: data.porcentajeImpuestoRenta || null,
          esExoneradoAlIGV: data.esExoneradoAlIGV !== undefined ? data.esExoneradoAlIGV : false,
          pagosPreviosSI: data.pagosPreviosSI !== undefined ? data.pagosPreviosSI : null,
          tipoDocumentoFinalId: data.tipoDocumentoFinalId,
          numeroDocumentoFinal: data.numeroDocumentoFinal,
          numSerieDocFinal: data.numSerieDocFinal,
          numCorreDocFinal: data.numCorreDocFinal,
          comprobanteRecibido: data.comprobanteRecibido,
          fechaRecepcionComprobante: data.fechaRecepcionComprobante,
          direccionRecepcionAlmacenId: data.direccionRecepcionAlmacenId,
          contactoProveedorId: data.contactoProveedorId,
          facturado: data.facturado !== undefined ? data.facturado : false,
          fechaFacturacion: data.fechaFacturacion,
          esGerencial: data.esGerencial !== undefined ? data.esGerencial : false,
          esAnticipo: data.esAnticipo === true,
          ordenCompraOrigenId: data.ordenCompraOrigenId,
          esParticionada: data.esParticionada !== undefined ? data.esParticionada : false,
          motivoNotaCreditoDebitoId: data.motivoNotaCreditoDebitoId,
          fechaDcmtoAfectoNCND: data.fechaDcmtoAfectoNCND,
          dcmtoAfectoNCNDId: data.dcmtoAfectoNCNDId,
          numeroDcmtoAfectoNCND: data.numeroDcmtoAfectoNCND,
        },
        include: {
          empresa: true,
          tipoDocumento: true,
          serieDoc: true,
          proveedor: true,
          moneda: true,
          unidadNegocio: true,
        },
      });

      // ✅ Calcular totales e impuestos en backend
      const totales = await calcularTotalesEImpuestos(ordenCreada.id, tx);

      // ✅ Actualizar orden con totales calculados
      const ordenConTotales = await tx.ordenCompra.update({
        where: { id: ordenCreada.id },
        data: totales,
        include: {
          empresa: true,
          tipoDocumento: true,
          serieDoc: true,
          proveedor: true,
          moneda: true,
          unidadNegocio: true,
        },
      });

      return ordenConTotales;
    });
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

const actualizar = async (id, data) => {
  try {
    const existe = await prisma.ordenCompra.findUnique({ where: { id } });
    if (!existe) throw new NotFoundError("OrdenCompra no encontrada");

    if (Number(existe.estadoId) === ESTADO_ORDEN_COMPRA.ANULADO) {
      throw new ValidationError("No se puede modificar una orden anulada");
    }

    await validarForaneas(data);

    // Un anticipo ya descontado en una factura final no puede dejar de ser anticipo (su línea negativa en la final lo referencia)
    if (data.esAnticipo === false && existe.esAnticipo && existe.ordenCompraFinalAnticipoId) {
      throw new ValidationError(
        "Este anticipo ya fue descontado en una factura final: revierta primero su aplicación para poder cambiarlo.",
      );
    }

    // ✅ Validar y obtener tipo de cambio si es necesario
    if (data.hasOwnProperty("tipoCambio")) {
      data.tipoCambio = await validarTipoCambioDocumento(prisma, {
        tipoCambio: data.tipoCambio,
        fechaDocumento: data.fechaDocumento || existe.fechaDocumento,
        tipoDocumentoFinalId: data.tipoDocumentoFinalId ?? existe.tipoDocumentoFinalId,
        fechaDcmtoAfectoNCND: data.fechaDcmtoAfectoNCND ?? existe.fechaDcmtoAfectoNCND,
      });
    }
    const actualizado = await prisma.$transaction(async (tx) => {
      // ✅ Actualizar orden de compra
      const ordenActualizada = await tx.ordenCompra.update({
        where: { id },
        data: {
          empresaId: data.empresaId,
          tipoDocumentoId: data.tipoDocumentoId,
          serieDocId: data.serieDocId,
          numSerieDoc: data.numSerieDoc,
          numCorreDoc: data.numCorreDoc,
          numeroDocumento: data.numeroDocumento,
          fechaDocumento: data.fechaDocumento,
          fechaContable: data.fechaContable,
          periodoContableId: data.periodoContableId,
          fechaVencimiento: data.fechaVencimiento,
          requerimientoCompraId: data.requerimientoCompraId,
          proveedorId: data.proveedorId,
          formaPagoId: data.formaPagoId,
          monedaId: data.monedaId,
          tipoCambio: data.tipoCambio,
          fechaEntrega: data.fechaEntrega,
          fechaRecepcion: data.fechaRecepcion,
          solicitanteId: data.solicitanteId,
          aprobadoPorId: data.aprobadoPorId,
          estadoId: data.estadoId,
          centroCostoId: data.centroCostoId,
          activoAfectoId: data.activoAfectoId, // ⭐ AGREGADO: Activo afecto para trazabilidad de gastos
          unidadNegocioId: data.unidadNegocioId,
          movIngresoAlmacenId: data.movIngresoAlmacenId,
          observaciones: data.observaciones,
          urlOrdenCompraPdf: data.urlOrdenCompraPdf,
          urlDocumentoRef: data.urlDocumentoRef,
          porcentajeIGV: data.porcentajeIGV,
          esExoneradoAlIGV: data.esExoneradoAlIGV,
          pagosPreviosSI: data.pagosPreviosSI !== undefined ? data.pagosPreviosSI : null,
          aplicaImpuestoRenta: data.aplicaImpuestoRenta,
          porcentajeImpuestoRenta: data.porcentajeImpuestoRenta,
          tipoDocumentoFinalId: data.tipoDocumentoFinalId,
          numeroDocumentoFinal: data.numeroDocumentoFinal,
          numSerieDocFinal: data.numSerieDocFinal,
          numCorreDocFinal: data.numCorreDocFinal,
          comprobanteRecibido: data.comprobanteRecibido,
          fechaRecepcionComprobante: data.fechaRecepcionComprobante,
          direccionRecepcionAlmacenId: data.direccionRecepcionAlmacenId,
          contactoProveedorId: data.contactoProveedorId,
          facturado: data.facturado,
          fechaFacturacion: data.fechaFacturacion,
          esGerencial: data.esGerencial,
          esAnticipo: data.esAnticipo,
          ordenCompraOrigenId: data.ordenCompraOrigenId,
          esParticionada: data.esParticionada,
          motivoNotaCreditoDebitoId: data.motivoNotaCreditoDebitoId,
          fechaDcmtoAfectoNCND: data.fechaDcmtoAfectoNCND,
          dcmtoAfectoNCNDId: data.dcmtoAfectoNCNDId,
          numeroDcmtoAfectoNCND: data.numeroDcmtoAfectoNCND,
          actualizadoEn: new Date(),
          actualizadoPor: data.actualizadoPor,
        },
      });

      // ✅ Recalcular subtotales de detalles
      const detalles = await tx.detalleOrdenCompra.findMany({
        where: { ordenCompraId: id },
      });

      if (detalles.length > 0) {
        await Promise.all(
          detalles.map((detalle) =>
            tx.detalleOrdenCompra.update({
              where: { id: detalle.id },
              data: {
                subtotal: Number(detalle.cantidad) * Number(detalle.precioUnitario),
              },
            })
          )
        );
      }

      // ✅ Calcular totales e impuestos en backend
      const totales = await calcularTotalesEImpuestos(id, tx);

      // ✅ Actualizar orden con totales calculados
      await tx.ordenCompra.update({
        where: { id },
        data: totales,
      });

      // La orden de compra es la fuente de verdad: si cambió su número o fechas, se refleja en su CxP
      await sincronizarCxPDesdeOrdenCompra(tx, id);

      // ✅ Retornar orden actualizada con relaciones
      return await tx.ordenCompra.findUnique({
        where: { id },
        include: {
          empresa: true,
          centroCosto: {
            include: {
              categoria: true
            }
          },
          tipoDocumento: true,
          serieDoc: true,
          proveedor: true,
          moneda: true,
          unidadNegocio: true,
          detalles: {
            include: {
              producto: true,
            },
          },
        },
      });
    });

    return actualizado;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Calcula TODOS los totales e impuestos de una OrdenCompra
 * Subtotal, IGV, Total, Detracción, Retención, Percepción
 * @param {BigInt} ordenCompraId - ID de la OrdenCompra
 * @param {Object} tx - Transacción de Prisma (opcional)
 * @param {Number} descuentoNotaCredito - Monto (positivo, en la moneda del documento) de la NC aplicada que
 *   reduce la base de los impuestos. Solo lo usa la aplicación/reversión de NC; por defecto 0 (sin efecto).
 * @returns {Object} - Campos calculados para actualizar
 */
const calcularTotalesEImpuestos = async (ordenCompraId, tx = prisma, descuentoNotaCredito = 0) => {
  try {
    const orden = await tx.ordenCompra.findUnique({
      where: { id: ordenCompraId },
      include: {
        empresa: true,
        proveedor: true,
        moneda: true,
        tipoDocumento: true,
        tipoDocumentoFinal: true,
        detalles: {
          include: {
            producto: {
              include: {
                tipoDetraccion: true,
              },
            },
            tipoAfectacionIGV: true, // AGREGADO
            tipoDetraccion: true, // Detracción elegida en la línea (copiada de la factura del proveedor)
          },
        },
        anticiposAplicados: { select: { total: true } }, // Anticipos descontados: la detracción se calcula sobre la operación completa
      },
    });

    if (!orden) {
      throw new NotFoundError("OrdenCompra no encontrada");
    }
    // La detracción, la retención y la percepción se calculan en SOLES: sin moneda (y sin tipo de cambio si no es soles) no se pueden
    // calcular. Antes esto reventaba con un error interno ("moneda null") oculto tras un mensaje genérico; ahora dice qué falta.
    const aSoles = (monto) => {
      if (!orden.moneda) {
        throw new ValidationError('Seleccione la moneda del documento antes de guardar: sin moneda no se puede calcular la detracción, la retención ni la percepción.');
      }
      if (orden.moneda.codigoSunat === 'PEN') return monto;
      if (!(Number(orden.tipoCambio) > 0)) {
        throw new ValidationError('Ingrese el tipo de cambio del documento: la detracción, la retención y la percepción se calculan en soles.');
      }
      return monto * Number(orden.tipoCambio);
    };

    // ========================================
    // PASO 1: CALCULAR SUBTOTAL (suma de detalles)
    // ========================================
    const subtotal = orden.detalles.reduce((sum, detalle) => {
      return sum + Number(detalle.subtotal || 0);
    }, 0);

    // ========================================
    // PASO 2: CALCULAR IGV (según tipo de afectación por item)
    // ========================================
    const porcentajeIGV = Number(orden.porcentajeIGV || orden.empresa.porcentajeIgv || 18);
    const subtotalGravado = orden.detalles.reduce((sum, detalle) => {
      // Verificar si el tipo de afectación calcula IGV
      const aplicaIGV = detalle.tipoAfectacionIGV?.calculaIGV || (!detalle.tipoAfectacionIGVId && !orden.esExoneradoAlIGV);
      return aplicaIGV ? sum + Number(detalle.subtotal || 0) : sum;
    }, 0);
    const totalIGV = subtotalGravado * (porcentajeIGV / 100);

    // ========================================
    // PASO 3: CALCULAR IMPUESTO A LA RENTA (si aplica)
    // ========================================
    const aplicaImpuestoRenta = orden.aplicaImpuestoRenta || false;
    const porcentajeImpuestoRenta = Number(orden.porcentajeImpuestoRenta || 0);
    const montoImpuestoRenta = aplicaImpuestoRenta
      ? subtotal * (porcentajeImpuestoRenta / 100)
      : 0;

    // ========================================
    // PASO 4: CALCULAR TOTAL
    // ========================================
    const total = subtotal + totalIGV - montoImpuestoRenta - Number(descuentoNotaCredito || 0);

    // VALIDAR: Solo calcular impuestos para Facturas (01) y Boletas (03)
    const codigoSunat = orden.tipoDocumentoFinal?.codigoSunat || orden.tipoDocumento?.codigoSunat || '';
    const aplicaImpuestos = codigoSunat === '01' || codigoSunat === '03';
    

    // ========================================
    // PASO 5: EVALUAR DETRACCIÓN (solo Facturas y Boletas)
    // ========================================
    let aplicaDetraccion = false;
    let tipoDetraccionId = null;
    let porcentajeDetraccion = null;
    let montoDetraccion = null;
    let mensajeDetraccion = null;

    // La detracción sale de lo elegido en cada LÍNEA (el producto solo la sugiere al agregar la línea). Si las líneas traen
    // tipos distintos prevalece el de mayor porcentaje, y se calcula sobre el total del documento.
    const detallesConDetraccion = orden.detalles.filter(
      (d) => d.tipoDetraccionId
    );


    if (aplicaImpuestos && detallesConDetraccion.length > 0) {
      let porcentajeMax = 0;
      let tipoDetraccionMax = null;

      for (const detalle of detallesConDetraccion) {
        const porcentaje = Number(detalle.porcentajeDetraccion ?? detalle.tipoDetraccion?.tasa ?? 0);
        if (porcentaje > porcentajeMax) {
          porcentajeMax = porcentaje;
          tipoDetraccionMax = detalle.tipoDetraccion;
        }
      }


      if (porcentajeMax > 0 && tipoDetraccionMax) {
        // Convertir total a soles si es necesario
        // La factura final llega NETA de anticipos, pero la detracción se calcula sobre la operación COMPLETA:
        // total de la factura + total de los anticipos descontados
        const totalOperacion = total + (orden.anticiposAplicados || []).reduce((sum, a) => sum + Number(a.total || 0), 0);
        const totalEnSoles = aSoles(totalOperacion);

        const umbralMinimo = Number(
          tipoDetraccionMax.montoMinimo || orden.empresa.montoMinimoDetraccion || 700
        );


        if (totalEnSoles > umbralMinimo) {
          aplicaDetraccion = true;
          tipoDetraccionId = tipoDetraccionMax.id;
          porcentajeDetraccion = porcentajeMax;
          montoDetraccion = Math.round(totalEnSoles * (porcentajeMax / 100));
          mensajeDetraccion = `✅ Detracción aplicada: ${porcentajeMax}% (S/ ${montoDetraccion}) - Total: S/ ${totalEnSoles.toFixed(2)} > Umbral: S/ ${umbralMinimo}`;
          
        } else {
          mensajeDetraccion = `⚠️ No aplica detracción: Total S/ ${totalEnSoles.toFixed(2)} ≤ Umbral S/ ${umbralMinimo}`;
        }
      } else {
        mensajeDetraccion = '⚠️ No aplica detracción: La línea no tiene porcentaje o tipo de detracción';
      }
    } else {
      if (!aplicaImpuestos) {
        mensajeDetraccion = '⚠️ No aplica detracción: Documento no es Factura/Boleta';
      } else if (detallesConDetraccion.length === 0) {
        mensajeDetraccion = '⚠️ No aplica detracción: Ninguna línea tiene tipo de detracción';
      }
    }

    // ========================================
    // PASO 6: EVALUAR RETENCIÓN (Solo si NO hay detracción y es Factura/Boleta)
    // ========================================
    let aplicaRetencion = false;
    let porcentajeRetencion = null;
    let montoRetencion = null;

    if (aplicaImpuestos && !aplicaDetraccion) {
      const empresaEsAgente = orden.empresa.soyAgenteRetencion || false;
      // Un proveedor exceptuado de la retención (p. ej. buen contribuyente) nunca se retiene, aunque quedara marcado como sujeto
      const proveedorSujeto = (orden.proveedor.sujetoRetencion || false) && !orden.proveedor.exceptuadoRetencion;
      const umbralRetencion = Number(orden.empresa.montoMinimoRetencion || 700);

      // Producto.exoneradoRetencion está DEPRECADO y no interviene: la retención se decide solo por el documento
      // (empresa agente, proveedor sujeto, total sobre el mínimo, sin detracción)
      if (empresaEsAgente && proveedorSujeto && total > umbralRetencion) {
        aplicaRetencion = true;
        porcentajeRetencion = Number(orden.empresa.porcentajeRetencion || 3);
        const totalEnSoles = aSoles(total);
        montoRetencion = totalEnSoles * (porcentajeRetencion / 100);
      }
    }

    // ========================================
    // PASO 7: EVALUAR PERCEPCIÓN (solo Facturas y Boletas)
    // ========================================
    let aplicaPercepcion = false;
    let porcentajePercepcion = null;
    let montoPercepcion = null;

    const proveedorEsAgente = orden.proveedor.sujetoPercepcion || false;

    if (aplicaImpuestos && proveedorEsAgente) {
      aplicaPercepcion = true;
      porcentajePercepcion = Number(orden.empresa.porcentajePercepcion || 1);
      const totalEnSoles = aSoles(total);
      montoPercepcion = totalEnSoles * (porcentajePercepcion / 100);
    }

    // ========================================
    // APLICAR SIGNO NEGATIVO SI ES NOTA DE CRÉDITO
    // ========================================
    const tipoDocFinalId = orden.tipoDocumentoFinalId || orden.tipoDocumentoId;
    const subtotalFinal = aplicarSignoMonto(subtotal, tipoDocFinalId);
    const totalIGVFinal = aplicarSignoMonto(totalIGV, tipoDocFinalId);
    const totalFinal = aplicarSignoMonto(total, tipoDocFinalId);

    // ========================================
    // RETORNAR TODOS LOS CAMPOS CALCULADOS
    // ========================================
    // ⭐ IMPORTANTE: OrdenCompra usa nombres diferentes a CuentaPorCobrar/CuentaPorPagar
    // Schema OrdenCompra: aplicaDetraccion, montoDetraccion
    // Schema CuentaPorPagar: tieneDetraccion, montoDetraccionTotal
    const resultado = {
      subtotal: subtotalFinal,
      totalIGV: totalIGVFinal,
      total: totalFinal,
      montoImpuestoRenta,
      // ⭐ Nombres del schema OrdenCompra
      aplicaDetraccion,
      tipoDetraccionId,
      porcentajeDetraccion,
      montoDetraccion,
      aplicaRetencion,
      porcentajeRetencion,
      montoRetencion,
      aplicaPercepcion,
      porcentajePercepcion,
      montoPercepcion,
    };

    return resultado;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    throw new DatabaseError("Error al calcular totales e impuestos", err.message);
  }
};


const eliminar = async (id, usuarioId, transaccion = null, opciones = {}) => {
  try {
    const ejecutarEnTransaccion = async (tx) => {
      // PASO 1: VALIDACIONES PREVIAS
      if (!id) {
        throw new ValidationError("El ID de la OrdenCompra es obligatorio");
      }

      if (!usuarioId) {
        throw new ValidationError("El ID del usuario es obligatorio");
      }

      await validarNotaCreditoNoAplicada(tx, id);

      const usuario = await tx.usuario.findUnique({
        where: { id: usuarioId },
        select: { esSuperUsuario: true },
      });

      if (!usuario?.esSuperUsuario) {
        throw new ValidationError(
          "Solo SuperUsuarios pueden eliminar Órdenes de Compra completas"
        );
      }
      const ordenCompra = await tx.ordenCompra.findUnique({
        where: { id },
        include: {
          detalles: true,
        },
      });

      if (!ordenCompra) {
        throw new NotFoundError("OrdenCompra no encontrada");
      }

      if (Number(ordenCompra.estadoId) === ESTADO_ORDEN_COMPRA.ANULADO) {
        throw new ValidationError("No se puede eliminar una orden anulada");
      }

      // INGRESOS DE ALMACÉN de la orden: eliminarla los elimina, y eso exige que el usuario lo confirme antes (con sus números para que los revise)
      const ingresosOrden = await tx.movimientoAlmacen.findMany({
        where: { OR: [{ ordenCompraId: id }, ...(ordenCompra.movIngresoAlmacenId ? [{ id: ordenCompra.movIngresoAlmacenId }] : [])] },
        select: { id: true, numeroDocumento: true, numGuiaSunat: true },
        orderBy: { id: "asc" },
      });
      if (ingresosOrden.length > 0 && !opciones.confirmarEliminarMovimientos) {
        const error = new ConflictError(
          `La orden ${ordenCompra.numeroDocumento || id} tiene ${ingresosOrden.length} movimiento(s) de almacén. Al eliminarla también se eliminarán esos movimientos, con su kardex, y se recalcularán los saldos de stock. ¿Desea continuar?`,
        );
        error.codigo = "OC_CON_MOVIMIENTOS";
        error.problemas = ingresosOrden.map((m) => `Movimiento ${m.id} - ${m.numeroDocumento || "sin número"}${m.numGuiaSunat ? ` - guía ${m.numGuiaSunat}` : ""}`);
        throw error;
      }

      // VALIDACIÓN: una compra con pagos no se puede eliminar
      const cuentaPorPagarOC = await tx.cuentaPorPagar.findFirst({
        where: { ordenCompraId: id },
        include: {
          pagos: { select: { id: true, medioPagoId: true, movimientoCajaId: true, refOperacionEspecializadaMovCaja: true } },
        },
      });
      if (cuentaPorPagarOC) {
        const movimientosTesoreria = await tx.movimientoCaja.findMany({
          where: {
            OR: [
              { cuentaPorPagarId: cuentaPorPagarOC.id },
              { pagosCuentaPorPagar: { some: { cuentaPorPagarId: cuentaPorPagarOC.id } } },
            ],
          },
          select: { refOperacionEspecializadaMovCaja: true },
        });
        const cantidadPagos = cuentaPorPagarOC.pagos?.length || 0;
        if (cantidadPagos > 0 || movimientosTesoreria.length > 0) {
          const operaciones = [
            ...new Set(
              [...movimientosTesoreria.map((m) => m.refOperacionEspecializadaMovCaja),
               ...(cuentaPorPagarOC.pagos || []).map((p) => p.refOperacionEspecializadaMovCaja)]
                .filter(Boolean)
                .map(String)
            ),
          ];
          throw new ValidationError(
            `No se puede eliminar la orden de compra ${ordenCompra.numeroDocumento || id}: su cuenta por pagar ya tiene ` +
            `${cantidadPagos} pago(s) registrado(s)` +
            (movimientosTesoreria.length > 0 ? ` y ${movimientosTesoreria.length} movimiento(s) de caja` : "") +
            (operaciones.length > 0 ? ` (operación #${operaciones.join(", #")} de Tesorería)` : "") +
            ". Primero revierta esos pagos (en Tesorería Pendientes: Revertir Operación) y luego elimine la orden."
          );
        }
      }

      const resultados = {
        ordenesCompra: 0,
        detallesOrdenCompra: 0,
        cuentasPorPagar: 0,
        pagos: 0,
        detracciones: 0,
        retenciones: 0,
        movimientosAlmacen: 0,
        detallesMovAlmacen: 0,
        kardexEliminados: 0,
        saldosDetRegenerados: 0,
        saldosGenRegenerados: 0,
        asientosContables: 0,
        percepciones: 0,
        datosAdicionales: 0,
        repuestosContratistas: 0,
        ordenesCompraHijas: 0,
      };

      // PASO 2: ELIMINAR ORDENES COMPRA HIJAS (PARTICIONADAS)
      const ordenesHijas = await tx.ordenCompra.findMany({
        where: { ordenCompraOrigenId: id },
        select: { id: true },
      });

      if (ordenesHijas.length > 0) {
        for (const hija of ordenesHijas) {
          const resultadoHija = await eliminar(hija.id, usuarioId, tx);
          resultados.ordenesCompraHijas += resultadoHija.resultados.ordenesCompra;
        }
      }

      // PASO 3: ELIMINAR ASIENTOS CONTABLES
      // Los de la orden, los de su cuenta por pagar y los que referencian su detracción, retención o percepción
      const asientosContables = await tx.asientoContable.findMany({
        where: {
          OR: [
            { ordenesCompra: { some: { id: id } } },
            { cuentasPorPagar: { some: { ordenCompraId: id } } },
            { detraccion: { ordenCompraId: id } },
            { retencion: { ordenCompraId: id } },
            { percepcion: { ordenCompraId: id } },
          ],
        },
      });

      if (asientosContables && asientosContables.length > 0) {
        // Eliminar detalles de asientos
        for (const asiento of asientosContables) {
          await tx.detalleAsientoContable.deleteMany({
            where: { asientoContableId: asiento.id },
          });
        }

        // Eliminar asientos
        await tx.asientoContable.deleteMany({
          where: {
            id: { in: asientosContables.map(a => a.id) },
          },
        });

        resultados.asientosContables = asientosContables.length;
      }

      // PASO 4: ELIMINAR DETRACCIÓN, RETENCIÓN Y PERCEPCIÓN DE LA ORDEN
      // (se generan junto con la orden; sin pagos ya no hay nada que las referencie)
      const detraccionesResult = await tx.detraccion.deleteMany({
        where: { ordenCompraId: id },
      });
      resultados.detracciones = Number(detraccionesResult.count);

      const retencionesResult = await tx.retencion.deleteMany({
        where: { ordenCompraId: id },
      });
      resultados.retenciones = Number(retencionesResult.count);

      const percepcionesResult = await tx.percepcion.deleteMany({
        where: { ordenCompraId: id },
      });
      resultados.percepciones = Number(percepcionesResult.count);

      // PASO 5: (sin acción) Los ítems de repuestos de contratistas ya no guardan la orden de compra:
      // el control de facturación es a nivel de presupuesto, no hay nada que desvincular.

      // PASO 6: ELIMINAR DATOS ADICIONALES
      const datosResult = await tx.detDatosAdicionalesOrdenCompra.deleteMany({
        where: { ordenCompraId: id },
      });
      resultados.datosAdicionales = Number(datosResult.count);

      // PASO 7: ELIMINAR CUENTA POR PAGAR (ya se validó que no tiene pagos)
      if (cuentaPorPagarOC) {
        await tx.cuentaPorPagar.delete({
          where: { id: cuentaPorPagarOC.id },
        });
        resultados.cuentasPorPagar = 1;
      }

      // PASO 8: ELIMINAR LOS MOVIMIENTOS DE ALMACÉN (la orden puede tener varios ingresos parciales)
      if (ingresosOrden.length > 0) {
        const { default: eliminarMovimientoAlmacenService } =
          await import("../Almacen/eliminarMovimientoAlmacen.service.js");
        // La orden apunta a uno de ellos: se suelta antes de borrarlos
        await tx.ordenCompra.update({ where: { id }, data: { movIngresoAlmacenId: null } });
        resultados.movimientosAlmacen = 0;
        resultados.detallesMovAlmacen = 0;
        resultados.kardexEliminados = 0;
        resultados.saldosDetRegenerados = 0;
        resultados.saldosGenRegenerados = 0;
        for (const ingreso of ingresosOrden) {
          const resultadoMov = await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(ingreso.id, tx);
          resultados.movimientosAlmacen += 1;
          resultados.detallesMovAlmacen += resultadoMov.resultados.detallesEliminados;
          resultados.kardexEliminados += resultadoMov.resultados.kardexEliminados;
          resultados.saldosDetRegenerados += resultadoMov.resultados.saldosDetRegenerados;
          resultados.saldosGenRegenerados += resultadoMov.resultados.saldosGenRegenerados;
        }
      }
      // PASO 9: ELIMINAR DETALLES DE ORDEN COMPRA
      const detallesResult = await tx.detalleOrdenCompra.deleteMany({
        where: { ordenCompraId: id },
      });
      resultados.detallesOrdenCompra = Number(detallesResult.count);

      // PASO 10: ELIMINAR ORDEN COMPRA
      await tx.ordenCompra.delete({
        where: { id },
      });
      resultados.ordenesCompra = 1;

      // PASO 11: Si la orden nació de un presupuesto de contratista, se recalculan sus montos
      // (facturado, pagado y saldo) y los totales de la OT, que ya no deben incluirla.
      if (
        Number(ordenCompra.submoduloOrigenId) === SUBMODULO_ORIGEN.PRESUPUESTO_CONTRATISTA_OT &&
        ordenCompra.procesoOrigenId
      ) {
        const { default: documentoCompraPresupuestoService } =
          await import("../Mantenimiento/documentoCompraPresupuesto.service.js");
        await documentoCompraPresupuestoService.recalcularMontosPresupuesto(ordenCompra.procesoOrigenId, tx);
      }

      return {
        success: true,
        mensaje: "OrdenCompra eliminada exitosamente con todos sus registros relacionados",
        resultados: resultados,
      };
    };

    let resultado;
    if (transaccion) {
      resultado = await ejecutarEnTransaccion(transaccion);
    } else {
      resultado = await prisma.$transaction(ejecutarEnTransaccion, { timeout: 60000, maxWait: 10000 });
    }

    return resultado;

  } catch (error) {
    if (
      error instanceof ValidationError ||
      error instanceof NotFoundError ||
      error instanceof ConflictError
    ) {
      throw error;
    }
    throw new DatabaseError(
      "Error al eliminar OrdenCompra: " + error.message
    );
  }
};

const obtenerSeriesDoc = async (empresaId, tipoDocumentoId) => {
  try {
    const where = {
      activo: true,
    };

    if (empresaId) where.empresaId = Number(empresaId);
    if (tipoDocumentoId) where.tipoDocumentoId = Number(tipoDocumentoId);

    const series = await prisma.serieDoc.findMany({
      where,
      orderBy: {
        serie: "asc",
      },
    });

    return series;
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

const aprobar = async (id) => {
  try {
    const orden = await prisma.ordenCompra.findUnique({ where: { id } });
    if (!orden) throw new NotFoundError("OrdenCompra no encontrada");

    if (Number(orden.estadoId) !== ESTADO_ORDEN_COMPRA.PENDIENTE) {
      throw new ValidationError(
        "Solo se pueden aprobar órdenes en estado PENDIENTE",
      );
    }

    const parametroAprobador = await prisma.parametroAprobador.findFirst({
      where: {
        empresaId: orden.empresaId,
        moduloSistemaId: Number(4),
        cesado: false,
      },
    });

    if (!parametroAprobador) {
      throw new ValidationError(
        "No se encontró un aprobador configurado para el módulo de Compras en esta empresa",
      );
    }

    const aprobado = await prisma.ordenCompra.update({
      where: { id },
      data: {
        estadoId: ESTADO_ORDEN_COMPRA.APROBADO,
        aprobadoPorId: parametroAprobador.personalRespId,
        actualizadoEn: new Date(),
      },
      include: {
        empresa: true,
        tipoDocumento: true,
        tipoDocumentoFinal: true,
        proveedor: true,
        moneda: true,
        estado: true,
        unidadNegocio: true,
        periodoContable: true,
        detalles: {
          include: {
            producto: true,
          },
        },
      },
    });

    return aprobado;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};
const anular = async (id) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const orden = await tx.ordenCompra.findUnique({
        where: { id },
        include: { movIngresoAlmacen: true },
      });

      if (!orden) throw new NotFoundError("OrdenCompra no encontrada");
      await validarNotaCreditoNoAplicada(tx, id);
      if (Number(orden.estadoId) === ESTADO_ORDEN_COMPRA.ANULADO) {
        throw new ValidationError("La orden ya está anulada");
      }

      // ✅ SI TIENE KARDEX, USAR FUNCIÓN GENÉRICA (todos los ingresos de la orden, no solo el último)
      const ingresosAnulacion = await tx.movimientoAlmacen.findMany({
        where: { OR: [{ ordenCompraId: id }, ...(orden.movIngresoAlmacenId ? [{ id: orden.movIngresoAlmacenId }] : [])] },
        select: { id: true },
        orderBy: { id: "asc" },
      });
      if (ingresosAnulacion.length > 0) {
        const { default: eliminarMovimientoAlmacenService } =
          await import("../Almacen/eliminarMovimientoAlmacen.service.js");

        await tx.ordenCompra.update({ where: { id }, data: { movIngresoAlmacenId: null } });
        for (const ingreso of ingresosAnulacion) {
          await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(ingreso.id, tx);
        }
      }

      const anulado = await tx.ordenCompra.update({
        where: { id },
        data: {
          estadoId: ESTADO_ORDEN_COMPRA.ANULADO,
          movIngresoAlmacenId: null,
          actualizadoEn: new Date(),
        },
        include: {
          empresa: true,
          tipoDocumento: true,
          tipoDocumentoFinal: true,
          proveedor: true,
          moneda: true,
          estado: true,
          unidadNegocio: true,
          periodoContable: true,
          detalles: {
            include: {
              producto: true,
            },
          },
        },
      });

      return anulado;
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};



/**
 * Reactivar Orden de Compra
 * Devuelve una OrdenCompra APROBADA/FACTURADA al estado PENDIENTE
 * Elimina kardex, CuentaPorPagar (sin pagos) y AsientosContables
 * 
 * @param {BigInt} id - ID de la OrdenCompra
 * @param {BigInt} usuarioId - ID del usuario que reactiva
 * @returns {Object} - OrdenCompra reactivada con estadísticas
 */
const reactivarDocumentoOrdenCompra = async (id, usuarioId) => {
  try {
    // Obtener la OrdenCompra con todas las relaciones necesarias
    const ordenCompra = await prisma.ordenCompra.findUnique({
      where: { id },
      include: {
        detalles: true,
        cuentaPorPagar: {
          include: {
            pagos: true,
          },
        },
        asientosContables: true,
      },
    });

    if (!ordenCompra) {
      throw new NotFoundError('OrdenCompra no encontrada');
    }

    await validarNotaCreditoNoAplicada(prisma, id);

    // ========================================
    // VALIDACIONES CRÍTICAS
    // ========================================

    // 1. Validar que el estado sea APROBADO o superior
    const estadoActual = Number(ordenCompra.estadoId);

    if (estadoActual <= ESTADO_ORDEN_COMPRA.PENDIENTE) {
      throw new ValidationError(
        'Solo se pueden reactivar Órdenes de Compra APROBADAS'
      );
    }

    // 2. Validar que NO esté anulada
    if (estadoActual === ESTADO_ORDEN_COMPRA.ANULADO) {
      throw new ValidationError(
        'No se puede reactivar una Orden de Compra ANULADA'
      );
    }

    // 3. Validar que NO esté particionada
    if (ordenCompra.esParticionada) {
      throw new ValidationError(
        'No se puede reactivar una Orden de Compra que fue particionada. ' +
        'La Orden de Compra original ya no es válida.'
      );
    }

    // 4. Validar que NO tenga CuentaPorPagar con pagos
    if (ordenCompra.cuentaPorPagar) {
      const cxp = ordenCompra.cuentaPorPagar;

      if (cxp.pagos && cxp.pagos.length > 0) {
        throw new ValidationError(
          'No se puede reactivar una Orden de Compra que tiene Cuenta por Pagar con pagos registrados. ' +
          `La CxP tiene ${cxp.pagos.length} pago(s) por un total de ${cxp.montoPagado}.`
        );
      }
    }

    // ========================================
    // EJECUTAR EN TRANSACCIÓN ATÓMICA
    // ========================================
    return await prisma.$transaction(async (tx) => {
      let kardexEliminados = 0;
      let saldosDetActualizados = 0;
      let saldosGenActualizados = 0;
      let productosAfectados = 0;
      let asientosEliminados = 0;

      // ========================================
      // PASO 1: SI TIENE MOVIMIENTO DE ALMACÉN - ELIMINARLO COMPLETAMENTE
      // ========================================
      let movimientosEliminados = [];
      let detallesMovimientoEliminados = 0;

      // 1.1 Buscar TODOS los movimientos relacionados con esta OrdenCompra
      const movimientos = await tx.movimientoAlmacen.findMany({
        where: { ordenCompraId: ordenCompra.id },
        include: {
          detalles: true,
        },
      });

      if (movimientos && movimientos.length > 0) {
        // 1.2 Procesar cada movimiento
        for (const movimiento of movimientos) {
          movimientosEliminados.push({
            id: movimiento.id,
            numeroDocumento: movimiento.numeroDocumento,
            fechaDocumento: movimiento.fechaDocumento,
          });
          detallesMovimientoEliminados += movimiento.detalles?.length || 0;

          // 1.3 Capturar combinaciones afectadas
          const combinaciones = await capturarCombinacionesAfectadas(
            movimiento.id,
            tx
          );

          // 1.4 Eliminar kardex del movimiento
          const kardexDelMovimiento = await eliminarKardexDeMovimiento(
            movimiento.id,
            tx
          );
          kardexEliminados += kardexDelMovimiento;

          // 1.5 Eliminar detalles del movimiento
          await tx.detalleMovimientoAlmacen.deleteMany({
            where: { movimientoAlmacenId: movimiento.id },
          });

          // 1.6 Eliminar movimiento de almacén
          await tx.movimientoAlmacen.delete({
            where: { id: movimiento.id },
          });

          // 1.7 Recalcular saldos afectados
          const resultadoSaldos = await recalcularSaldosAfectados(combinaciones, tx);
          saldosDetActualizados += resultadoSaldos.saldosDetActualizados;
          saldosGenActualizados += resultadoSaldos.saldosGenActualizados;
          productosAfectados += combinaciones.generales.length;
        }
      }
      // ========================================
      // PASO 2: ELIMINAR CUENTA POR PAGAR (si existe y sin pagos)
      // ========================================
      if (ordenCompra.cuentaPorPagar) {
        await tx.cuentaPorPagar.delete({
          where: { id: ordenCompra.cuentaPorPagar.id },
        });
      }

      // ========================================
      // PASO 3: ELIMINAR ASIENTOS CONTABLES
      // ========================================
      if (ordenCompra.asientosContables && ordenCompra.asientosContables.length > 0) {
        asientosEliminados = ordenCompra.asientosContables.length;

        // Eliminar detalles de asientos (cascade debería hacerlo, pero por seguridad)
        for (const asiento of ordenCompra.asientosContables) {
          await tx.detalleAsientoContable.deleteMany({
            where: { asientoContableId: asiento.id },
          });
        }

        // Eliminar asientos
        await tx.asientoContable.deleteMany({
          where: {
            id: { in: ordenCompra.asientosContables.map(a => a.id) }
          },
        });
      }

      // ========================================
      // PASO 4: BUSCAR ESTADO PENDIENTE (38)
      // ========================================
      const estadoPendiente = await tx.estadoMultiFuncion.findFirst({
        where: {
          id: ESTADO_ORDEN_COMPRA.PENDIENTE,
        },
      });

      if (!estadoPendiente) {
        throw new ValidationError(
          'No se encontró el estado PENDIENTE para Orden de Compra'
        );
      }

      // ========================================
      // PASO 5: CAMBIAR ESTADO A PENDIENTE
      // ========================================
      const ordenCompraReactivada = await tx.ordenCompra.update({
        where: { id },
        data: {
          estadoId: estadoPendiente.id,
          movIngresoAlmacenId: null, // Limpiar referencia al movimiento
          facturado: false, // Marcar como no facturado
          // fechaFacturacion NO se limpia: es un dato del comprobante físico del proveedor,
          // no un dato del proceso. Reactivar solo revierte estado, kardex, CxP y asientos.
          // Borrarla obligaba a re-digitar la fecha y re-consultaba el TC SUNAT, pudiendo
          // alterar el tipo de cambio ya registrado en el documento.
          actualizadoEn: new Date(),
          actualizadoPor: usuarioId,
        },
        include: {
          empresa: true,
          proveedor: true,
          tipoDocumento: true,
          tipoDocumentoFinal: true,
          moneda: true,
          estado: true,
          unidadNegocio: true,
          periodoContable: true,
          detalles: {
            include: {
              producto: true,
            },
          },
        },
      });

      // ========================================
      // RETORNAR RESULTADO CON ESTADÍSTICAS COMPLETAS
      // ========================================
      return {
        ordenCompra: ordenCompraReactivada,
        movimientosAlmacen: movimientosEliminados.length > 0 ? {
          eliminados: movimientosEliminados.length,
          movimientos: movimientosEliminados.map(m => ({
            id: Number(m.id),
            numeroDocumento: m.numeroDocumento,
            fechaDocumento: m.fechaDocumento,
          })),
          kardexEliminados: Number(kardexEliminados),
          detallesEliminados: Number(detallesMovimientoEliminados),
        } : {
          eliminados: 0,
        },
        saldos: {
          saldosDetActualizados: Number(saldosDetActualizados),
          saldosGenActualizados: Number(saldosGenActualizados),
          productosAfectados: Number(productosAfectados),
        },
        cuentaPorPagar: ordenCompra.cuentaPorPagar ? {
          eliminada: true,
          cxpId: Number(ordenCompra.cuentaPorPagar.id),
          montoTotal: Number(ordenCompra.cuentaPorPagar.montoTotal),
        } : {
          eliminada: false,
        },
        asientosContables: {
          eliminados: Number(asientosEliminados),
          asientosIds: ordenCompra.asientosContables?.map(a => Number(a.id)) || [],
        },
        mensaje: 'Orden de Compra reactivada exitosamente',
      };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith('P'))
      throw new DatabaseError('Error de base de datos al reactivar Orden de Compra', err.message);
    throw err;
  }
};



/**
 * Calcula el peso basado en cantidad y factor de conversión de la unidad de medida
 * @param {Object} detalle - Detalle de orden de compra con producto incluido
 * @returns {number} - Peso calculado
 */
const calcularPesoDetalle = (detalle) => {
  if (!detalle.producto || !detalle.producto.unidadMedidaId) {
    return Number(detalle.peso) || 0;
  }

  // Si el producto tiene unidad de medida con factor de conversión
  if (
    detalle.producto.unidadMedida &&
    detalle.producto.unidadMedida.factorConversion
  ) {
    const factorConversion = Number(
      detalle.producto.unidadMedida.factorConversion,
    );
    const cantidad = Number(detalle.cantidad);
    return cantidad * factorConversion;
  }

  // Si no tiene factor de conversión, usar el peso del detalle o 0
  return Number(detalle.peso) || 0;
};

/**
 * Datos comerciales del detalle del movimiento (unidad comercial de la compra):
 * cantidad y costo unitario comerciales, tal como se ingresaron en la orden (cantidadCompra / precioUnitarioCompra).
 * Si falta el precio comercial se deriva del costo total (cantidad × precio unitario base / cantidad comercial).
 */
/**
 * El kardex SIEMPRE se valoriza en SOLES, al tipo de cambio del día de la operación (el T/C de venta SUNAT que la compra guarda al registrarse). Una compra en
 * dólares ingresa a su equivalente en soles; sin esto el costo promedio mezclaba dólares y soles en un mismo producto.
 */
const aSolesParaKardex = (orden, valor) => {
  const monto = Number(valor || 0);
  if (!orden.moneda || orden.moneda.codigoSunat === "PEN") return monto;
  const tipoCambio = Number(orden.tipoCambio);
  if (!(tipoCambio > 0)) {
    throw new ValidationError(
      `La compra ${orden.numeroDocumento || orden.id} está en ${orden.moneda.codigoSunat} y no tiene tipo de cambio: el kardex se valoriza en soles. Registre el tipo de cambio de la compra y vuelva a generar el ingreso.`,
    );
  }
  return Math.round(monto * tipoCambio * 1000000) / 1000000;
};

/** Costo unitario y costo comercial del detalle de ingreso, ya en soles. */
const costosKardexEnSoles = (orden, det) => {
  const comercial = calcularDatosComerciales(det);
  return {
    costoUnitario: aSolesParaKardex(orden, det.precioUnitario),
    ...comercial,
    costoComercial: comercial.costoComercial === null ? null : Math.round(aSolesParaKardex(orden, comercial.costoComercial) * 10000) / 10000,
  };
};

const calcularDatosComerciales = (detalle) => {
  const cantidadComercial = Number(detalle.cantidadCompra);
  if (!(cantidadComercial > 0)) return { cantidadComercial: null, costoComercial: null };
  const precioComercial = Number(detalle.precioUnitarioCompra);
  const costoComercial =
    precioComercial > 0
      ? precioComercial
      : (Number(detalle.cantidad) * Number(detalle.precioUnitario || 0)) / cantidadComercial;
  return {
    cantidadComercial: Math.round(cantidadComercial * 10000) / 10000,
    costoComercial: Math.round(costoComercial * 10000) / 10000,
  };
};

/**
 * Obtiene la dirección del proveedor según prioridad:
 * 1. Si solo tiene una dirección → asignar esa
 * 2. Si tiene más de una → buscar almacenPrincipal=true
 * 3. Si hay varias principales → asignar la primera
 * 4. Si no hay principal → asignar la primera activa
 *
 * @param {BigInt} proveedorId - ID del proveedor
 * @param {Object} tx - Transacción de Prisma
 * @returns {BigInt|null} - ID de la dirección o null
 */
const obtenerDireccionProveedor = async (proveedorId, tx) => {
  // Obtener todas las direcciones activas del proveedor
  const direcciones = await tx.direccionEntidad.findMany({
    where: {
      entidadComercialId: proveedorId,
      activo: true,
    },
    orderBy: {
      id: "asc",
    },
  });

  // Si no hay direcciones, retornar null
  if (!direcciones || direcciones.length === 0) {
    return null;
  }

  // Si solo tiene una dirección, retornar esa
  if (direcciones.length === 1) {
    return direcciones[0].id;
  }

  // Si tiene más de una, buscar la principal (almacenPrincipal=true)
  const direccionPrincipal = direcciones.find(
    (d) => d.almacenPrincipal === true,
  );

  // Si encontró una principal, retornarla
  if (direccionPrincipal) {
    return direccionPrincipal.id;
  }

  // Si no hay principal, retornar la primera activa
  return direcciones[0].id;
};


const TOLERANCIA_CANTIDAD = 0.0001;
const r4 = (valor) => Math.round((Number(valor || 0) + Number.EPSILON) * 10000) / 10000;

/**
 * Recepción de una orden de compra: por cada línea, lo pedido, lo recibido (suma de los ingresos de almacén ligados a la orden) y lo pendiente.
 * Un movimiento no apunta a una línea de la orden, así que lo recibido se controla por producto y se reparte entre las líneas de ese producto
 * en orden; si se recibió más de lo pedido, el exceso queda en la última línea del producto.
 * `excluirMovimientoId` omite un ingreso (para regenerarlo: sus cantidades vuelven a estar pendientes).
 */
const calcularRecepcionOC = async (db, ordenId, { excluirMovimientoId = null } = {}) => {
  const orden = await db.ordenCompra.findUnique({
    where: { id: ordenId },
    select: {
      id: true,
      movIngresoAlmacenId: true,
      detalles: {
        orderBy: { id: "asc" },
        select: {
          id: true,
          productoId: true,
          cantidad: true,
          producto: { select: { descripcionBase: true, descripcionExtendida: true, subfamilia: { select: { llevaKardex: true } } } },
        },
      },
    },
  });
  if (!orden) throw new NotFoundError("OrdenCompra no encontrada");

  // Solo se controla la recepción de los productos cuya subfamilia lleva kardex (mercadería, materia prima, insumos); los servicios y gastos no
  // entran al almacén. Una orden sin ninguna línea de esas conserva todas sus líneas (comportamiento anterior) pero no se controla su recepción.
  const lineasKardex = orden.detalles.filter((d) => d.producto?.subfamilia?.llevaKardex === true);
  const aplicaControl = lineasKardex.length > 0;
  const detallesControlados = aplicaControl ? lineasKardex : orden.detalles;

  // Ingresos de la orden: los ligados por ordenCompraId y, por compatibilidad, el que figura en la orden
  const movimientos = await db.movimientoAlmacen.findMany({
    where: {
      OR: [{ ordenCompraId: ordenId }, ...(orden.movIngresoAlmacenId ? [{ id: orden.movIngresoAlmacenId }] : [])],
      ...(excluirMovimientoId ? { id: { not: BigInt(excluirMovimientoId) } } : {}),
    },
    orderBy: { id: "asc" },
    select: {
      id: true,
      numeroDocumento: true,
      fechaDocumento: true,
      numGuiaSunat: true,
      fechaGuiaSunat: true,
      estadoDocAlmacenId: true,
      estadoDocAlmacen: { select: { descripcion: true } },
      detalles: { select: { productoId: true, cantidad: true } },
    },
  });

  const restante = new Map();
  movimientos.forEach((m) =>
    m.detalles.forEach((d) => restante.set(String(d.productoId), (restante.get(String(d.productoId)) || 0) + Number(d.cantidad || 0))),
  );
  const ultimaLineaDe = new Map();
  detallesControlados.forEach((d) => ultimaLineaDe.set(String(d.productoId), String(d.id)));

  const lineas = detallesControlados.map((d) => {
    const clave = String(d.productoId);
    const pedido = Number(d.cantidad || 0);
    const disponible = restante.get(clave) || 0;
    let recibido = Math.min(pedido, disponible);
    restante.set(clave, disponible - recibido);
    // El exceso sobre lo pedido se muestra en la última línea de ese producto
    if (ultimaLineaDe.get(clave) === String(d.id)) {
      recibido += restante.get(clave) || 0;
      restante.set(clave, 0);
    }
    return {
      detalleId: d.id,
      productoId: d.productoId,
      descripcion: [d.producto?.descripcionBase, d.producto?.descripcionExtendida].filter(Boolean).join(" ") || `Producto ${d.productoId}`,
      pedido: r4(pedido),
      recibido: r4(recibido),
      pendiente: r4(Math.max(0, pedido - recibido)),
      exceso: r4(Math.max(0, recibido - pedido)),
    };
  });

  return {
    ordenId: ordenId,
    aplicaControl,
    lineas,
    movimientos: movimientos.map((m) => ({
      id: m.id,
      numeroDocumento: m.numeroDocumento,
      fechaDocumento: m.fechaDocumento,
      numGuiaSunat: m.numGuiaSunat,
      fechaGuiaSunat: m.fechaGuiaSunat,
      estado: m.estadoDocAlmacen?.descripcion || null,
      cantidadTotal: r4(m.detalles.reduce((a, d) => a + Number(d.cantidad || 0), 0)),
    })),
    completa: lineas.length > 0 && lineas.every((l) => l.pendiente <= TOLERANCIA_CANTIDAD),
  };
};

/** Recepción de la orden para pantalla (lo pedido, lo recibido, lo pendiente y los ingresos con su guía). */
const obtenerRecepciones = async (id, { excluirMovimientoId = null } = {}) => {
  try {
    return await calcularRecepcionOC(prisma, id, { excluirMovimientoId });
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith("P")) throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Crea el movimiento de ingreso a almacén de una orden de compra con lo elegido en el diálogo, DENTRO de una transacción ya abierta
 * (la usan Generar Kardex y Regenerar Kardex). Además de crear el movimiento, la orden recibe la dirección de destino elegida
 * como su dirección de recepción de almacén: lo que se decide al generar el kardex queda también en la compra.
 */
const crearKardexIngresoEnTransaccion = async (tx, id, datosKardex, usuarioId) => {
  // ========================================
  // PASO 1: OBTENER Y VALIDAR ORDEN DE COMPRA
  // ========================================
  const orden = await tx.ordenCompra.findUnique({
    where: { id },
    include: {
      empresa: true,
      serieDoc: true,
      moneda: { select: { codigoSunat: true } },
      detalles: {
        include: {
          producto: {
            include: {
              unidadMedida: true,
            },
          },
        },
      },
    },
  });

  if (!orden) throw new NotFoundError("OrdenCompra no encontrada");

  // Validar que la orden esté en estado válido para generar kardex
  const estadoId = Number(orden.estadoId);
  const estadosValidos = [
    ESTADO_ORDEN_COMPRA.APROBADO,
    ESTADO_ORDEN_COMPRA.PARTICIONADA,
    ESTADO_ORDEN_COMPRA.FACTURADA,
  ];
  if (!estadosValidos.includes(estadoId)) {
    throw new ValidationError(
      "Solo se puede generar movimiento para órdenes APROBADAS, PARTICIONADAS o FACTURADAS",
    );
  }

  if (!orden.detalles || orden.detalles.length === 0) {
    throw new ValidationError(
      "La orden no tiene detalles para generar el movimiento",
    );
  }

  // ========================================
  // PASO 1.5: CANTIDADES DE ESTA ENTREGA (un proveedor puede entregar en partes, cada una con su guía)
  // ========================================
  // Sin cantidades en el diálogo se ingresa lo que falta recibir de cada línea (con una sola entrega, todo lo pedido)
  const recepcionPrevia = await calcularRecepcionOC(tx, orden.id);
  const lineaPorId = new Map(recepcionPrevia.lineas.map((l) => [String(l.detalleId), l]));
  const cantidadPorLinea = new Map();
  if (Array.isArray(datosKardex.lineas) && datosKardex.lineas.length > 0) {
    for (const l of datosKardex.lineas) {
      const linea = lineaPorId.get(String(l.detalleId));
      if (!linea) throw new ValidationError(`La línea ${l.detalleId} no pertenece a la orden ${orden.numeroDocumento || id}: vuelva a abrir el diálogo de generación.`);
      const cantidad = Number(l.cantidad);
      if (!Number.isFinite(cantidad) || cantidad < 0) throw new ValidationError(`La cantidad de "${linea.descripcion}" no es válida: debe ser un número mayor o igual a cero.`);
      if (cantidad > 0) cantidadPorLinea.set(String(l.detalleId), cantidad);
    }
  } else {
    recepcionPrevia.lineas.forEach((l) => l.pendiente > TOLERANCIA_CANTIDAD && cantidadPorLinea.set(String(l.detalleId), l.pendiente));
  }
  if (cantidadPorLinea.size === 0) {
    throw new ValidationError(
      recepcionPrevia.completa
        ? `La orden ${orden.numeroDocumento || id} ya recibió todo lo pedido. Si llegó más mercadería, escriba su cantidad en la tabla de esta entrega.`
        : "Indique la cantidad recibida de al menos una línea: la entrega no puede quedar en cero.",
    );
  }
  // Exceso sobre lo pedido: se acepta, pero se avisa
  const avisos = [];
  const totalPorProducto = new Map();
  cantidadPorLinea.forEach((cant, detalleId) => {
    const prod = String(lineaPorId.get(detalleId).productoId);
    totalPorProducto.set(prod, (totalPorProducto.get(prod) || 0) + cant);
  });
  totalPorProducto.forEach((entrega, prod) => {
    const lineasProd = recepcionPrevia.lineas.filter((l) => String(l.productoId) === prod);
    const pedido = lineasProd.reduce((a, l) => a + l.pedido, 0);
    const recibido = lineasProd.reduce((a, l) => a + l.recibido, 0);
    if (recibido + entrega > pedido + TOLERANCIA_CANTIDAD) {
      avisos.push(`${lineasProd[0].descripcion}: con esta entrega se habrán recibido ${r4(recibido + entrega)} y la orden pide ${r4(pedido)} (exceso de ${r4(recibido + entrega - pedido)}).`);
    }
  });

  // ========================================
  // PASO 2: VALIDAR DATOS DEL DIÁLOGO
  // ========================================
  if (!datosKardex.almacenId) {
    throw new ValidationError("Debe seleccionar un almacén");
  }

  if (!datosKardex.conceptoMovAlmacenId) {
    throw new ValidationError("Debe seleccionar un concepto de movimiento");
  }

  if (!datosKardex.dirOrigenId) {
    throw new ValidationError("Debe seleccionar una dirección de origen");
  }

  if (!datosKardex.dirDestinoId) {
    throw new ValidationError("Debe seleccionar una dirección de destino");
  }

  if (!datosKardex.fechaIngreso) {
    throw new ValidationError("Debe especificar la fecha de ingreso");
  }

  if (!datosKardex.estadoId) {
    throw new ValidationError("Debe seleccionar un estado de mercadería");
  }

  if (!datosKardex.estadoCalidadId) {
    throw new ValidationError("Debe seleccionar un estado de calidad");
  }

  // ========================================
  // PASO 3: OBTENER CONCEPTO Y TIPO DE DOCUMENTO
  // ========================================
  const concepto = await tx.conceptoMovAlmacen.findUnique({
    where: { id: datosKardex.conceptoMovAlmacenId },
  });

  if (!concepto) {
    throw new ValidationError("El concepto de movimiento no existe");
  }

  // ========================================
  // PASO 4: OBTENER RESPONSABLE DE ALMACÉN
  // ========================================
  const parametroAprobador = await tx.parametroAprobador.findFirst({
    where: {
      empresaId: orden.empresaId,
      moduloSistemaId: Number(6), // ALMACÉN
      cesado: false,
    },
  });

  if (!parametroAprobador || !parametroAprobador.personalRespId) {
    throw new ValidationError(
      "No se encontró responsable de almacén configurado",
    );
  }

  // ========================================
  // PASO 5: TIPO DE DOCUMENTO Y SERIE DEL MOVIMIENTO DE ALMACÉN
  // ========================================
  // El movimiento de ingreso es un documento de ALMACÉN (vale de ingreso), no el comprobante de la compra (factura): su tipo de
  // documento lo envía el diálogo y su serie es la del tipo de almacén del almacén elegido (001 materia prima, 002 producto final...).
  if (!datosKardex.tipoDocumentoAlmacen) {
    throw new ValidationError("Falta el tipo de documento de almacén del ingreso (vale de ingreso): vuelva a abrir el diálogo de generación.");
  }
  const tipoDocumentoIdMovimiento = Number(datosKardex.tipoDocumentoAlmacen);
  const tipoDocumentoMovimiento = await tx.tipoDocumento.findUnique({ where: { id: tipoDocumentoIdMovimiento } });
  if (!tipoDocumentoMovimiento || tipoDocumentoMovimiento.esParaAlmacen !== true) {
    throw new ValidationError(`El tipo de documento ${tipoDocumentoIdMovimiento} no es un documento de almacén: no se puede usar para el ingreso.`);
  }
  const almacenMovimiento = await tx.almacen.findUnique({
    where: { id: BigInt(datosKardex.almacenId) },
    include: { tipoAlmacen: { select: { nombre: true } } },
  });
  if (!almacenMovimiento) throw new ValidationError("El almacén seleccionado no existe");
  const serieMovAlmacen = await tx.serieDoc.findFirst({
    where: {
      empresaId: orden.empresaId,
      tipoDocumentoId: tipoDocumentoIdMovimiento,
      tipoAlmacenId: almacenMovimiento.tipoAlmacenId,
      activo: true,
    },
    orderBy: { id: "asc" },
  });
  if (!serieMovAlmacen) {
    throw new ValidationError(
      `No hay una serie activa de ${tipoDocumentoMovimiento.descripcion} para almacenes de tipo ${almacenMovimiento.tipoAlmacen?.nombre || almacenMovimiento.tipoAlmacenId} en esta empresa: créela en Series de Documento (tipo de documento ${tipoDocumentoMovimiento.descripcion}, tipo de almacén ${almacenMovimiento.tipoAlmacen?.nombre || ""}).`,
    );
  }

  // ========================================
  // PASO 6: PREPARAR CABECERA DEL MOVIMIENTO
  // ========================================
  const cabecera = {
    empresaId: orden.empresaId,
    almacenId: datosKardex.almacenId,
    tipoDocumentoId: tipoDocumentoIdMovimiento,
    conceptoMovAlmacenId: datosKardex.conceptoMovAlmacenId,
    serieDocId: serieMovAlmacen.id,
    fechaDocumento: datosKardex.fechaDocumento || new Date(),
    entidadComercialId: orden.proveedorId,
    estadoDocAlmacenId: Number(30), // PENDIENTE
    esCustodia: false,
    personalRespAlmacen: parametroAprobador.personalRespId,
    ordenCompraId: orden.id,
    unidadNegocioId: orden.unidadNegocioId, // ⭐ HEREDADO de OrdenCompra
    dirOrigenId: datosKardex.dirOrigenId,
    dirDestinoId: datosKardex.dirDestinoId,
    // Guía de remisión que entrega el proveedor (opcional): su número y su fecha
    numGuiaSunat: datosKardex.numGuiaSunat ? String(datosKardex.numGuiaSunat).trim().toUpperCase().slice(0, 40) : null,
    fechaGuiaSunat: datosKardex.fechaGuiaSunat ? new Date(datosKardex.fechaGuiaSunat) : null,
    observaciones: datosKardex.observaciones || `Ingreso por Orden de Compra ${orden.numeroDocumento}`,
  };

  // ========================================
  // PASO 7: PREPARAR DETALLES DEL MOVIMIENTO
  // ========================================
  const detalles = orden.detalles.filter((d) => cantidadPorLinea.has(String(d.id))).map((detOrden) => {
    // Línea parcial: la cantidad es la de esta entrega y la cantidad comercial se reduce en la misma proporción
    const cantidadEntrega = cantidadPorLinea.get(String(detOrden.id));
    const proporcion = Number(detOrden.cantidad) > 0 ? cantidadEntrega / Number(detOrden.cantidad) : 1;
    return {
      ...detOrden,
      cantidad: cantidadEntrega,
      cantidadCompra: detOrden.cantidadCompra ? Number(detOrden.cantidadCompra) * proporcion : detOrden.cantidadCompra,
    };
  }).map((det) => ({
    productoId: det.productoId,
    cantidad: det.cantidad,
    peso: calcularPesoDetalle(det),
    lote: datosKardex.lote || "",
    fechaProduccion: null, // ⭐ NULL para compras
    fechaVencimiento: datosKardex.fechaVencimiento || null,
    fechaIngreso: datosKardex.fechaIngreso,
    nroSerie: "",
    nroContenedor: "",
    estadoMercaderiaId: Number(datosKardex.estadoId),
    estadoCalidadId: Number(datosKardex.estadoCalidadId),
    entidadComercialId: orden.proveedorId,
    esCustodia: false,
    empresaId: orden.empresaId,
    ...costosKardexEnSoles(orden, det),
    // Descripción complementaria de la línea de compra (sin las notas internas de la importación SIRE ni la marca de anticipos)
    observaciones: observacionImprimible(det.observaciones),
    detalleReqCompraId: det.detalleReqCompraId || null,
    ubicacionFisicaDestinoId: datosKardex.ubicacionFisicaId ? Number(datosKardex.ubicacionFisicaId) : null, // ⭐ AGREGAR ESTA LÍNEA
  }));

  // ========================================
  // PASO 8: CREAR MOVIMIENTO DE ALMACÉN (SIN KARDEX - PENDIENTE)
  // ========================================
  const resultado =
    await crearMovimientoAlmacenService.crearMovimientoAlmacenCompleto(
      cabecera,
      detalles,
      usuarioId,
      tx, // Pasar la transacción actual
    );

  // ========================================
  // PASO 9: ACTUALIZAR ORDEN DE COMPRA
  // ========================================
  const ordenActualizada = await tx.ordenCompra.update({
    where: { id },
    data: {
      movIngresoAlmacenId: resultado.movimiento.id,
      // La dirección de destino elegida al generar el kardex pasa a ser la dirección de recepción de almacén de la compra
      direccionRecepcionAlmacenId: datosKardex.dirDestinoId ? BigInt(datosKardex.dirDestinoId) : undefined,
      actualizadoEn: new Date(),
    },
    include: {
      empresa: true,
      tipoDocumento: true,
      proveedor: true,
      detalles: {
        include: {
          producto: true,
        },
      },
    },
  });

  const recepcion = await calcularRecepcionOC(tx, orden.id);
  return {
    orden: ordenActualizada,
    movimientoId: resultado.movimiento.id, // ⭐ RETORNAR ID PARA REDIRECCIÓN
    movimiento: resultado.movimiento,
    avisos,
    recepcionCompleta: recepcion.completa,
  };
};

/**
 * Elimina un ingreso de almacén de la orden (con su kardex y saldos). La orden queda apuntando a su último ingreso restante.
 */
const eliminarIngresoOrdenCompra = async (id, movimientoId) => {
  try {
    return await prisma.$transaction(
      async (tx) => {
        const orden = await tx.ordenCompra.findUnique({ where: { id }, select: { movIngresoAlmacenId: true, numeroDocumento: true } });
        if (!orden) throw new NotFoundError("OrdenCompra no encontrada");
        const ingresos = await tx.movimientoAlmacen.findMany({
          where: { OR: [{ ordenCompraId: id }, ...(orden.movIngresoAlmacenId ? [{ id: orden.movIngresoAlmacenId }] : [])] },
          select: { id: true, numeroDocumento: true },
          orderBy: { id: "asc" },
        });
        const ingreso = ingresos.find((m) => String(m.id) === String(movimientoId));
        if (!ingreso) throw new ValidationError(`El movimiento ${movimientoId} no es un ingreso de la orden ${orden.numeroDocumento || id}.`);
        const restantes = ingresos.filter((m) => String(m.id) !== String(movimientoId));
        const { default: eliminarMovimientoAlmacenService } = await import("../Almacen/eliminarMovimientoAlmacen.service.js");
        await tx.ordenCompra.update({
          where: { id },
          data: { movIngresoAlmacenId: restantes.length ? restantes[restantes.length - 1].id : null, actualizadoEn: new Date() },
        });
        await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(ingreso.id, tx);
        return { eliminado: { id: ingreso.id, numeroDocumento: ingreso.numeroDocumento }, ingresosRestantes: restantes.length };
      },
      { timeout: 60000, maxWait: 10000 },
    );
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P")) throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

const generarKardex = async (id, datosKardex, usuarioId) => {
  try {
    return await prisma.$transaction((tx) => crearKardexIngresoEnTransaccion(tx, id, datosKardex, usuarioId), { timeout: 60000, maxWait: 10000 });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Regenera el kardex con lo que el usuario elige de nuevo en el diálogo: en una sola transacción elimina el movimiento de almacén actual
 * (con su kardex y saldos) y crea el nuevo. Si algo falla (dato faltante, serie inexistente, movimiento que no se puede eliminar),
 * no se cambia nada y el mensaje dice qué corregir.
 */
const regenerarKardexConDatos = async (id, datosKardex, usuarioId) => {
  try {
    return await prisma.$transaction(
      async (tx) => {
        const orden = await tx.ordenCompra.findUnique({ where: { id }, select: { movIngresoAlmacenId: true, numeroDocumento: true } });
        if (!orden) throw new NotFoundError("OrdenCompra no encontrada");
        const ingresos = await tx.movimientoAlmacen.findMany({ where: { ordenCompraId: id }, select: { id: true }, orderBy: { id: "asc" } });
        const idsIngresos = [...new Set([...ingresos.map((m) => String(m.id)), ...(orden.movIngresoAlmacenId ? [String(orden.movIngresoAlmacenId)] : [])])];
        if (idsIngresos.length === 0) {
          throw new ValidationError("La orden no tiene un movimiento de almacén generado: use Generar Kardex.");
        }
        // Con varios ingresos (entregas parciales) se regenera UNO: el que indica el diálogo
        const movimientoId = datosKardex.movimientoId ? String(datosKardex.movimientoId) : idsIngresos.length === 1 ? idsIngresos[0] : null;
        if (!movimientoId) {
          throw new ValidationError(`La orden ${orden.numeroDocumento || id} tiene ${idsIngresos.length} ingresos de almacén: indique cuál desea regenerar.`);
        }
        if (!idsIngresos.includes(movimientoId)) {
          throw new ValidationError(`El movimiento ${movimientoId} no es un ingreso de la orden ${orden.numeroDocumento || id}.`);
        }
        const { default: eliminarMovimientoAlmacenService } = await import("../Almacen/eliminarMovimientoAlmacen.service.js");
        const otroIngreso = idsIngresos.filter((x) => x !== movimientoId).pop();
        await tx.ordenCompra.update({ where: { id }, data: { movIngresoAlmacenId: otroIngreso ? BigInt(otroIngreso) : null, actualizadoEn: new Date() } });
        await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(BigInt(movimientoId), tx);
        return crearKardexIngresoEnTransaccion(tx, id, datosKardex, usuarioId);
      },
      { timeout: 60000, maxWait: 10000 },
    );
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Regenera el kardex de una orden de compra
 * Elimina el movimiento existente y crea uno nuevo
 */
const regenerarKardex = async (id, usuarioId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      // ========================================
      // PASO 1: VALIDAR ORDEN Y MOVIMIENTO EXISTENTE
      // ========================================
      const orden = await tx.ordenCompra.findUnique({
        where: { id },
        include: {
          empresa: true,
          serieDoc: true,
          moneda: { select: { codigoSunat: true } },
          detalles: {
            include: {
              producto: {
                include: {
                  unidadMedida: true,
                },
              },
            },
          },
        },
      });

      if (!orden) throw new NotFoundError("OrdenCompra no encontrada");

      // ✅ Mismos estados que al generar: APROBADA, PARTICIONADA o FACTURADA
      const estadosPermitidosRegenerar = [
        ESTADO_ORDEN_COMPRA.APROBADO,
        ESTADO_ORDEN_COMPRA.PARTICIONADA,
        ESTADO_ORDEN_COMPRA.FACTURADA,
      ];
      if (!estadosPermitidosRegenerar.includes(Number(orden.estadoId))) {
        throw new ValidationError(
          "Solo se puede regenerar kardex de órdenes APROBADAS, PARTICIONADAS o FACTURADAS",
        );
      }

      if (!orden.movIngresoAlmacenId) {
        throw new ValidationError(
          "La orden no tiene movimiento de almacén asociado para regenerar",
        );
      }

      const totalIngresos = await tx.movimientoAlmacen.count({ where: { ordenCompraId: id } });
      if (totalIngresos > 1) {
        throw new ValidationError(
          `La orden ${orden.numeroDocumento || id} tiene ${totalIngresos} ingresos de almacén (entregas parciales): regenérelos de uno en uno desde la orden, eligiendo el ingreso en el diálogo.`,
        );
      }

      // ========================================
      // PASO 1.5: CONSERVAR LO QUE SE ELIGIÓ AL GENERAR (almacén, concepto, lote, fechas, estados, ubicación)
      // ========================================
      const movimientoPrevio = await tx.movimientoAlmacen.findUnique({
        where: { id: orden.movIngresoAlmacenId },
        include: { detalles: { orderBy: { id: "asc" } } },
      });
      const detallePrevioPorProducto = new Map();
      (movimientoPrevio?.detalles || []).forEach((d) => {
        if (!detallePrevioPorProducto.has(Number(d.productoId))) {
          detallePrevioPorProducto.set(Number(d.productoId), d);
        }
      });
      const detallePrevioBase = movimientoPrevio?.detalles?.[0] || null;

      // ========================================
      // PASO 1.7: VALIDAR DIRECCIÓN Y CONCEPTO (ANTES de eliminar nada)
      // ========================================
      // El destino sale del movimiento que se regenera; solo si no lo tenía se usa la dirección de recepción de la orden
      const dirDestinoRegenerar = movimientoPrevio?.dirDestinoId || orden.direccionRecepcionAlmacenId;
      if (!dirDestinoRegenerar) {
        throw new ValidationError(
          "No se puede regenerar: ni el movimiento actual ni la orden tienen dirección de destino. Use el botón Regenerar Kardex de la orden para elegir las direcciones, el almacén y el concepto; se actualizarán en el movimiento y en la compra.",
        );
      }
      const direccion = await tx.direccionEntidad.findUnique({ where: { id: dirDestinoRegenerar } });
      if (!direccion) {
        throw new ValidationError("La dirección de destino del movimiento no existe");
      }

      const conceptoRegenerar = movimientoPrevio?.conceptoMovAlmacenId || direccion.conceptoAlmacenCompraId;
      if (!conceptoRegenerar) {
        throw new ValidationError(
          "No se puede regenerar: el movimiento no tiene concepto y la dirección de destino no tiene concepto de almacén de compra. Elíjalo con el botón Regenerar Kardex de la orden.",
        );
      }

      // ========================================
      // PASO 2: LIBERAR LA REFERENCIA AL MOVIMIENTO (el estado de la orden NO se modifica)
      // ========================================
      await tx.ordenCompra.update({
        where: { id },
        data: {
          movIngresoAlmacenId: null,
          actualizadoEn: new Date(),
        },
      });

      // ========================================
      // PASO 3: ELIMINAR MOVIMIENTO EXISTENTE
      // ========================================
      const { default: eliminarMovimientoAlmacenService } =
        await import("../Almacen/eliminarMovimientoAlmacen.service.js");

      await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(
        orden.movIngresoAlmacenId,
        tx,
      );

      // ========================================
      // PASO 5: OBTENER RESPONSABLE DE ALMACÉN
      // ========================================
      const parametroAprobador = await tx.parametroAprobador.findFirst({
        where: {
          empresaId: orden.empresaId,
          cesado: false,
        },
      });

      if (!parametroAprobador || !parametroAprobador.personalRespId) {
        throw new ValidationError(
          "No se encontró responsable de almacén configurado",
        );
      }

      // ========================================
      // PASO 6: OBTENER SERIE DE DOCUMENTO
      // ========================================
      if (!orden.serieDoc || !orden.serieDoc.serie) {
        throw new ValidationError(
          "La orden de compra no tiene serie configurada",
        );
      }

      // Se conserva el tipo de documento y la serie del movimiento que se regenera (la serie depende del tipo de almacén: 001 materia prima,
      // 002 producto final...); solo si ya no existe o está inactiva se busca por el número de serie de la orden
      const tipoDocumentoRegenerado = movimientoPrevio?.tipoDocumentoId ? Number(movimientoPrevio.tipoDocumentoId) : Number(13); // Vale de ingreso
      const seriePrevia = movimientoPrevio?.serieDocId
        ? await tx.serieDoc.findFirst({ where: { id: movimientoPrevio.serieDocId, activo: true } })
        : null;
      const serieMovAlmacen =
        seriePrevia ||
        (await tx.serieDoc.findFirst({
          where: { empresaId: orden.empresaId, tipoDocumentoId: tipoDocumentoRegenerado, serie: orden.serieDoc.serie, activo: true },
        }));

      if (!serieMovAlmacen) {
        throw new ValidationError(
          `No se encontró una serie activa del vale de ingreso para la empresa ${orden.empresaId} con la serie "${orden.serieDoc.serie}": créela en Series de Documento.`,
        );
      }

      // ========================================
      // PASO 6.5: OBTENER DIRECCIÓN ORIGEN (PROVEEDOR)
      // ========================================
      const direccionOrigenId = await obtenerDireccionProveedor(
        orden.proveedorId,
        tx,
      );

      // ========================================
      // PASO 7: PREPARAR CABECERA DEL MOVIMIENTO
      // ========================================
      const cabecera = {
        empresaId: orden.empresaId,
        tipoDocumentoId: tipoDocumentoRegenerado,
        conceptoMovAlmacenId: conceptoRegenerar,
        serieDocId: serieMovAlmacen.id,
        fechaDocumento: movimientoPrevio?.fechaDocumento || new Date(),
        entidadComercialId: orden.proveedorId,
        estadoDocAlmacenId: Number(30), // PENDIENTE
        esCustodia: false,
        personalRespAlmacen: parametroAprobador.personalRespId,
        dirOrigenId: movimientoPrevio?.dirOrigenId || direccionOrigenId,
        dirDestinoId: dirDestinoRegenerar,
        // La guía del proveedor ya registrada se conserva al regenerar
        numGuiaSunat: movimientoPrevio?.numGuiaSunat || null,
        fechaGuiaSunat: movimientoPrevio?.fechaGuiaSunat || null,
        ordenCompraId: orden.id,
        unidadNegocioId: orden.unidadNegocioId, // ⭐ AGREGAR ESTA LÍNEA
        observaciones: `Ingreso por Orden de Compra ${orden.numeroDocumento} (REGENERADO)`,
      };

      // ========================================
      // PASO 8: PREPARAR DETALLES DEL MOVIMIENTO
      // ========================================
      const fechaActual = new Date();
      const fechaVencimiento = new Date(fechaActual);
      fechaVencimiento.setDate(fechaVencimiento.getDate() + 30);

      // Se reutiliza lo elegido al generar; solo si no existe el movimiento previo se usan valores por defecto
      const detalles = orden.detalles.map((det) => {
        const previo = detallePrevioPorProducto.get(Number(det.productoId)) || detallePrevioBase;
        return {
          productoId: det.productoId,
          cantidad: det.cantidad,
          peso: calcularPesoDetalle(det),
          lote: previo ? previo.lote || "" : "",
          fechaProduccion: previo ? previo.fechaProduccion : fechaActual,
          fechaVencimiento: previo ? previo.fechaVencimiento : fechaVencimiento,
          fechaIngreso: previo?.fechaIngreso || fechaActual,
          nroSerie: previo ? previo.nroSerie || "" : "",
          nroContenedor: previo ? previo.nroContenedor || "" : "",
          estadoMercaderiaId: Number(previo?.estadoMercaderiaId || 6),
          estadoCalidadId: Number(previo?.estadoCalidadId || 10),
          entidadComercialId: orden.proveedorId,
          esCustodia: false,
          empresaId: orden.empresaId,
          ...costosKardexEnSoles(orden, det),
          observaciones: observacionImprimible(det.observaciones),
          detalleReqCompraId: det.detalleReqCompraId || null,
          ubicacionFisicaDestinoId: previo?.ubicacionFisicaDestinoId || null,
        };
      });

      // ========================================
      // PASO 9: CREAR NUEVO MOVIMIENTO CON KARDEX
      // ========================================
      const resultado =
        await crearMovimientoAlmacenService.crearMovimientoAlmacenCompleto(
          cabecera,
          detalles,
          usuarioId,
          tx,
        );

      // ========================================
      // PASO 10: ACTUALIZAR ORDEN CON NUEVO MOVIMIENTO
      // ========================================
      const ordenActualizada = await tx.ordenCompra.update({
        where: { id },
        data: {
          // ✅ NO cambiar estadoId: se conserva el estado de la orden (aprobada, particionada o facturada)
          movIngresoAlmacenId: resultado.movimiento.id,
          actualizadoEn: new Date(),
        },
        include: {
          empresa: true,
          tipoDocumento: true,
          proveedor: true,
          detalles: {
            include: {
              producto: true,
            },
          },
        },
      });

      return {
        orden: ordenActualizada,
        movimiento: resultado.movimiento,
        kardex: resultado.kardex,
        regenerado: true,
      };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};


/**
 * Particionar OrdenCompra: Clona una OC APROBADA en DOS copias idénticas
 * Ambas copias tendrán estado PENDIENTE (38) para poder ser editadas
 * Conserva todos los IDs de referencia y clona cabecera + detalles
 * 
 * PATRÓN IDÉNTICO A partirPreFactura
 * 
 * @param {BigInt} id - ID de la OrdenCompra a particionar
 * @returns {Object} { original, copia1, copia2, mensaje }
 */
const partirOrdenCompra = async (id) => {
  return await prisma.$transaction(async (prisma) => {
    try {
      // ========================================
      // 1. OBTENER ORDEN DE COMPRA ORIGINAL
      // ========================================
      const ordenCompraOriginal = await prisma.ordenCompra.findUnique({
        where: { id },
        include: {
          detalles: true,
        },
      });

      if (!ordenCompraOriginal) {
        throw new NotFoundError("OrdenCompra no encontrada.");
      }

      // ========================================
      // 2. VALIDAR QUE NO HAYA SIDO PARTICIONADA
      // ========================================
      if (ordenCompraOriginal.esParticionada) {
        throw new ValidationError(
          "Esta OrdenCompra ya fue particionada anteriormente. No se puede particionar nuevamente."
        );
      }

      // ========================================
      // 3. VALIDAR QUE ESTÉ APROBADA (estado 39)
      // ========================================
      if (
        !ordenCompraOriginal.estadoId ||
        Number(ordenCompraOriginal.estadoId) !== ESTADO_ORDEN_COMPRA.APROBADO
      ) {
        throw new ValidationError(
          `Solo se pueden particionar OrdenCompra APROBADAS (estado 39). Estado actual: ${ordenCompraOriginal.estadoId}`
        );
      }

      // ========================================
      // 4. MARCAR LA ORIGINAL COMO PARTICIONADA (estado 112)
      // ========================================
      await prisma.ordenCompra.update({
        where: { id },
        data: {
          estadoId: Number(112), // PARTICIONADA
          esParticionada: true,
        },
      });

      // ========================================
      // 5. PREPARAR DATOS BASE PARA CLONACIÓN
      // ========================================
      // Excluir campos UNIQUE y autogenerados
      const {
        id: _,
        detalles,
        codigo,
        numeroDocumento,
        numSerieDoc,
        numCorreDoc,
        fechaCreacion,
        fechaActualizacion,
        creadoEn,
        actualizadoEn,
        ...datosBase
      } = ordenCompraOriginal;

      // ========================================
      // 6. GENERAR CÓDIGOS ÚNICOS PARA AMBAS COPIAS
      // ========================================
      const año = new Date().getFullYear();
      const ultimaOrdenCompra = await prisma.ordenCompra.findFirst({
        where: {
          empresaId: ordenCompraOriginal.empresaId,
          codigo: {
            startsWith: `OC-${año}-`,
          },
        },
        orderBy: { id: "desc" },
      });

      let correlativoBase = 1;
      if (ultimaOrdenCompra) {
        const partes = ultimaOrdenCompra.numeroDocumento.split("-");
        correlativoBase = parseInt(partes[2]) + 1;
      }

      const codigoCopia1 = `OC-${año}-${String(correlativoBase).padStart(6, "0")}`;
      const codigoCopia2 = `OC-${año}-${String(correlativoBase + 1).padStart(6, "0")}`;

      // ========================================
      // 7. CREAR COPIA 1 - Idéntica a la original
      // ========================================

      // Obtener serie y generar nuevo correlativo para COPIA 1
      const serieCopia1 = await prisma.serieDoc.findUnique({
        where: { id: ordenCompraOriginal.serieDocId },
      });

      const nuevoCorrelativoCopia1 = Number(serieCopia1.correlativo) + 1;
      const numSerieCopia1 = String(serieCopia1.serie).padStart(
        serieCopia1.numCerosIzqSerie,
        "0"
      );
      const numCorreCopia1 = String(nuevoCorrelativoCopia1).padStart(
        serieCopia1.numCerosIzqCorre,
        "0"
      );
      const numeroDocumentoCopia1 = `${numSerieCopia1}-${numCorreCopia1}`;

      // Actualizar correlativo en SerieDoc
      await prisma.serieDoc.update({
        where: { id: ordenCompraOriginal.serieDocId },
        data: { correlativo: Number(nuevoCorrelativoCopia1) },
      });

      const dataCopia1 = {
        ...datosBase,
        codigo: codigoCopia1,
        numeroDocumento: numeroDocumentoCopia1,
        numSerieDoc: numSerieCopia1,
        numCorreDoc: numCorreCopia1,
        estadoId: ESTADO_ORDEN_COMPRA.PENDIENTE, // PENDIENTE (para que usuario pueda editar)
        esParticionada: false,
        ordenCompraOrigenId: ordenCompraOriginal.id,
      };

      const copia1 = await prisma.ordenCompra.create({
        data: dataCopia1,
      });

      // ========================================
      // 8. CREAR COPIA 2 - Idéntica a la original
      // ========================================

      // Obtener serie actualizada y generar nuevo correlativo para COPIA 2
      const serieCopia2 = await prisma.serieDoc.findUnique({
        where: { id: ordenCompraOriginal.serieDocId },
      });

      const nuevoCorrelativoCopia2 = Number(serieCopia2.correlativo) + 1;
      const numSerieCopia2 = String(serieCopia2.serie).padStart(
        serieCopia2.numCerosIzqSerie,
        "0"
      );
      const numCorreCopia2 = String(nuevoCorrelativoCopia2).padStart(
        serieCopia2.numCerosIzqCorre,
        "0"
      );
      const numeroDocumentoCopia2 = `${numSerieCopia2}-${numCorreCopia2}`;

      // Actualizar correlativo en SerieDoc
      await prisma.serieDoc.update({
        where: { id: ordenCompraOriginal.serieDocId },
        data: { correlativo: Number(nuevoCorrelativoCopia2) },
      });

      const copia2 = await prisma.ordenCompra.create({
        data: {
          ...datosBase,
          codigo: codigoCopia2,
          numeroDocumento: numeroDocumentoCopia2,
          numSerieDoc: numSerieCopia2,
          numCorreDoc: numCorreCopia2,
          estadoId: ESTADO_ORDEN_COMPRA.PENDIENTE, // PENDIENTE (para que usuario pueda editar)
          esParticionada: false,
          ordenCompraOrigenId: ordenCompraOriginal.id,
        },
      });

      // ========================================
      // 9. CLONAR DETALLES PARA COPIA 1
      // ========================================
      for (const detalle of detalles) {
        const { id: _, ordenCompraId, ...datosDetalle } = detalle;
        await prisma.detalleOrdenCompra.create({
          data: {
            ...datosDetalle,
            ordenCompraId: copia1.id,
          },
        });
      }

      // ========================================
      // 10. CLONAR DETALLES PARA COPIA 2
      // ========================================
      for (const detalle of detalles) {
        const { id: _, ordenCompraId, ...datosDetalle } = detalle;
        await prisma.detalleOrdenCompra.create({
          data: {
            ...datosDetalle,
            ordenCompraId: copia2.id,
          },
        });
      }

      // ========================================
      // 11. RETORNAR RESULTADO
      // ========================================
      return {
        original: ordenCompraOriginal,
        copia1,
        copia2,
        mensaje: `OrdenCompra ${ordenCompraOriginal.codigo} particionada exitosamente. Copias creadas: ${codigoCopia1} y ${codigoCopia2} (Estado: PENDIENTE)`,
      };
    } catch (err) {
      if (err instanceof NotFoundError || err instanceof ValidationError)
        throw err;
      if (err.code && err.code.startsWith("P"))
        throw new DatabaseError("Error de base de datos", err.message);
      throw err;
    }
  });
};

const generarDesdeRequerimiento = async (requerimientoCompraId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const requerimiento = await tx.requerimientoCompra.findUnique({
        where: { id: Number(requerimientoCompraId) },
        include: {
          serieDoc: true,
          detalles: {
            include: {
              producto: true,
              proveedor: true,
            },
          },
        },
      });

      if (!requerimiento) {
        throw new NotFoundError("Requerimiento de Compra no encontrado");
      }

      if (requerimiento.estadoId !== Number(35)) {
        throw new ValidationError(
          "Solo se pueden generar órdenes desde requerimientos aprobados",
        );
      }

      const esCompraDirecta = !requerimiento.esConCotizacion;

      let ordenesGeneradas = [];

      if (esCompraDirecta) {
        const detallesPorProveedor = new Map();

        for (const detalle of requerimiento.detalles) {
          if (!detalle.proveedorId) {
            throw new ValidationError(
              `El detalle del producto ${detalle.producto?.nombre || detalle.productoId
              } no tiene proveedor asignado`,
            );
          }

          const proveedorId = String(detalle.proveedorId);
          if (!detallesPorProveedor.has(proveedorId)) {
            detallesPorProveedor.set(proveedorId, []);
          }
          detallesPorProveedor.get(proveedorId).push(detalle);
        }

        for (const [proveedorId, detalles] of detallesPorProveedor) {
          const orden = await crearOrdenCompraDirecta(
            tx,
            requerimiento,
            Number(proveedorId),
            detalles,
          );
          ordenesGeneradas.push(orden);
        }
      } else {
        const cotizaciones = await tx.cotizacionProveedor.findMany({
          where: {
            requerimientoCompraId: Number(requerimientoCompraId),
          },
          include: {
            detalles: {
              where: {
                esSeleccionadoParaOrdenCompra: true,
              },
              include: {
                producto: true,
                detalleReqCompra: true,
              },
            },
            proveedor: true,
          },
        });

        const itemsPorProveedorMoneda = new Map();

        for (const cotizacion of cotizaciones) {
          if (cotizacion.detalles.length > 0) {
            const key = `${cotizacion.proveedorId}-${cotizacion.monedaId || "null"
              }`;

            if (!itemsPorProveedorMoneda.has(key)) {
              itemsPorProveedorMoneda.set(key, {
                proveedorId: cotizacion.proveedorId,
                monedaId: cotizacion.monedaId,
                detalles: [],
              });
            }

            itemsPorProveedorMoneda
              .get(key)
              .detalles.push(...cotizacion.detalles);
          }
        }

        if (itemsPorProveedorMoneda.size === 0) {
          throw new ValidationError(
            "No hay items seleccionados para generar órdenes de compra",
          );
        }

        for (const [key, data] of itemsPorProveedorMoneda) {
          const orden = await crearOrdenCompraConCotizacion(
            tx,
            requerimiento,
            data.proveedorId,
            data.monedaId,
            data.detalles,
          );
          ordenesGeneradas.push(orden);
        }
      }

      await tx.requerimientoCompra.update({
        where: { id: Number(requerimientoCompraId) },
        data: {
          estadoId: Number(37),
          actualizadoEn: new Date(),
        },
      });

      return ordenesGeneradas;
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

async function crearOrdenCompraDirecta(
  tx,
  requerimiento,
  proveedorId,
  detalles,
) {
  const serieOrden = await tx.serieDoc.findFirst({
    where: {
      tipoDocumentoId: Number(17),
      empresaId: requerimiento.empresaId,
      tipoAlmacenId: requerimiento.serieDoc.tipoAlmacenId,
      serie: requerimiento.serieDoc.serie,
      activo: true,
    },
  });

  if (!serieOrden) {
    throw new ValidationError(
      `No se encontró una serie activa para Orden de Compra con los criterios: ` +
      `empresaId=${requerimiento.empresaId}, tipoAlmacenId=${requerimiento.serieDoc.tipoAlmacenId}, serie=${requerimiento.serieDoc.serie}`,
    );
  }

  const nuevoCorrelativo = Number(serieOrden.correlativo) + 1;
  const numSerie = String(serieOrden.serie).padStart(
    serieOrden.numCerosIzqSerie,
    "0",
  );
  const numCorre = String(nuevoCorrelativo).padStart(
    serieOrden.numCerosIzqCorre,
    "0",
  );
  const numeroDocumento = `${numSerie}-${numCorre}`;

  await tx.serieDoc.update({
    where: { id: serieOrden.id },
    data: { correlativo: Number(nuevoCorrelativo) },
  });

  // La detracción de cada línea se copia de la sugerencia del producto; el usuario la confirma contra la factura del proveedor
  const detraccionesProducto = await detraccionesDeProductos(tx, detalles.map((d) => d.productoId));

  const ordenCompra = await tx.ordenCompra.create({
    data: {
      empresaId: requerimiento.empresaId,
      tipoDocumentoId: Number(17),
      serieDocId: serieOrden.id,
      numSerieDoc: numSerie,
      numCorreDoc: numCorre,
      numeroDocumento,
      fechaDocumento: new Date(),
      requerimientoCompraId: requerimiento.id,
      proveedorId: proveedorId,
      formaPagoId: requerimiento.formaPagoId,
      monedaId: requerimiento.monedaId,
      tipoCambio: requerimiento.tipoCambio,
      fechaEntrega: requerimiento.fechaRequerida,
      solicitanteId: requerimiento.solicitanteId,
      estadoId: ESTADO_ORDEN_COMPRA.PENDIENTE,
      centroCostoId: requerimiento.centroCostoId,
      unidadNegocioId: requerimiento.unidadNegocioId,
      observaciones: requerimiento.observaciones,
      porcentajeIGV: requerimiento.porcentajeIGV,
      esExoneradoAlIGV: requerimiento.esExoneradoAlIGV,
      detalles: {
        create: detalles.map((detalle) => ({
          productoId: detalle.productoId,
          cantidad: detalle.cantidad,
          precioUnitario: detalle.costoUnitario,
          observaciones: detalle.observaciones,
          ...detraccionesProducto.get(String(detalle.productoId)),
        })),
      },
    },
    include: {
      proveedor: true,
      detalles: {
        include: {
          producto: true,
        },
      },
    },
  });

  return ordenCompra;
}

async function crearOrdenCompraConCotizacion(
  tx,
  requerimiento,
  proveedorId,
  monedaId,
  detallesCotizacion,
) {
  const serieOrden = await tx.serieDoc.findFirst({
    where: {
      tipoDocumentoId: Number(17),
      empresaId: requerimiento.empresaId,
      tipoAlmacenId: requerimiento.serieDoc.tipoAlmacenId,
      serie: requerimiento.serieDoc.serie,
      activo: true,
    },
  });

  if (!serieOrden) {
    throw new ValidationError(
      `No se encontró una serie activa para Orden de Compra con los criterios: ` +
      `empresaId=${requerimiento.empresaId}, tipoAlmacenId=${requerimiento.serieDoc.tipoAlmacenId}, serie=${requerimiento.serieDoc.serie}`,
    );
  }

  const nuevoCorrelativo = Number(serieOrden.correlativo) + 1;
  const numSerie = String(serieOrden.serie).padStart(
    serieOrden.numCerosIzqSerie,
    "0",
  );
  const numCorre = String(nuevoCorrelativo).padStart(
    serieOrden.numCerosIzqCorre,
    "0",
  );
  const numeroDocumento = `${numSerie}-${numCorre}`;

  await tx.serieDoc.update({
    where: { id: serieOrden.id },
    data: { correlativo: Number(nuevoCorrelativo) },
  });

  const detraccionesProducto = await detraccionesDeProductos(tx, detallesCotizacion.map((d) => d.productoId));

  const ordenCompra = await tx.ordenCompra.create({
    data: {
      empresaId: requerimiento.empresaId,
      tipoDocumentoId: Number(17),
      serieDocId: serieOrden.id,
      numSerieDoc: numSerie,
      numCorreDoc: numCorre,
      numeroDocumento,
      fechaDocumento: new Date(),
      requerimientoCompraId: requerimiento.id,
      proveedorId: proveedorId,
      formaPagoId: requerimiento.formaPagoId,
      monedaId: monedaId,
      tipoCambio: requerimiento.tipoCambio,
      fechaEntrega: requerimiento.fechaRequerida,
      solicitanteId: requerimiento.solicitanteId,
      estadoId: ESTADO_ORDEN_COMPRA.PENDIENTE,
      centroCostoId: requerimiento.centroCostoId,
      unidadNegocioId: requerimiento.unidadNegocioId,
      observaciones: requerimiento.observaciones,
      porcentajeIGV: requerimiento.porcentajeIGV,
      esExoneradoAlIGV: requerimiento.esExoneradoAlIGV,
      detalles: {
        create: detallesCotizacion.map((detalle) => ({
          productoId: detalle.productoId,
          cantidad: detalle.cantidad,
          precioUnitario: detalle.precioUnitario,
          observaciones: detalle.observaciones,
          ...detraccionesProducto.get(String(detalle.productoId)),
        })),
      },
    },
    include: {
      proveedor: true,
      detalles: {
        include: {
          producto: true,
        },
      },
    },
  });

  return ordenCompra;
}

// ============================================================================
// FUNCIONES AUXILIARES PARA GENERACIÓN AUTOMÁTICA DE IMPUESTOS TRIBUTARIOS
// ============================================================================

/**
 * Genera observación detallada para Detracción de Compra
 * Incluye todos los datos del documento fiscal para trazabilidad completa
 *
 * @param {Object} ordenCompra - OrdenCompra con relaciones (proveedor, moneda, detalles, etc.)
 * @param {Object} totales - Totales calculados (subtotal, IGV, total, montoDetraccion, etc.)
 * @returns {String} - Observación formateada con todos los datos del documento
 */
function generarObservacionDetraccionCompra(ordenCompra, totales) {
  const tipoDoc = ordenCompra.tipoDocumento?.descripcion || 'DOCUMENTO';
  const numeroCompleto = ordenCompra.numeroDocumento || '';

  const fechaEmision = ordenCompra.fechaDocumento
    ? new Date(ordenCompra.fechaDocumento).toLocaleDateString('es-PE')
    : '';
  const fechaVence = ordenCompra.fechaVencimiento
    ? new Date(ordenCompra.fechaVencimiento).toLocaleDateString('es-PE')
    : '';

  const ruc = ordenCompra.proveedor?.numeroDocumento || '';
  const razonSocial = ordenCompra.proveedor?.razonSocial || '';

  const monedaSimbolo = ordenCompra.moneda?.simbolo || 'S/';
  const subtotal = Number(totales.subtotal || 0).toFixed(2);
  const igv = Number(totales.totalIGV || 0).toFixed(2);
  const total = Number(totales.total || 0).toFixed(2);
  const montoDetraccion = Number(totales.montoDetraccion || 0).toFixed(2);
  const porcentaje = Number(totales.porcentajeDetraccion || 0).toFixed(2);

  // Generar detalle de items
  let detalleItems = '';
  if (ordenCompra.detalles && ordenCompra.detalles.length > 0) {
    detalleItems = ordenCompra.detalles
      .map((det) => {
        const producto = det.producto?.nombre || 'Sin descripción';
        const cantidad = Number(det.cantidad || 0).toFixed(2);
        const precio = Number(det.precioUnitario || 0).toFixed(2);
        const unidad = det.producto?.unidadMedida?.codigo || 'UND';
        return `  • ${producto} x ${cantidad} ${unidad} @ ${monedaSimbolo} ${precio}`;
      })
      .join('\n');
  } else {
    detalleItems = '  • Sin items';
  }

  const observacion = `DETRACCIÓN GENERADA AUTOMÁTICAMENTE (COMPRA)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Documento: ${tipoDoc} ${numeroCompleto}
Fecha Emisión: ${fechaEmision}
Fecha Vencimiento: ${fechaVence}

Proveedor:
RUC: ${ruc}
Razón Social: ${razonSocial}

Importes:
Valor Compra: ${monedaSimbolo} ${subtotal}
IGV (18%): ${monedaSimbolo} ${igv}
Total: ${monedaSimbolo} ${total}

Detracción (${porcentaje}%): ${monedaSimbolo} ${montoDetraccion}

Detalle de Items:
${detalleItems}

Generado desde OrdenCompra ${ordenCompra.numeroDocumento}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

  return observacion;
}

/**
 * Genera observación detallada para Retención de Compra
 *
 * @param {Object} ordenCompra - OrdenCompra con relaciones
 * @param {Object} totales - Totales calculados
 * @returns {String} - Observación formateada
 */
function generarObservacionRetencionCompra(ordenCompra, totales) {
  const tipoDoc = ordenCompra.tipoDocumento?.descripcion || 'DOCUMENTO';
  const numeroCompleto = ordenCompra.numeroDocumento || '';

  const fechaEmision = ordenCompra.fechaDocumento
    ? new Date(ordenCompra.fechaDocumento).toLocaleDateString('es-PE')
    : '';
  const fechaVence = ordenCompra.fechaVencimiento
    ? new Date(ordenCompra.fechaVencimiento).toLocaleDateString('es-PE')
    : '';

  const ruc = ordenCompra.proveedor?.numeroDocumento || '';
  const razonSocial = ordenCompra.proveedor?.razonSocial || '';

  const monedaSimbolo = ordenCompra.moneda?.simbolo || 'S/';
  const subtotal = Number(totales.subtotal || 0).toFixed(2);
  const igv = Number(totales.totalIGV || 0).toFixed(2);
  const total = Number(totales.total || 0).toFixed(2);
  const montoRetencion = Number(totales.montoRetencion || 0).toFixed(2);
  const porcentaje = Number(totales.porcentajeRetencion || 0).toFixed(2);

  let detalleItems = '';
  if (ordenCompra.detalles && ordenCompra.detalles.length > 0) {
    detalleItems = ordenCompra.detalles
      .map((det) => {
        const producto = det.producto?.nombre || 'Sin descripción';
        const cantidad = Number(det.cantidad || 0).toFixed(2);
        const precio = Number(det.precioUnitario || 0).toFixed(2);
        const unidad = det.producto?.unidadMedida?.codigo || 'UND';
        return `  • ${producto} x ${cantidad} ${unidad} @ ${monedaSimbolo} ${precio}`;
      })
      .join('\n');
  } else {
    detalleItems = '  • Sin items';
  }

  const observacion = `RETENCIÓN GENERADA AUTOMÁTICAMENTE (COMPRA)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Documento: ${tipoDoc} ${numeroCompleto}
Fecha Emisión: ${fechaEmision}
Fecha Vencimiento: ${fechaVence}

Proveedor (Sujeto a Retención):
RUC: ${ruc}
Razón Social: ${razonSocial}

Importes:
Valor Compra: ${monedaSimbolo} ${subtotal}
IGV (18%): ${monedaSimbolo} ${igv}
Total: ${monedaSimbolo} ${total}

Retención (${porcentaje}%): ${monedaSimbolo} ${montoRetencion}

Detalle de Items:
${detalleItems}

Generado desde OrdenCompra ${ordenCompra.numeroDocumento}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

  return observacion;
}

/**
 * Genera observación detallada para Percepción de Compra
 *
 * @param {Object} ordenCompra - OrdenCompra con relaciones
 * @param {Object} totales - Totales calculados
 * @returns {String} - Observación formateada
 */
function generarObservacionPercepcionCompra(ordenCompra, totales) {
  const tipoDoc = ordenCompra.tipoDocumento?.descripcion || 'DOCUMENTO';
  const numeroCompleto = ordenCompra.numeroDocumento || '';

  const fechaEmision = ordenCompra.fechaDocumento
    ? new Date(ordenCompra.fechaDocumento).toLocaleDateString('es-PE')
    : '';
  const fechaVence = ordenCompra.fechaVencimiento
    ? new Date(ordenCompra.fechaVencimiento).toLocaleDateString('es-PE')
    : '';

  const ruc = ordenCompra.proveedor?.numeroDocumento || '';
  const razonSocial = ordenCompra.proveedor?.razonSocial || '';

  const monedaSimbolo = ordenCompra.moneda?.simbolo || 'S/';
  const subtotal = Number(totales.subtotal || 0).toFixed(2);
  const igv = Number(totales.totalIGV || 0).toFixed(2);
  const total = Number(totales.total || 0).toFixed(2);
  const montoPercepcion = Number(totales.montoPercepcion || 0).toFixed(2);
  const porcentaje = Number(totales.porcentajePercepcion || 0).toFixed(2);

  let detalleItems = '';
  if (ordenCompra.detalles && ordenCompra.detalles.length > 0) {
    detalleItems = ordenCompra.detalles
      .map((det) => {
        const producto = det.producto?.nombre || 'Sin descripción';
        const cantidad = Number(det.cantidad || 0).toFixed(2);
        const precio = Number(det.precioUnitario || 0).toFixed(2);
        const unidad = det.producto?.unidadMedida?.codigo || 'UND';
        return `  • ${producto} x ${cantidad} ${unidad} @ ${monedaSimbolo} ${precio}`;
      })
      .join('\n');
  } else {
    detalleItems = '  • Sin items';
  }

  const observacion = `PERCEPCIÓN GENERADA AUTOMÁTICAMENTE (COMPRA)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Documento: ${tipoDoc} ${numeroCompleto}
Fecha Emisión: ${fechaEmision}
Fecha Vencimiento: ${fechaVence}

Proveedor (Agente de Percepción):
RUC: ${ruc}
Razón Social: ${razonSocial}

Importes:
Valor Compra: ${monedaSimbolo} ${subtotal}
IGV (18%): ${monedaSimbolo} ${igv}
Total: ${monedaSimbolo} ${total}

Percepción (${porcentaje}%): ${monedaSimbolo} ${montoPercepcion}

Detalle de Items:
${detalleItems}

Generado desde OrdenCompra ${ordenCompra.numeroDocumento}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

  return observacion;
}

/**
 * Crea o regenera registro de Detracción desde OrdenCompra
 * 
 * REGLA DE REGENERACIÓN:
 * - Solo se regenera si importePagado = 0
 * - Si importePagado > 0, se preserva el registro existente
 * 
 * @param {Object} ordenCompra - OrdenCompra con todas las relaciones necesarias
 * @param {Object} totales - Totales calculados (incluye montoDetraccion, porcentajeDetraccion, etc.)
 * @param {Object} tx - Transacción de Prisma
 * @param {BigInt} personalId - ID del Personal que está generando la CxP
 */
async function crearDetraccionDesdeOrdenCompra(ordenCompra, totales, tx, personalId) {


  // 1. Buscar detracción existente
  const existente = await tx.detraccion.findUnique({
    where: { ordenCompraId: ordenCompra.id }
  });

  // 2. Validar si se puede regenerar
  if (existente) {

    // ⭐ ÚNICA VALIDACIÓN: importePagado > 0
    if (existente.importePagado > 0) {
      return; // ❌ NO regenerar (tiene pagos)
    }
    // ✅ importePagado = 0 → ELIMINAR para recrear
    await tx.detraccion.delete({
      where: { id: existente.id }
    });
  }

  // 3. Obtener cuenta Banco de la Nación del proveedor para detracciones
  // ⚠️ NOTA: En CxP, la cuenta BN es del PROVEEDOR, no de la empresa
  // El proveedor puede tener su cuenta BN registrada en EntidadComercial.cuentaBNSunat
  // pero NO en CuentaCorriente (que solo almacena cuentas de la empresa)
  // Por ahora, dejamos cuentaBNSunatProveedorId en null
  // TODO: Implementar campo cuentaBNSunat en EntidadComercial si se requiere
  const cuentaBNProveedor = null;

  // 4. Generar observación detallada
  const observacion = generarObservacionDetraccionCompra(ordenCompra, totales);

  // 5. CREAR nueva detracción
  const nuevaDetraccion = await tx.detraccion.create({
    data: {
      // DOCUMENTO ORIGEN
      empresaId: ordenCompra.empresaId,
      ordenCompraId: ordenCompra.id,
      origenOperacionComprasVentas: true, // true = COMPRA
      entidadComercialId: ordenCompra.proveedorId,

      // TIPO Y TASA
      tipoDetraccionId: totales.tipoDetraccionId,
      tasaDetraccion: totales.porcentajeDetraccion,

      // DOCUMENTO
      tipoDocumentoId: ordenCompra.tipoDocumentoId,
      numeroDocumento: ordenCompra.numeroDocumento,
      fechaEmision: ordenCompra.fechaDocumento,

      // ⭐ MONTOS Y SALDO (CRÍTICO)
      monedaId: ordenCompra.monedaId,
      importeTotal: totales.total, // Total del documento original
      importeRequerido: totales.montoDetraccion, // Monto a detraer (FIJO)
      importePagado: 0,
      saldoPendiente: totales.montoDetraccion,

      // ESTADO Y CONTABILIDAD
      estadoPagoId: ESTADOS_DETRACCION.PENDIENTE, // 126
      periodoContableId: ordenCompra.periodoContableId,
      fechaContable: ordenCompra.fechaContable,

      // CUENTA BANCO NACIÓN DEL PROVEEDOR
      cuentaBNSunatProveedorId: cuentaBNProveedor?.id || null,

      // AUDITORÍA
      observaciones: observacion,
      creadoPor: personalId,
      actualizadoPor: personalId
    }
  });

}

/**
 * Crea o regenera registro de Retención desde OrdenCompra
 * 
 * REGLA DE REGENERACIÓN:
 * - Solo se regenera si importePagado = 0
 * 
 * @param {Object} ordenCompra - OrdenCompra con todas las relaciones necesarias
 * @param {Object} totales - Totales calculados
 * @param {Object} tx - Transacción de Prisma
 * @param {BigInt} personalId - ID del Personal que está generando la CxP
 */
async function crearRetencionDesdeOrdenCompra(ordenCompra, totales, tx, personalId) {


  const existente = await tx.retencion.findUnique({
    where: { ordenCompraId: ordenCompra.id }
  });

  if (existente) {
    if (existente.importePagado > 0) return; // ❌ NO regenerar
    await tx.retencion.delete({ where: { id: existente.id } });
  }

  const observacion = generarObservacionRetencionCompra(ordenCompra, totales);

  // Tipo de retención del catálogo SUNAT: se asigna solo si hay UNA coincidencia activa con la tasa (p. ej. "TASA GENERAL 3%");
  // si hay varias o ninguna queda sin tipo y se elige al registrar el comprobante, como antes
  const tiposPorTasa = await tx.tipoRetencionPercepcion.findMany({
    where: { tipo: "RETENCION", activo: true, tasa: Number(totales.porcentajeRetencion) },
    select: { id: true },
  });
  const tipoRetencionId = tiposPorTasa.length === 1 ? tiposPorTasa[0].id : null;

  await tx.retencion.create({
    data: {
      empresaId: ordenCompra.empresaId,
      ordenCompraId: ordenCompra.id,
      origenOperacionComprasVentas: true, // true = COMPRA
      entidadComercialId: ordenCompra.proveedorId,
      tasaRetencion: totales.porcentajeRetencion,
      ...(tipoRetencionId ? { tipoRetencionId } : {}),
      tipoDocumentoId: ordenCompra.tipoDocumentoId,
      numeroDocumento: ordenCompra.numeroDocumento,
      fechaEmision: ordenCompra.fechaDocumento,
      monedaId: ordenCompra.monedaId,
      importeTotal: totales.total,
      importeRequerido: totales.montoRetencion,
      importePagado: 0,
      saldoPendiente: totales.montoRetencion,
      estadoPagoId: ESTADOS_RETENCION.PENDIENTE, // 129
      periodoContableId: ordenCompra.periodoContableId,
      fechaContable: ordenCompra.fechaContable,
      observaciones: observacion,
      creadoPor: personalId,
      actualizadoPor: personalId
    }
  });
}

/**
 * Crea o regenera registro de Percepción desde OrdenCompra
 * 
 * REGLA DE REGENERACIÓN:
 * - Solo se regenera si importePagado = 0
 * 
 * @param {Object} ordenCompra - OrdenCompra con relaciones
 * @param {Object} totales - Totales calculados
 * @param {Object} tx - Transacción de Prisma
 * @param {BigInt} personalId - ID del Personal que está generando la CxP
 */
async function crearPercepcionDesdeOrdenCompra(ordenCompra, totales, tx, personalId) {


  const existente = await tx.percepcion.findUnique({
    where: { ordenCompraId: ordenCompra.id }
  });

  if (existente) {

    if (existente.importePagado > 0) return; // ❌ NO regenerar
    await tx.percepcion.delete({ where: { id: existente.id } });
  }

  const observacion = generarObservacionPercepcionCompra(ordenCompra, totales);

  await tx.percepcion.create({
    data: {
      empresaId: ordenCompra.empresaId,
      ordenCompraId: ordenCompra.id,
      origenOperacionComprasVentas: true, // true = COMPRA
      entidadComercialId: ordenCompra.proveedorId,
      tasaPercepcion: totales.porcentajePercepcion,
      tipoDocumentoId: ordenCompra.tipoDocumentoId,
      numeroDocumento: ordenCompra.numeroDocumento,
      fechaEmision: ordenCompra.fechaDocumento,
      monedaId: ordenCompra.monedaId,
      importeTotal: totales.total,
      importeRequerido: totales.montoPercepcion,
      importePagado: 0,
      saldoPendiente: totales.montoPercepcion,
      estadoPagoId: ESTADOS_PERCEPCION.PENDIENTE, // 132
      periodoContableId: ordenCompra.periodoContableId,
      fechaContable: ordenCompra.fechaContable,
      observaciones: observacion,
      creadoPor: personalId,
      actualizadoPor: personalId
    }
  });
}

/**
 * Generar CuentaPorPagar desde OrdenCompra
 * Crea una CxP y actualiza el estado de la OC a FACTURADA (113)
 * 
 * PATRÓN BASADO EN facturarPreFacturaBlanca y facturarPreFacturaNegra
 * 
 * @param {BigInt} ordenCompraId - ID de la OrdenCompra
 * @returns {Object} { ordenCompra, cuentaPorPagar }
 */
const generarCuentaPorPagar = async (ordenCompraId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      // ========================================
      // 1. OBTENER ORDEN DE COMPRA CON RELACIONES
      // ========================================
      const ordenCompra = await tx.ordenCompra.findUnique({
        where: { id: ordenCompraId },
        include: {
          proveedor: true,
          moneda: true,
          empresa: true,
          periodoContable: true,
          tipoDocumento: true,
          detalles: {
            include: {
              producto: true,
            },
          },
        },
      });

      if (!ordenCompra) {
        throw new NotFoundError("OrdenCompra no encontrada");
      }

      // ========================================
      // 2. VALIDACIONES DE ESTADO Y CONDICIONES
      // ========================================

      // Validar estado: debe ser APROBADA (39) o superior
      const estadoActual = Number(ordenCompra.estadoId);
      if (estadoActual < ESTADO_ORDEN_COMPRA.APROBADO) {
        throw new ValidationError(
          `Solo se pueden generar CxP desde OrdenCompra en estado APROBADA (39) o superior. Estado actual: ${estadoActual}`
        );
      }

      // ⭐ NOTA DE CRÉDITO: no genera CxP (ni se regenera si está aplicada); un documento con NC aplicada tampoco se regenera
      const esNotaCredito = esOrdenCompraNotaCredito(ordenCompra);
      await validarRegeneracionConCanjeNC(tx, ordenCompra, esNotaCredito);
      if (esNotaCredito) {
        return await emitirNotaCreditoSinCxP(tx, ordenCompra);
      }

      // Buscar CxP existente directamente
      const cxpExistente = await tx.cuentaPorPagar.findUnique({
        where: { ordenCompraId: ordenCompraId }
      });

      if (cxpExistente) {
        // Validar que NO tenga pagos
        const montoPagado = Number(cxpExistente.montoPagado) || 0;
        if (montoPagado > 0) {
          throw new ValidationError(
            `No se puede regenerar la CxP porque ya tiene pagos registrados (${montoPagado.toFixed(2)})`
          );
        }

        // Eliminar CxP existente para regenerar
        await tx.cuentaPorPagar.delete({
          where: { id: cxpExistente.id }
        });
      }



      // ========================================
      // 3. BUSCAR ESTADO PENDIENTE PARA CXP (ID 106)
      // ========================================
      const estadoPendiente = await tx.estadoMultiFuncion.findFirst({
        where: {
          id: Number(106), // PENDIENTE - CUENTAS POR PAGAR
        },
      });

      if (!estadoPendiente) {
        throw new ValidationError(
          "No se encontró el estado PENDIENTE (ID 106) para CuentaPorPagar"
        );
      }

      // ========================================
      // 4. DETECTAR SI ES SALDO INICIAL
      // ========================================
      const esSaldoInicial = ordenCompra.tipoDocumento?.codigo === "SI-CXP";

      // ========================================
      // 5. OBTENER O CALCULAR MONTOS
      // ========================================
      let montoFinal;

      // Si la OC tiene total calculado, usarlo directamente
      if (ordenCompra.total && Number(ordenCompra.total) > 0) {
        montoFinal = Number(ordenCompra.total);

        // Para Saldos Iniciales, restar pagos previos
        if (esSaldoInicial) {
          const pagosPreviosSI = Number(ordenCompra.pagosPreviosSI) || 0;
          montoFinal = montoFinal - pagosPreviosSI;
        }
      } else {
        // Fallback: Si no tiene total (OC antiguas), calcular desde detalles
        if (!ordenCompra.detalles || ordenCompra.detalles.length === 0) {
          montoFinal = 0;
        } else {

          // Calcular desde detalles
          const subtotal = ordenCompra.detalles.reduce((sum, detalle) => {
            const cantidad = Number(detalle.cantidad || 0);
            const precioUnitario = Number(detalle.precioUnitario || 0);
            return sum + (cantidad * precioUnitario);
          }, 0);

          const pagosPreviosSI = Number(ordenCompra.pagosPreviosSI) || 0;
          const subtotalNeto = subtotal - pagosPreviosSI;
          const porcentajeIGV = Number(ordenCompra.porcentajeIGV) || 0;
          const igvNeto = ordenCompra.esExoneradoAlIGV
            ? 0
            : subtotalNeto * (porcentajeIGV / 100);
          montoFinal = subtotalNeto + igvNeto;
        }
      }

      // ========================================
      // 6. OBTENER IMPUESTOS YA CALCULADOS DE LA ORDENCOMPRA
      // ========================================
      // ⭐ ÚNICA FUENTE DE VERDAD: Los impuestos ya fueron calculados
      // por calcularTotalesEImpuestos() y están almacenados en la OrdenCompra.
      // NO recalcular aquí para evitar inconsistencias.


      // Calcular subtotal e IGV para el objeto totales
      const subtotal = ordenCompra.detalles?.reduce((sum, detalle) => {
        const cantidad = Number(detalle.cantidad || 0);
        const precioUnitario = Number(detalle.precioUnitario || 0);
        return sum + (cantidad * precioUnitario);
      }, 0) || 0;

      const porcentajeIGV = Number(ordenCompra.porcentajeIGV) || 0;
      const totalIGV = ordenCompra.esExoneradoAlIGV ? 0 : subtotal * (porcentajeIGV / 100);

      // Objeto totales para las funciones de creación
      // ⭐ MAPEO: OrdenCompra usa aplicaDetraccion/montoDetraccion
      //           CuentaPorPagar usa tieneDetraccion/montoDetraccionTotal
      const totales = {
        subtotal,
        totalIGV,
        total: montoFinal,
        // Detracción - Mapear nombres de OrdenCompra a formato esperado
        tieneDetraccion: ordenCompra.aplicaDetraccion || false,
        montoDetraccion: Number(ordenCompra.montoDetraccion) || 0,
        porcentajeDetraccion: Number(ordenCompra.porcentajeDetraccion) || null,
        tipoDetraccionId: ordenCompra.tipoDetraccionId || null,
        // Retención
        tieneRetencion: ordenCompra.aplicaRetencion || false,
        montoRetencion: Number(ordenCompra.montoRetencion) || 0,
        porcentajeRetencion: Number(ordenCompra.porcentajeRetencion) || null,
        // Percepción
        tienePercepcion: ordenCompra.aplicaPercepcion || false,
        montoPercepcion: Number(ordenCompra.montoPercepcion) || 0,
        porcentajePercepcion: Number(ordenCompra.porcentajePercepcion) || null
      };

  

      // ========================================
      // 7. CREAR REGISTROS DE IMPUESTOS TRIBUTARIOS
      // ========================================
      // Obtener personalId del usuario que está generando (si existe)
      const personalId = ordenCompra.creadoPor || null;

      // Crear Detracción si aplica
      if (totales.tieneDetraccion && totales.montoDetraccion > 0) {
        await crearDetraccionDesdeOrdenCompra(ordenCompra, totales, tx, personalId);
      }

      // Crear Retención si aplica
      if (totales.tieneRetencion && totales.montoRetencion > 0) {
        await crearRetencionDesdeOrdenCompra(ordenCompra, totales, tx, personalId);
      }

      // Crear Percepción si aplica
      if (totales.tienePercepcion && totales.montoPercepcion > 0) {
        await crearPercepcionDesdeOrdenCompra(ordenCompra, totales, tx, personalId);
      }

      // Variables para la CxP
      const tieneDetraccion = totales.tieneDetraccion;
      const montoDetraccion = totales.montoDetraccion;
      const porcentajeDetraccion = totales.porcentajeDetraccion;

      const tieneRetencion = totales.tieneRetencion;
      const montoRetencion = totales.montoRetencion;
      const porcentajeRetencion = totales.porcentajeRetencion;

      const tienePercepcion = totales.tienePercepcion;
      const montoPercepcion = totales.montoPercepcion;
      const porcentajePercepcion = totales.porcentajePercepcion;

      // ========================================
      // 8. CREAR CUENTA POR PAGAR
      // ========================================
      const cuentaPorPagar = await tx.cuentaPorPagar.create({
        data: {
          // ORIGEN DEL DOCUMENTO
          ordenCompraId: ordenCompra.id,
          empresaId: ordenCompra.empresaId,
          proveedorId: ordenCompra.proveedorId,

          // DOCUMENTO
          numeroOrdenCompra: ordenCompra.numeroDocumento,
          fechaEmision: ordenCompra.fechaDocumento || new Date(),
          fechaVencimiento: ordenCompra.fechaVencimiento || new Date(),

          // MONTOS ALMACENADOS
          montoTotal: montoFinal,
          montoPagado: 0,
          saldoPendiente: montoFinal,

          // DETRACCIÓN SPOT (SUNAT PERÚ) - TOTALES
          tieneDetraccion,
          montoDetraccionTotal: montoDetraccion,
          porcentajeDetraccion,

          // RETENCIÓN (SUNAT PERÚ) - TOTALES
          tieneRetencion,
          montoRetencionTotal: montoRetencion,
          porcentajeRetencion,

          // PERCEPCIÓN (SUNAT PERÚ) - TOTALES
          tienePercepcion,
          montoPercepcionTotal: montoPercepcion,
          porcentajePercepcion,

          // FLAGS ESPECIALES
          esSaldoInicial,
          esGerencial: ordenCompra.esGerencial || false,

          // MONEDA Y TIPO DE COMPRA
          monedaId: ordenCompra.monedaId || 1,
          esContado: ordenCompra.formaPagoId ? false : true, // Si no tiene forma de pago, es contado
          estadoId: estadoPendiente.id,
          observaciones: esSaldoInicial
            ? `Saldo Inicial CxP - ${ordenCompra.proveedor.razonSocial}`
            : `CxP ${ordenCompra.esGerencial ? 'Negra' : 'Blanca'} generada desde OrdenCompra ${ordenCompra.numeroDocumento || 'SIN-NUMERO'}`,

          // INTEGRACIÓN CONTABLE - HEREDADO DE ORDENCOMPRA
          fechaContable: ordenCompra.fechaContable,
          periodoContableId: ordenCompra.periodoContableId,
        },
      });

      // ========================================
      // 9. ACTUALIZAR ORDEN DE COMPRA A FACTURADA (113)
      // ========================================
      const ordenCompraActualizada = await tx.ordenCompra.update({
        where: { id: ordenCompraId },
        data: {
          estadoId: ESTADO_ORDEN_COMPRA.FACTURADA, // FACTURADA
          facturado: true,
        },
        include: {
          proveedor: true,
          moneda: true,
          empresa: true,
          cuentaPorPagar: true,
        },
      });

      // ========================================
      // 10. RETORNAR RESULTADO
      // ========================================
      // Aviso (no bloquea): la factura suele llegar al final, cuando ya se recibió todo; si faltan cantidades por recibir se avisa
      let avisoRecepcion = "";
      const recepcionFinal = await calcularRecepcionOC(tx, ordenCompraId);
      if (recepcionFinal.movimientos.length > 0 && !recepcionFinal.completa) {
        const faltantes = recepcionFinal.lineas.filter((l) => l.pendiente > TOLERANCIA_CANTIDAD);
        avisoRecepcion = ` AVISO: a la orden aún le falta recibir mercadería (${faltantes.map((l) => `${l.descripcion}: ${l.pendiente}`).join("; ")}). Revise la recepción de la orden.`;
      }
      return {
        ordenCompra: ordenCompraActualizada,
        cuentaPorPagar,
        mensaje: `CuentaPorPagar ${ordenCompra.esGerencial ? 'NEGRA' : 'BLANCA'} generada exitosamente para OrdenCompra ${ordenCompra.numeroDocumento}. Monto: ${montoFinal.toFixed(2)}${avisoRecepcion}`,
      };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError(`Error BD: ${err.code} - ${err.message}`, err.message);
    }
    throw err;
  }
};

// ════════════════════════════════════════════════════════════
// NOTAS DE CRÉDITO (COMPRAS): SIN CxP + CANJE (APLICACIÓN) AL DOCUMENTO AFECTO
// ════════════════════════════════════════════════════════════
// Una NC NO genera cuenta por pagar. Se "aplica" al documento afecto como un pago con medio
// CANJE-NC (sin movimiento de caja): baja su saldo y se regeneran sus documentos de
// detracción/retención/percepción sobre el nuevo total. Solo una NC por documento y solo si
// el documento no tiene ningún pago.

const MEDIO_PAGO_CANJE_NC = 10; // MedioPago "CANJE-NC" (CANJE POR NC)
const redondear2NC = (valor) => Math.round(Number(valor) * 100) / 100;

const ESTADOS_NC_APLICABLES = [
  ESTADO_ORDEN_COMPRA.APROBADO,
  ESTADO_ORDEN_COMPRA.KARDEX_GENERADO,
  ESTADO_ORDEN_COMPRA.FACTURADA,
];
const NOMBRES_ESTADO_NC = {
  [ESTADO_ORDEN_COMPRA.PENDIENTE]: "PENDIENTE",
  [ESTADO_ORDEN_COMPRA.ANULADO]: "ANULADA",
  [ESTADO_ORDEN_COMPRA.PARTICIONADA]: "PARTICIONADA",
};

/** Motivo por el que el estado de la NC no permite aplicarla (null si lo permite). */
const motivoEstadoNoAplicable = (estadoId) =>
  ESTADOS_NC_APLICABLES.includes(Number(estadoId))
    ? null
    : `La nota de crédito está ${NOMBRES_ESTADO_NC[Number(estadoId)] || `en estado ${Number(estadoId)}`}. Debe estar aprobada para poder aplicarse.`;

const esOrdenCompraNotaCredito = (ordenCompra) =>
  Number(ordenCompra.tipoDocumentoFinalId || ordenCompra.tipoDocumentoId) === Number(TIPO_DOC_ID.NOTA_CREDITO);

/**
 * Una NC aplicada fija los montos del documento afecto: ni la NC ni su documento afecto se regeneran
 * mientras la aplicación exista (hay que revertirla primero).
 */
const validarRegeneracionConCanjeNC = async (tx, ordenCompra, esNotaCredito) => {
  if (esNotaCredito) {
    const aplicada = await tx.pagoCuentaPorPagar.findUnique({
      where: { notaCreditoOrdenCompraId: ordenCompra.id },
      select: { id: true },
    });
    if (aplicada) {
      throw new ValidationError(
        "La nota de crédito ya está aplicada a su documento afecto. Revierta la aplicación antes de regenerarla.",
      );
    }
    return;
  }
  const canje = await tx.pagoCuentaPorPagar.findFirst({
    where: { cuentaPorPagar: { ordenCompraId: ordenCompra.id }, notaCreditoOrdenCompraId: { not: null } },
    select: { id: true },
  });
  if (canje) {
    throw new ValidationError(
      "El documento tiene una nota de crédito aplicada. Revierta la aplicación antes de regenerarlo.",
    );
  }
};

/** Una NC aplicada no se anula, elimina ni reactiva: primero hay que revertir su aplicación. */
const validarNotaCreditoNoAplicada = async (db, ordenCompraId) => {
  const aplicada = await db.pagoCuentaPorPagar.findUnique({
    where: { notaCreditoOrdenCompraId: ordenCompraId },
    select: { id: true },
  });
  if (aplicada) {
    throw new ValidationError(
      "La nota de crédito está aplicada a su documento afecto. Revierta la aplicación antes de anularla, eliminarla o reactivarla.",
    );
  }
  // Si la nota movió el almacén (salida al costo de la factura o ajuste de costo del ingreso), ese movimiento se revierte antes: si no, el stock
  // quedaría corregido por una nota que ya no existe.
  const salida = await db.movimientoAlmacen.findFirst({
    where: { ordenCompraId, conceptoMovAlmacen: { tipoMovimientoId: 3 } },
    select: { numeroDocumento: true },
  });
  const ajuste = salida ? null : await db.movimientoAlmacen.findFirst({ where: { observaciones: { contains: `[NC#${ordenCompraId} ` } }, select: { numeroDocumento: true } });
  if (salida || ajuste) {
    throw new ValidationError(
      `La nota de crédito movió el almacén (${(salida || ajuste).numeroDocumento}). Revierta primero su movimiento de almacén en el panel "Almacén de la nota de crédito" antes de anularla, eliminarla o reactivarla.`,
    );
  }
};

/**
 * Emite/regenera una NC SIN cuenta por pagar. Si la NC tenía una CxP de la lógica anterior
 * y no tiene pagos, se elimina (una sola verdad: la NC nunca tiene CxP).
 */
const emitirNotaCreditoSinCxP = async (tx, ordenCompra) => {
  const cxpExistente = await tx.cuentaPorPagar.findUnique({
    where: { ordenCompraId: ordenCompra.id },
    include: { _count: { select: { pagos: true } } },
  });
  if (cxpExistente) {
    if (cxpExistente._count.pagos > 0) {
      throw new ValidationError(
        "La nota de crédito tiene una cuenta por pagar con pagos registrados. Revise y elimine esos pagos antes de regenerarla.",
      );
    }
    await tx.cuentaPorPagar.delete({ where: { id: cxpExistente.id } });
  }

  const ordenCompraActualizada = await tx.ordenCompra.update({
    where: { id: ordenCompra.id },
    data: { estadoId: ESTADO_ORDEN_COMPRA.FACTURADA, facturado: true },
    include: { proveedor: true, moneda: true, empresa: true, cuentaPorPagar: true },
  });

  return {
    ordenCompra: ordenCompraActualizada,
    cuentaPorPagar: null,
    mensaje: `Nota de crédito ${ordenCompra.numeroDocumento} registrada sin cuenta por pagar`,
  };
};

/** Detracción, retención o percepción del documento ya pagadas: no se puede aplicar ni revertir la NC. */
const validarImpuestosSinPagos = async (tx, ordenCompraId) => {
  const [detraccion, retencion, percepcion] = await Promise.all([
    tx.detraccion.findUnique({ where: { ordenCompraId }, select: { importePagado: true } }),
    tx.retencion.findUnique({ where: { ordenCompraId }, select: { importePagado: true } }),
    tx.percepcion.findUnique({ where: { ordenCompraId }, select: { importePagado: true } }),
  ]);
  const pagado = [detraccion, retencion, percepcion].some((d) => d && Number(d.importePagado) > 0);
  if (pagado) {
    throw new ValidationError(
      "La detracción, retención o percepción del documento afecto ya tiene pagos: no se puede aplicar ni revertir la nota de crédito.",
    );
  }
};

/**
 * Regenera (o elimina si dejaron de aplicar) la Detracción, Retención y Percepción del documento
 * afecto con los impuestos recalculados. Usa las mismas funciones de la generación normal de la CxP.
 */
const regenerarImpuestosDocumentoAfecto = async (tx, afecto, impuestos, personalId) => {
  const base = {
    subtotal: Number(impuestos.subtotal || 0),
    totalIGV: Number(impuestos.totalIGV || 0),
    total: Number(impuestos.total || 0),
  };

  if (impuestos.aplicaDetraccion && Number(impuestos.montoDetraccion) > 0) {
    await crearDetraccionDesdeOrdenCompra(
      afecto,
      {
        ...base,
        montoDetraccion: Number(impuestos.montoDetraccion),
        porcentajeDetraccion: impuestos.porcentajeDetraccion,
        tipoDetraccionId: impuestos.tipoDetraccionId,
      },
      tx,
      personalId,
    );
  } else {
    await tx.detraccion.deleteMany({ where: { ordenCompraId: afecto.id } });
  }

  if (impuestos.aplicaRetencion && Number(impuestos.montoRetencion) > 0) {
    await crearRetencionDesdeOrdenCompra(
      afecto,
      {
        ...base,
        montoRetencion: Number(impuestos.montoRetencion),
        porcentajeRetencion: impuestos.porcentajeRetencion,
      },
      tx,
      personalId,
    );
  } else {
    await tx.retencion.deleteMany({ where: { ordenCompraId: afecto.id } });
  }

  if (impuestos.aplicaPercepcion && Number(impuestos.montoPercepcion) > 0) {
    await crearPercepcionDesdeOrdenCompra(
      afecto,
      {
        ...base,
        montoPercepcion: Number(impuestos.montoPercepcion),
        porcentajePercepcion: impuestos.porcentajePercepcion,
      },
      tx,
      personalId,
    );
  } else {
    await tx.percepcion.deleteMany({ where: { ordenCompraId: afecto.id } });
  }
};

/** Datos de impuestos de la CxP a partir de los impuestos recalculados. */
const datosImpuestosCxP = (impuestos) => ({
  tieneDetraccion: Boolean(impuestos.aplicaDetraccion),
  montoDetraccionTotal: impuestos.montoDetraccion ? Number(impuestos.montoDetraccion) : 0,
  porcentajeDetraccion: impuestos.porcentajeDetraccion ? Number(impuestos.porcentajeDetraccion) : null,
  tieneRetencion: Boolean(impuestos.aplicaRetencion),
  montoRetencionTotal: impuestos.montoRetencion ? Number(impuestos.montoRetencion) : 0,
  porcentajeRetencion: impuestos.porcentajeRetencion ? Number(impuestos.porcentajeRetencion) : null,
  tienePercepcion: Boolean(impuestos.aplicaPercepcion),
  montoPercepcionTotal: impuestos.montoPercepcion ? Number(impuestos.montoPercepcion) : 0,
  porcentajePercepcion: impuestos.porcentajePercepcion ? Number(impuestos.porcentajePercepcion) : null,
});

const includeDocumentoAfectoNC = {
  proveedor: true,
  moneda: true,
  empresa: true,
  tipoDocumento: true,
  tipoDocumentoFinal: true,
  detalles: { include: { producto: { include: { unidadMedida: true } } } },
  cuentaPorPagar: { include: { pagos: true } },
};

const obtenerPersonalIdNC = async (tx, usuarioId) => {
  if (!usuarioId) return null;
  const usuario = await tx.usuario.findUnique({ where: { id: usuarioId }, select: { personalId: true } });
  return usuario?.personalId || null;
};

/**
 * Aplica una NC de compra a su documento afecto (canje): crea el pago CANJE-NC, baja el saldo de la
 * CxP y regenera la detracción/retención/percepción sobre el nuevo total.
 * @param {Number} notaCreditoId - ID de la OrdenCompra que es Nota de Crédito
 * @param {Number} usuarioId - Usuario que ejecuta
 */
const aplicarNotaCredito = async (notaCreditoId, usuarioId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const nc = await tx.ordenCompra.findUnique({
        where: { id: notaCreditoId },
        include: { pagoCanjeNC: true },
      });
      if (!nc) throw new NotFoundError("Nota de crédito no encontrada");
      if (!esOrdenCompraNotaCredito(nc)) {
        throw new ValidationError("El documento no es una nota de crédito");
      }
      const motivoEstado = motivoEstadoNoAplicable(nc.estadoId);
      if (motivoEstado) throw new ValidationError(motivoEstado);
      if (nc.pagoCanjeNC) {
        throw new ValidationError("La nota de crédito ya está aplicada a su documento afecto");
      }
      if (!nc.dcmtoAfectoNCNDId) {
        throw new ValidationError(
          "Seleccione el documento afecto con el buscador para poder aplicar la nota de crédito (los documentos digitados a mano no se pueden aplicar)",
        );
      }

      const afecto = await tx.ordenCompra.findUnique({
        where: { id: nc.dcmtoAfectoNCNDId },
        include: includeDocumentoAfectoNC,
      });
      if (!afecto) throw new NotFoundError("Documento afecto no encontrado");

      const tipoAfecto = Number(afecto.tipoDocumentoFinalId || afecto.tipoDocumentoId);
      if (tipoAfecto === Number(TIPO_DOC_ID.NOTA_CREDITO) || tipoAfecto === Number(TIPO_DOC_ID.NOTA_DEBITO)) {
        throw new ValidationError("El documento afecto no puede ser una nota de crédito o de débito");
      }
      if (Number(afecto.empresaId) !== Number(nc.empresaId)) {
        throw new ValidationError("La nota de crédito y el documento afecto deben ser de la misma empresa");
      }
      if (Number(afecto.proveedorId) !== Number(nc.proveedorId)) {
        throw new ValidationError("La nota de crédito y el documento afecto deben ser del mismo proveedor");
      }
      if (Number(afecto.monedaId) !== Number(nc.monedaId)) {
        throw new ValidationError("La nota de crédito y el documento afecto deben estar en la misma moneda");
      }
      if (Boolean(afecto.esGerencial) !== Boolean(nc.esGerencial)) {
        throw new ValidationError("La nota de crédito y el documento afecto deben ser del mismo tipo (fiscal o gerencial)");
      }

      const cxp = afecto.cuentaPorPagar;
      if (!cxp) {
        throw new ValidationError("El documento afecto no tiene cuenta por pagar (debe estar facturado)");
      }
      if ([ESTADO_CUENTA_POR_PAGAR.ANULADO, ESTADO_CUENTA_POR_PAGAR.CANJEADO].includes(Number(cxp.estadoId))) {
        throw new ValidationError("La cuenta por pagar del documento afecto está anulada o canjeada");
      }
      if ((cxp.pagos && cxp.pagos.length > 0) || Number(cxp.montoPagado) > 0) {
        throw new ValidationError(
          "El documento afecto ya tiene pagos registrados: solo se puede aplicar una nota de crédito a un documento sin ningún pago",
        );
      }

      let totalNC = redondear2NC(Math.abs(Number(nc.total || 0)));
      if (!(totalNC > 0)) {
        const calculados = await calcularTotalesEImpuestos(nc.id, tx);
        totalNC = redondear2NC(Math.abs(Number(calculados.total || 0)));
      }
      const montoTotalCxP = redondear2NC(cxp.montoTotal);
      if (!(totalNC > 0)) {
        throw new ValidationError("La nota de crédito no tiene un total válido");
      }
      if (totalNC > montoTotalCxP) {
        throw new ValidationError(
          `La nota de crédito (${totalNC}) supera el total del documento afecto (${montoTotalCxP})`,
        );
      }

      await validarImpuestosSinPagos(tx, afecto.id);

      const medioPago = await tx.medioPago.findUnique({ where: { id: MEDIO_PAGO_CANJE_NC } });
      if (!medioPago) {
        throw new ValidationError("No se encontró el medio de pago CANJE-NC (id 10)");
      }

      const personalId = await obtenerPersonalIdNC(tx, usuarioId);
      const fechaCanje = nc.fechaDocumento || new Date();
      const numeroNC = nc.numeroDocumentoFinal || nc.numeroDocumento || String(nc.id);
      const numeroAfecto = afecto.numeroDocumentoFinal || afecto.numeroDocumento || String(afecto.id);

      // 1. Pago CANJE-NC en la CxP del documento afecto (sin movimiento de caja)
      await tx.pagoCuentaPorPagar.create({
        data: {
          cuentaPorPagarId: cxp.id,
          empresaId: cxp.empresaId,
          fechaPago: fechaCanje,
          montoPagado: 0,
          monedaPagoId: cxp.monedaId,
          tipoCambio: Number(nc.tipoCambio || 1),
          montoAplicadoDeuda: totalNC,
          monedaDeudaId: cxp.monedaId,
          tieneRetencion: false,
          montoRetencion: 0,
          tienePercepcion: false,
          montoPercepcion: 0,
          medioPagoId: MEDIO_PAGO_CANJE_NC,
          numeroOperacion: `NC ${numeroNC}`.slice(0, 50),
          movimientoCajaId: null,
          observaciones: `Canje por Nota de Crédito ${numeroNC} aplicada al documento ${numeroAfecto}`,
          fechaContable: nc.fechaContable || fechaCanje,
          periodoContableId: nc.periodoContableId || null,
          notaCreditoOrdenCompraId: nc.id,
          creadoPor: personalId,
        },
      });

      // 2. Detracción / retención / percepción sobre el nuevo total (total - NC).
      //    Los documentos gerenciales no generan documentos SUNAT: solo se ajusta su saldo.
      let impuestos = null;
      let datosImpuestos = {};
      if (!afecto.esGerencial) {
        impuestos = await calcularTotalesEImpuestos(afecto.id, tx, totalNC);
        await regenerarImpuestosDocumentoAfecto(tx, afecto, impuestos, personalId);
        datosImpuestos = datosImpuestosCxP(impuestos);
      }

      // 3. Saldo y estado de la CxP del documento afecto
      const saldoPendiente = redondear2NC(montoTotalCxP - totalNC);
      const estadoId = saldoPendiente <= 0 ? ESTADO_CUENTA_POR_PAGAR.PAGADO : ESTADO_CUENTA_POR_PAGAR.PAGO_PARCIAL;
      await tx.cuentaPorPagar.update({
        where: { id: cxp.id },
        data: { montoPagado: totalNC, saldoPendiente, estadoId, ...datosImpuestos },
      });

      return {
        notaCreditoId: nc.id,
        documentoAfectoId: afecto.id,
        montoAplicado: totalNC,
        saldoPendiente,
        estadoId,
        montoDetraccion: impuestos?.montoDetraccion ? Number(impuestos.montoDetraccion) : 0,
        montoRetencion: impuestos?.montoRetencion ? Number(impuestos.montoRetencion) : 0,
        montoPercepcion: impuestos?.montoPercepcion ? Number(impuestos.montoPercepcion) : 0,
      };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P")) throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Revierte la aplicación de una NC de compra: elimina el pago CANJE-NC, restituye el saldo de la CxP
 * y regenera la detracción/retención/percepción con el total original del documento afecto.
 * Solo si el documento afecto no tiene otros pagos.
 */
const revertirNotaCredito = async (notaCreditoId, usuarioId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const nc = await tx.ordenCompra.findUnique({
        where: { id: notaCreditoId },
        include: { pagoCanjeNC: { include: { cuentaPorPagar: { include: { pagos: true } } } } },
      });
      if (!nc) throw new NotFoundError("Nota de crédito no encontrada");
      if (!nc.pagoCanjeNC) {
        throw new ValidationError("La nota de crédito no está aplicada");
      }

      const pago = nc.pagoCanjeNC;
      const cxp = pago.cuentaPorPagar;
      if (cxp.pagos.length !== 1) {
        throw new ValidationError(
          "El documento afecto tiene otros pagos registrados: no se puede revertir la aplicación de la nota de crédito",
        );
      }

      await validarImpuestosSinPagos(tx, cxp.ordenCompraId);

      const afecto = await tx.ordenCompra.findUnique({
        where: { id: cxp.ordenCompraId },
        include: includeDocumentoAfectoNC,
      });
      if (!afecto) throw new NotFoundError("Documento afecto no encontrado");

      const personalId = await obtenerPersonalIdNC(tx, usuarioId);

      // 1. Eliminar el pago CANJE-NC
      await tx.pagoCuentaPorPagar.delete({ where: { id: pago.id } });

      // 2. Detracción / retención / percepción con el total original (los gerenciales no las generan)
      let datosImpuestos = {};
      if (!afecto.esGerencial) {
        const impuestos = await calcularTotalesEImpuestos(afecto.id, tx, 0);
        await regenerarImpuestosDocumentoAfecto(tx, afecto, impuestos, personalId);
        datosImpuestos = datosImpuestosCxP(impuestos);
      }

      // 3. Saldo y estado original de la CxP
      const saldoPendiente = redondear2NC(cxp.montoTotal);
      const vencida = cxp.fechaVencimiento && new Date(cxp.fechaVencimiento) < new Date();
      const estadoId = vencida ? ESTADO_CUENTA_POR_PAGAR.VENCIDO : ESTADO_CUENTA_POR_PAGAR.PENDIENTE;
      await tx.cuentaPorPagar.update({
        where: { id: cxp.id },
        data: { montoPagado: 0, saldoPendiente, estadoId, ...datosImpuestos },
      });

      return {
        notaCreditoId: nc.id,
        documentoAfectoId: afecto.id,
        saldoPendiente,
        estadoId,
      };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P")) throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Estado de aplicación de una NC de compra (para el botón del formulario).
 */
const obtenerEstadoAplicacionNotaCredito = async (notaCreditoId) => {
  const nc = await prisma.ordenCompra.findUnique({
    where: { id: notaCreditoId },
    include: { pagoCanjeNC: { select: { id: true, fechaPago: true, montoAplicadoDeuda: true } } },
  });
  if (!nc) throw new NotFoundError("Nota de crédito no encontrada");

  let documentoAfecto = null;
  if (nc.dcmtoAfectoNCNDId) {
    const afecto = await prisma.ordenCompra.findUnique({
      where: { id: nc.dcmtoAfectoNCNDId },
      select: {
        id: true,
        numeroDocumentoFinal: true,
        numeroDocumento: true,
        total: true,
        cuentaPorPagar: { select: { saldoPendiente: true, montoTotal: true } },
      },
    });
    if (afecto) {
      documentoAfecto = {
        id: afecto.id,
        numero: afecto.numeroDocumentoFinal || afecto.numeroDocumento,
        total: Number(afecto.cuentaPorPagar?.montoTotal ?? afecto.total),
        saldoPendiente: afecto.cuentaPorPagar ? Number(afecto.cuentaPorPagar.saldoPendiente) : null,
        tieneCuenta: Boolean(afecto.cuentaPorPagar),
      };
    }
  }

  return {
    esNotaCredito: esOrdenCompraNotaCredito(nc),
    totalNC: Math.abs(Number(nc.total || 0)),
    aplicada: Boolean(nc.pagoCanjeNC),
    // Motivo que impide aplicarla ahora (el panel lo muestra en un toast rojo); null si se puede intentar
    motivoBloqueo: nc.pagoCanjeNC
      ? null
      : motivoEstadoNoAplicable(nc.estadoId) ||
        (!nc.dcmtoAfectoNCNDId
          ? "Seleccione el documento afecto con el buscador para poder aplicar la nota de crédito (los documentos digitados a mano no se pueden aplicar)."
          : null),
    pagoCanje: nc.pagoCanjeNC
      ? {
          id: nc.pagoCanjeNC.id,
          fecha: nc.pagoCanjeNC.fechaPago,
          monto: Number(nc.pagoCanjeNC.montoAplicadoDeuda),
        }
      : null,
    documentoAfecto,
  };
};

/**
 * Convierte un monto a soles si la orden está en moneda extranjera
 * Redondea a 2 decimales para evitar descuadres
 * 
 * @param {number} monto - Monto a convertir
 * @param {Object} ordenCompra - Orden de compra con monedaId y tipoCambio
 * @returns {number} - Monto en soles redondeado a 2 decimales
 */
const convertirMontoASoles = (monto, ordenCompra) => {
  const MONEDA_USD_ID = 2;
  if (Number(ordenCompra.monedaId) === MONEDA_USD_ID) {
    const montoConvertido = Number(monto) * Number(ordenCompra.tipoCambio);
    return Math.round(montoConvertido * 100) / 100;
  }
  return Math.round(Number(monto) * 100) / 100;
};


/**
 * Calcula totales del asiento en la moneda original del documento
 * ⭐ SOPORTA NOTAS DE CRÉDITO: Invierte debe/haber si esNotaCredito=true
 * 
 * @param {Object} ordenCompra - Orden de compra con subtotal, totalIGV, total
 * @param {boolean} esNotaCredito - Si es Nota de Crédito (invierte debe/haber)
 * @returns {Object} - { totalDebe, totalHaber } en moneda original
 */
const calcularTotalesEnMonedaOriginal = (ordenCompra, esNotaCredito = false) => {
  const subtotal = Number(ordenCompra.subtotal) || 0;
  const totalIGV = Number(ordenCompra.totalIGV) || 0;
  const total = Number(ordenCompra.total) || 0;

  let totalDebe = Math.round((subtotal + totalIGV) * 100) / 100;
  let totalHaber = Math.round(total * 100) / 100;

  // ⭐ INVERTIR TOTALES SI ES NOTA DE CRÉDITO
  if (esNotaCredito) {
    const temp = totalDebe;
    totalDebe = totalHaber;
    totalHaber = temp;
  }

  return { totalDebe, totalHaber };
};
/**
 * Invierte debe/haber para Notas de Crédito
 * Las NC revierten el asiento original intercambiando debe y haber
 * 
 * @param {number} debe - Valor del debe
 * @param {number} haber - Valor del haber
 * @param {boolean} esNotaCredito - Si es NC
 * @returns {Object} - { debe, haber } invertidos si es NC
 */
/**
 * Línea de ítem/gasto del asiento. Un monto NEGATIVO (línea de anticipo descontado en la factura final, p. ej. -5,000 contra
 * 422101) se registra en el lado contrario: HABER en una compra, DEBE en una nota de crédito.
 */
const lineaDeItem = (monto, esNotaCredito) => {
  const valor = Number(monto);
  const alHaber = esNotaCredito !== (valor < 0);
  return alHaber ? { debe: 0, haber: Math.abs(valor) } : { debe: Math.abs(valor), haber: 0 };
};

const invertirSiEsNC = (debe, haber, esNotaCredito) => {
  if (esNotaCredito) {
    return {
      debe: Math.abs(haber),
      haber: Math.abs(debe),
    };
  }
  return {
    debe: Math.abs(debe),
    haber: Math.abs(haber),
  };
};


/**
 * Genera un borrador de asiento contable para una OrdenCompra
 * NO lo guarda en BD, solo retorna la estructura para edición
 * Patrón: Igual a PreFactura.generarBorradorAsiento
 * 
 * @param {BigInt} ordenCompraId - ID de la OrdenCompra
 * @returns {Promise<Object>} - Borrador del asiento contable
 */
const generarBorradorAsiento = async (ordenCompraId) => {
  try {
    const ordenCompra = await prisma.ordenCompra.findUnique({
      where: { id: ordenCompraId },
      include: {
        empresa: true,
        tipoDocumento: true,
        tipoDocumentoFinal: true,
        proveedor: true,
        moneda: true,
        periodoContable: true,
        detalles: {
          include: {
            producto: {
              include: {
                cuentaCompras: true,
                cuentaInventario: true,
                cuentaVariacion: true,
              },
            },
          },
        },
        // Anticipos descontados en esta factura final (para reclasificar su IGV)
        anticiposAplicados: {
          include: { detalles: { include: { producto: true }, orderBy: { id: 'asc' }, take: 1 } },
        },
      },
    });

    if (!ordenCompra) {
      throw new NotFoundError("OrdenCompra no encontrada");
    }

    // El anticipo entregado al proveedor NO tiene asiento de provisión: su único asiento nace al pagarlo en Tesorería
    // (DEBE 422101 anticipos a proveedores / HABER caja o banco por el total pagado).
    if (ordenCompra.esAnticipo) {
      throw new ValidationError(
        "Un anticipo no genera asiento de provisión: su asiento se crea al pagarlo en Tesorería (DEBE 422101 Anticipos a proveedores / HABER caja o banco).",
      );
    }

    if (!ordenCompra.periodoContable) {
      throw new ValidationError(
        "La OrdenCompra no tiene un período contable asignado."
      );
    }
    // ========================================
    // FUNCIÓN HELPER: Buscar cuenta contable de compras
    // ========================================
    const buscarCuentaCompras = async (producto) => {
      // 1. Si el producto tiene cuenta asignada, usarla
      if (producto.cuentaComprasId && producto.cuentaCompras) {
        return {
          cuenta: producto.cuentaCompras,
          usaFallback: false,
        };
      }

      // 2. Si no tiene cuenta, buscar cuenta genérica según código del producto
      let cuentaFallback = null;

      if (producto.codigo) {
        const primerDigito = producto.codigo.charAt(0);
        const codigoCuenta = `60${primerDigito}`;

        cuentaFallback = await prisma.planCuentasContable.findFirst({
          where: {
            codigoCuenta: { startsWith: codigoCuenta },
            activo: true,
          },
        });
      }

      // 3. Si no encuentra con código específico, buscar cuenta genérica 60
      if (!cuentaFallback) {
        cuentaFallback = await prisma.planCuentasContable.findFirst({
          where: {
            codigoCuenta: { startsWith: "60" },
            activo: true,
          },
        });
      }

      // 4. Si no hay ninguna cuenta, lanzar error
      if (!cuentaFallback) {
        throw new ValidationError(
          `No se encontró ninguna cuenta contable de compras (60*) activa. ` +
          `Verifique el plan de cuentas o asigne una cuenta específica al producto "${producto.descripcionBase}".`
        );
      }

      return {
        cuenta: cuentaFallback,
        usaFallback: true,
        mensaje: `⚠️ Producto "${producto.descripcionBase}" (ID: ${producto.id}) no tiene cuenta contable asignada. Se usó cuenta genérica ${cuentaFallback.codigoCuenta} - ${cuentaFallback.nombreCuenta}.`,
      };
    };
    // ========================================
    // BUSCAR CUENTAS CONTABLES NECESARIAS
    // ========================================

    // ⭐ Determinar cuenta CxP según moneda del documento
    const codigoCuentaCxP = Number(ordenCompra.monedaId) === 1 ? "421201" : "421202";

    const cuentaCxP = await prisma.planCuentasContable.findFirst({
      where: {
        codigoCuenta: codigoCuentaCxP,
        activo: true,
      },
    });

    if (!cuentaCxP) {
      throw new ValidationError(
        `No se encontró la cuenta ${codigoCuentaCxP} (Cuentas por Pagar ${Number(ordenCompra.monedaId) === 1 ? 'PEN' : 'USD'}). ` +
        "Configure el plan de cuentas antes de generar el asiento."
      );
    }

    // ⭐ DETECTAR SI ES SALDO INICIAL (código empieza con "SI")
    const esSaldoInicial = ordenCompra.tipoDocumento?.codigo?.startsWith("SI");

    // ⭐ DETECTAR SI ES NOTA DE CRÉDITO (tipoDocumentoFinalId = 8)
    const esNotaCredito = Number(ordenCompra.tipoDocumentoFinalId) === 8;
    // ⭐ Función helper para formatear referencia del documento
    const obtenerReferenciaDocumento = () => {
      const proveedor = ordenCompra.proveedor?.razonSocial || 'Proveedor';
      const moneda = ordenCompra.moneda?.simbolo || '';
      const monto = Math.abs(Number(ordenCompra.total)).toFixed(2);

      if (ordenCompra.tipoDocumentoFinal && ordenCompra.numeroDocumentoFinal && ordenCompra.fechaFacturacion) {
        const fecha = new Date(ordenCompra.fechaFacturacion);
        const fechaFormateada = `${String(fecha.getDate()).padStart(2, '0')}/${String(fecha.getMonth() + 1).padStart(2, '0')}/${fecha.getFullYear()}`;
        return `${proveedor} - ${ordenCompra.tipoDocumentoFinal.codigo} ${ordenCompra.numeroDocumentoFinal} ${fechaFormateada} - ${moneda} ${monto}`;
      }
      // Fallback a número de OC si no hay documento final
      return `OC ${ordenCompra.numeroDocumento} - ${proveedor} - ${moneda} ${monto}`;
    };
    const referenciaDoc = obtenerReferenciaDocumento();

    // ⭐ Declarar variables FUERA del if
    let cuentaDebe = null;
    let cuentaHaber = cuentaCxP;

    if (esSaldoInicial) {
      // Determinar cuenta de Saldos Iniciales según moneda
      const codigoCuentaSI = Number(ordenCompra.monedaId) === 1 ? "421201" : "421202";

      const cuentaSaldoInicial = await prisma.planCuentasContable.findFirst({
        where: {
          codigoCuenta: codigoCuentaSI,
          activo: true,
        },
      });

      if (!cuentaSaldoInicial) {
        throw new ValidationError(
          `No se encontró la cuenta ${codigoCuentaSI} (Saldos Iniciales CxP ${Number(ordenCompra.monedaId) === 1 ? 'PEN' : 'USD'}). ` +
          "Configure el plan de cuentas antes de generar el asiento para Saldos Iniciales.",
        );
      }

      cuentaHaber = cuentaSaldoInicial;

      // Para SI: HABER debe ser 591101 (Utilidades Acumuladas)
      const cuentaUtilidades = await prisma.planCuentasContable.findFirst({
        where: {
          codigoCuenta: "591101",
          activo: true,
        },
      });

      if (!cuentaUtilidades) {
        throw new ValidationError(
          "No se encontró la cuenta 591101 (Utilidades Acumuladas). " +
          "Configure el plan de cuentas antes de generar el asiento para Saldos Iniciales.",
        );
      }

      cuentaDebe = cuentaUtilidades;
    }

    const subtotal = Number(ordenCompra.subtotal);
    const totalIGV = Number(ordenCompra.totalIGV);
    const total = Number(ordenCompra.total);

    // ⭐ NO convertir aquí, la conversión se hace en cada detalle con convertirMontoASoles()
    // Determinar tipo de libro según esGerencial
    const tipoLibro = ordenCompra.esGerencial ? "GERENCIAL" : "FISCAL";

    const { totalDebe: totalDebeOriginal, totalHaber: totalHaberOriginal } = calcularTotalesEnMonedaOriginal(ordenCompra, esNotaCredito);

    const borrador = {
      empresaId: ordenCompra.empresaId,
      periodoContableId: ordenCompra.periodoContableId,
      fechaAsiento: ordenCompra.fechaContable,
      glosa: esSaldoInicial
        ? `Saldo Inicial CxP según ${referenciaDoc}`
        : `Compra según ${referenciaDoc}`,
      tipoLibro: tipoLibro,
      origenAsiento: "AUTOMATICO",
      monedaId: Number(ordenCompra.monedaId),
      tipoCambio: Number(ordenCompra.tipoCambio),
      totalDebe: Number(totalDebeOriginal),
      totalHaber: Number(totalHaberOriginal),
      esSaldoInicial: esSaldoInicial,
      detalles: [],
    };

    // ========================================
    // GENERAR DETALLES DEL ASIENTO
    // ========================================
    const warnings = [];
    let numeroLinea = 1;

    // ========================================
    // CASO 0: RECIBO POR HONORARIOS (sin IGV, con retención de renta de 4ta si aplica)
    // El gasto va por su bruto; la deuda con el prestador va a 424101/424102 (Honorarios por pagar) por el neto,
    // y la retención se acredita a 401721 (Renta de 4ta por pagar) en el mismo registro. El pago al prestador
    // (DEBE 424101 / HABER banco) ya espera esta cuenta, por eso el registro no puede usar 421201.
    // ========================================
    const esHonorarios =
      Number(ordenCompra.tipoDocumentoFinalId) === Number(TIPO_DOC_ID.RECIBO_HONORARIOS) && !esSaldoInicial && !esNotaCredito;

    if (esHonorarios) {
      const esSoles = Number(ordenCompra.monedaId) === 1;
      const [cuentaHonorarios, cuentaRenta4ta] = await Promise.all([
        prisma.planCuentasContable.findFirst({ where: { codigoCuenta: esSoles ? "424101" : "424102", activo: true } }),
        prisma.planCuentasContable.findFirst({ where: { codigoCuenta: "401721", activo: true } }),
      ]);
      if (!cuentaHonorarios) {
        throw new ValidationError(`No se encontró la cuenta ${esSoles ? "424101" : "424102"} (Honorarios por pagar). Verifique el plan de cuentas.`);
      }

      // Retención de 4ta: el monto guardado en la orden, que es el mismo que ya se restó del total de la CxP
      // (recalcularlo aquí podría dejar el asiento distinto de la deuda)
      const aplicaRetencion4ta = Boolean(ordenCompra.aplicaImpuestoRenta);
      const montoRetencionOriginal = aplicaRetencion4ta ? Number(ordenCompra.montoImpuestoRenta || 0) : 0;
      if (aplicaRetencion4ta && montoRetencionOriginal > 0 && !cuentaRenta4ta) {
        throw new ValidationError("No se encontró la cuenta 401721 (Renta de 4ta categoría) para registrar la retención del recibo por honorarios.");
      }

      for (const detalle of ordenCompra.detalles) {
        const { cuenta, usaFallback, mensaje } = await buscarCuentaCompras(detalle.producto);
        if (usaFallback && mensaje) warnings.push(mensaje);

        const subtotalDetalle = Number(detalle.subtotal);
        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuenta.id,
          glosa: `Honorarios ${detalle.producto.descripcionBase} - ${referenciaDoc}`,
          debe: convertirMontoASoles(subtotalDetalle, ordenCompra),
          haber: 0,
          monedaId: 1,
          tipoCambio: ordenCompra.tipoCambio,
          debeMonedaExtranjera: subtotalDetalle,
          haberMonedaExtranjera: 0,
          centroCostoId: detalle.centroCostoId || ordenCompra.centroCostoId,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });
      }

      // Retención en soles; el neto es lo que falta para cuadrar el Debe (evita descuadres por redondeo)
      const totalDebeGenerado = borrador.detalles.reduce((sum, d) => sum + Number(d.debe || 0), 0);
      const retencionSoles = Math.min(convertirMontoASoles(montoRetencionOriginal, ordenCompra), totalDebeGenerado);
      const netoSoles = Math.round((totalDebeGenerado - retencionSoles) * 100) / 100;
      const subtotalOriginalTotal = ordenCompra.detalles.reduce((sum, d) => sum + Number(d.subtotal), 0);

      borrador.detalles.push({
        numeroLinea: numeroLinea++,
        planCuentaId: cuentaHonorarios.id,
        glosa: `Honorarios por pagar según ${referenciaDoc}`,
        debe: 0,
        haber: netoSoles,
        monedaId: 1,
        tipoCambio: ordenCompra.tipoCambio,
        debeMonedaExtranjera: 0,
        haberMonedaExtranjera: Math.round((subtotalOriginalTotal - montoRetencionOriginal) * 100) / 100,
        entidadComercialId: ordenCompra.proveedorId,
        tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
        numeroDocumentoOrigen: ordenCompra.numeroDocumento,
        fechaDocumentoOrigen: ordenCompra.fechaDocumento,
      });

      if (retencionSoles > 0) {
        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaRenta4ta.id,
          glosa: `Retención renta 4ta categoría (${Number(ordenCompra.porcentajeImpuestoRenta || 0)}%) según ${referenciaDoc}`,
          debe: 0,
          haber: retencionSoles,
          monedaId: 1,
          tipoCambio: ordenCompra.tipoCambio,
          debeMonedaExtranjera: 0,
          haberMonedaExtranjera: montoRetencionOriginal,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });
      }

      // En moneda original el Haber suma deuda neta + retención, igual que el Debe
      borrador.totalHaber = borrador.totalDebe;
    }
    // ========================================
    // CASO 1: GERENCIAL (sin IGV)
    // ========================================
    else if (ordenCompra.esGerencial) {
      if (esSaldoInicial && cuentaDebe) {
        // SALDO INICIAL: DEBE 591101, HABER 421201/421202
        const montoConvertido = convertirMontoASoles(total, ordenCompra);
        const { debe: debe1, haber: haber1 } = invertirSiEsNC(montoConvertido, 0, esNotaCredito);
        const { debe: debe2, haber: haber2 } = invertirSiEsNC(0, montoConvertido, esNotaCredito);

        // DEBE: 591101 (Utilidades Acumuladas)
        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaHaber.id,
          glosa: `Saldo Inicial CxP según ${referenciaDoc}`,
          debe: debe2,
          haber: haber2,
          monedaId: 1,
          tipoCambio: ordenCompra.tipoCambio,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });

        // HABER: 421201/421202 (Facturas por Pagar)
        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaDebe.id,
          glosa: `Saldo Inicial CxP según ${referenciaDoc}`,
          debe: debe1,
          haber: haber1,
          monedaId: 1,
          tipoCambio: ordenCompra.tipoCambio,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });
      } else {
        // COMPRA NORMAL: Orden: 60→42→20→61
        let totalInventario = 0;

        for (const detalle of ordenCompra.detalles) {
          const { cuenta, usaFallback, mensaje } = await buscarCuentaCompras(detalle.producto);

          if (usaFallback && mensaje) {
            warnings.push(mensaje);
          }

          const subtotalDetalle = Number(detalle.subtotal);
          const montoDetalle = convertirMontoASoles(subtotalDetalle, ordenCompra);

          const { debe, haber } = lineaDeItem(montoDetalle, esNotaCredito);
          const { debe: debeOriginal, haber: haberOriginal } = lineaDeItem(subtotalDetalle, esNotaCredito);

          borrador.detalles.push({
            numeroLinea: numeroLinea++,
            planCuentaId: cuenta.id,
            glosa: `Compra ${detalle.producto.descripcionBase} - ${referenciaDoc}`,
            debe: debe,
            haber: haber,
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: debeOriginal,
            haberMonedaExtranjera: haberOriginal,
            centroCostoId: detalle.centroCostoId || ordenCompra.centroCostoId,
            entidadComercialId: ordenCompra.proveedorId,
            tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
            numeroDocumentoOrigen: ordenCompra.numeroDocumento,
            fechaDocumentoOrigen: ordenCompra.fechaDocumento,
          });

          if (detalle.producto.cuentaInventarioId) {
            totalInventario += subtotalDetalle;
          }
        }

        // ⭐ CALCULAR CxP AJUSTADO PARA CUADRAR
        const totalDebeGenerado = borrador.detalles.reduce((sum, d) => sum + Number(d.debe || 0), 0);
        const totalHaberGenerado = borrador.detalles.reduce((sum, d) => sum + Number(d.haber || 0), 0);

        const montoCxPAjustado = esNotaCredito ? totalHaberGenerado - totalDebeGenerado : totalDebeGenerado - totalHaberGenerado;

        const { debe, haber } = invertirSiEsNC(0, montoCxPAjustado, esNotaCredito);
        const { debe: debeOriginal, haber: haberOriginal } = invertirSiEsNC(0, total, esNotaCredito);

        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaHaber.id,
          glosa: `Compra según ${referenciaDoc}`,
          debe: debe,
          haber: haber,
          monedaId: 1,
          tipoCambio: ordenCompra.tipoCambio,
          debeMonedaExtranjera: debeOriginal,
          haberMonedaExtranjera: haberOriginal,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });

        if (totalInventario > 0) {
          const productoConInventario = ordenCompra.detalles.find(d => d.producto.cuentaInventarioId);

          if (productoConInventario) {
            const montoInventario = convertirMontoASoles(totalInventario, ordenCompra);
            const { debe: debeInv, haber: haberInv } = invertirSiEsNC(montoInventario, 0, esNotaCredito);
            const { debe: debeVar, haber: haberVar } = invertirSiEsNC(0, montoInventario, esNotaCredito);

            borrador.detalles.push({
              numeroLinea: numeroLinea++,
              planCuentaId: productoConInventario.producto.cuentaInventarioId,
              glosa: `Inventario - ${referenciaDoc}`,
              debe: debeInv,
              haber: haberInv,
              monedaId: 1, // ⭐ SIEMPRE SOLES
              tipoCambio: ordenCompra.tipoCambio,
              centroCostoId: ordenCompra.centroCostoId,
              entidadComercialId: ordenCompra.proveedorId,
              tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
              numeroDocumentoOrigen: ordenCompra.numeroDocumento,
              fechaDocumentoOrigen: ordenCompra.fechaDocumento,
            });

            if (productoConInventario.producto.cuentaVariacionId) {
              borrador.detalles.push({
                numeroLinea: numeroLinea++,
                planCuentaId: productoConInventario.producto.cuentaVariacionId,
                glosa: `Variación de Existencias - ${referenciaDoc}`,
                debe: debeVar,
                haber: haberVar,
                monedaId: 1, // ⭐ SIEMPRE SOLES
                tipoCambio: ordenCompra.tipoCambio,
                entidadComercialId: ordenCompra.proveedorId,
                tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
                numeroDocumentoOrigen: ordenCompra.numeroDocumento,
                fechaDocumentoOrigen: ordenCompra.fechaDocumento,
              });
            }
          }
        }
      }
    }
    // ========================================
    // CASO 2: FISCAL EXONERADA (sin IGV)
    // ========================================
    else if (ordenCompra.esExoneradoAlIGV) {
      if (esSaldoInicial && cuentaDebe) {
        // SALDO INICIAL
        const montoConvertido = convertirMontoASoles(total, ordenCompra);
        const { debe: debe1, haber: haber1 } = invertirSiEsNC(montoConvertido, 0, esNotaCredito);
        const { debe: debe2, haber: haber2 } = invertirSiEsNC(0, montoConvertido, esNotaCredito);

        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaDebe.id,
          glosa: `Saldo Inicial CxP según ${referenciaDoc}`,
          debe: debe1,
          haber: haber1,
          monedaId: 1, // ⭐ SIEMPRE SOLES
          tipoCambio: ordenCompra.tipoCambio,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });

        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaHaber.id,
          glosa: `Saldo Inicial CxP según ${referenciaDoc}`,
          debe: debe2,
          haber: haber2,
          monedaId: 1, // ⭐ SIEMPRE SOLES
          tipoCambio: ordenCompra.tipoCambio,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });
      } else {
        // COMPRA NORMAL: Orden: 60→42→20→61
        let totalInventario = 0;

        for (const detalle of ordenCompra.detalles) {
          const { cuenta, usaFallback, mensaje } = await buscarCuentaCompras(detalle.producto);

          if (usaFallback && mensaje) {
            warnings.push(mensaje);
          }

          const subtotalDetalle = Number(detalle.subtotal);
          const montoDetalle = convertirMontoASoles(subtotalDetalle, ordenCompra);

          const { debe, haber } = lineaDeItem(montoDetalle, esNotaCredito);
          const { debe: debeOriginal, haber: haberOriginal } = lineaDeItem(subtotalDetalle, esNotaCredito);

          borrador.detalles.push({
            numeroLinea: numeroLinea++,
            planCuentaId: cuenta.id,
            glosa: `Compra exonerada ${detalle.producto.descripcionBase} - ${referenciaDoc}`,
            debe: debe,
            haber: haber,
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: debeOriginal,
            haberMonedaExtranjera: haberOriginal,
            centroCostoId: detalle.centroCostoId || ordenCompra.centroCostoId,
            entidadComercialId: ordenCompra.proveedorId,
            tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
            numeroDocumentoOrigen: ordenCompra.numeroDocumento,
            fechaDocumentoOrigen: ordenCompra.fechaDocumento,
          });

          if (detalle.producto.cuentaInventarioId) {
            totalInventario += subtotalDetalle;
          }
        }

        // ⭐ CALCULAR CxP AJUSTADO PARA CUADRAR
        const totalDebeGenerado = borrador.detalles.reduce((sum, d) => sum + Number(d.debe || 0), 0);
        const totalHaberGenerado = borrador.detalles.reduce((sum, d) => sum + Number(d.haber || 0), 0);

        const montoCxPAjustado = esNotaCredito ? totalHaberGenerado - totalDebeGenerado : totalDebeGenerado - totalHaberGenerado;
        const { debe, haber } = invertirSiEsNC(0, montoCxPAjustado, esNotaCredito);
        const { debe: debeOriginal, haber: haberOriginal } = invertirSiEsNC(0, total, esNotaCredito);

        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaHaber.id,
          glosa: `Compra exonerada según ${referenciaDoc}`,
          debe: debe,
          haber: haber,
          monedaId: 1,
          tipoCambio: ordenCompra.tipoCambio,
          debeMonedaExtranjera: debeOriginal,
          haberMonedaExtranjera: haberOriginal,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });
        if (totalInventario > 0) {
          const productoConInventario = ordenCompra.detalles.find(d => d.producto.cuentaInventarioId);

          if (productoConInventario) {
            const montoInventario = convertirMontoASoles(totalInventario, ordenCompra);
            const { debe: debeInv, haber: haberInv } = invertirSiEsNC(montoInventario, 0, esNotaCredito);
            const { debe: debeVar, haber: haberVar } = invertirSiEsNC(0, montoInventario, esNotaCredito);

            borrador.detalles.push({
              numeroLinea: numeroLinea++,
              planCuentaId: productoConInventario.producto.cuentaInventarioId,
              glosa: `Inventario - ${referenciaDoc}`,
              debe: debeInv,
              haber: haberInv,
              monedaId: 1, // ⭐ SIEMPRE SOLES
              tipoCambio: ordenCompra.tipoCambio,
              centroCostoId: ordenCompra.centroCostoId,
              entidadComercialId: ordenCompra.proveedorId,
              tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
              numeroDocumentoOrigen: ordenCompra.numeroDocumento,
              fechaDocumentoOrigen: ordenCompra.fechaDocumento,
            });

            if (productoConInventario.producto.cuentaVariacionId) {
              borrador.detalles.push({
                numeroLinea: numeroLinea++,
                planCuentaId: productoConInventario.producto.cuentaVariacionId,
                glosa: `Variación de Existencias - ${referenciaDoc}`,
                debe: debeVar,
                haber: haberVar,
                monedaId: 1, // ⭐ SIEMPRE SOLES
                tipoCambio: ordenCompra.tipoCambio,
                entidadComercialId: ordenCompra.proveedorId,
                tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
                numeroDocumentoOrigen: ordenCompra.numeroDocumento,
                fechaDocumentoOrigen: ordenCompra.fechaDocumento,
              });
            }
          }
        }
      }
    }
    // ========================================
    // CASO 3: FISCAL CON IGV
    // ========================================
    else {
      let cuentaIGV = await prisma.planCuentasContable.findFirst({
        where: {
          codigoCuenta: { startsWith: "40111" },
          activo: true,
        },
        orderBy: {
          codigoCuenta: 'desc'
        }
      });

      if (!cuentaIGV) {
        throw new ValidationError(
          "No se encontró la cuenta de IGV (40111). Configure el plan de cuentas antes de generar el asiento."
        );
      }

      // Compra sujeta a detracción: el crédito fiscal solo se puede usar cuando la detracción esté depositada (hasta el 5.º día
      // útil del mes siguiente al de la factura, o en el mes del depósito dentro de los 12 meses). Mientras tanto el IGV queda en
      // 167301 "IGV por acreditar en compras" y se reclasifica a 40111 al terminar de pagar toda la detracción.
      if (ordenCompra.aplicaDetraccion && Number(ordenCompra.montoDetraccion) > 0 && !esNotaCredito && !esSaldoInicial) {
        const cuentaIGVPorAcreditar = await prisma.planCuentasContable.findFirst({
          where: { codigoCuenta: "167301", activo: true },
        });
        if (!cuentaIGVPorAcreditar) {
          throw new ValidationError(
            "No se encontró la cuenta 167301 (IGV por acreditar en compras) activa. Esta compra tiene detracción y su IGV debe registrarse ahí hasta depositar la detracción: créela o actívela en el plan de cuentas."
          );
        }
        cuentaIGV = cuentaIGVPorAcreditar;
      }

      if (esSaldoInicial && cuentaDebe) {
        // SALDO INICIAL
        const montoConvertido = convertirMontoASoles(total, ordenCompra);
        const { debe: debe1, haber: haber1 } = invertirSiEsNC(montoConvertido, 0, esNotaCredito);
        const { debe: debe2, haber: haber2 } = invertirSiEsNC(0, montoConvertido, esNotaCredito);

        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaDebe.id,
          glosa: `Saldo Inicial CxP según ${referenciaDoc}`,
          debe: debe1,
          haber: haber1,
          monedaId: 1, // ⭐ SIEMPRE SOLES
          tipoCambio: ordenCompra.tipoCambio,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });

        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaHaber.id,
          glosa: `Saldo Inicial CxP según ${referenciaDoc}`,
          debe: debe2,
          haber: haber2,
          monedaId: 1, // ⭐ SIEMPRE SOLES
          tipoCambio: ordenCompra.tipoCambio,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });
      } else {
        // COMPRA NORMAL: Orden: 60→40→42→20→61
        let totalInventario = 0;

        for (const detalle of ordenCompra.detalles) {
          const { cuenta, usaFallback, mensaje } = await buscarCuentaCompras(detalle.producto);

          if (usaFallback && mensaje) {
            warnings.push(mensaje);
          }

          const subtotalDetalle = Number(detalle.subtotal);
          const montoDetalle = convertirMontoASoles(subtotalDetalle, ordenCompra);

          const { debe, haber } = lineaDeItem(montoDetalle, esNotaCredito);
          const { debe: debeOriginal, haber: haberOriginal } = lineaDeItem(subtotalDetalle, esNotaCredito);

          borrador.detalles.push({
            numeroLinea: numeroLinea++,
            planCuentaId: cuenta.id,
            glosa: `Compra ${detalle.producto.descripcionBase} - ${referenciaDoc}`,
            debe: debe,
            haber: haber,
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: debeOriginal,
            haberMonedaExtranjera: haberOriginal,
            centroCostoId: detalle.centroCostoId || ordenCompra.centroCostoId,
            entidadComercialId: ordenCompra.proveedorId,
            tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
            numeroDocumentoOrigen: ordenCompra.numeroDocumento,
            fechaDocumentoOrigen: ordenCompra.fechaDocumento,
          });

          if (detalle.producto.cuentaInventarioId) {
            totalInventario += subtotalDetalle;
          }
        }

        const montoIGV = convertirMontoASoles(totalIGV, ordenCompra);
        const { debe: debeIGV, haber: haberIGV } = invertirSiEsNC(montoIGV, 0, esNotaCredito);
        const { debe: debeIGVOriginal, haber: haberIGVOriginal } = invertirSiEsNC(totalIGV, 0, esNotaCredito);

        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaIGV.id,
          glosa: `IGV 18% según ${referenciaDoc}`,
          debe: debeIGV,
          haber: haberIGV,
          monedaId: 1,
          tipoCambio: ordenCompra.tipoCambio,
          debeMonedaExtranjera: debeIGVOriginal,
          haberMonedaExtranjera: haberIGVOriginal,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });

        // ANTICIPOS aplicados: el pago del anticipo cargó el TOTAL (base + IGV) a 422101. Al descontarlo, la línea negativa ya
        // cancela la base; aquí se reclasifica su IGV: DEBE IGV (crédito fiscal) / HABER 422101, para que 422101 quede en cero.
        if (!esNotaCredito) {
          for (const anticipo of ordenCompra.anticiposAplicados || []) {
            const igvAnticipo = Number(anticipo.totalIGV || 0);
            if (!(igvAnticipo > 0)) continue;
            // Cuenta de anticipos del producto (grupo 422); si no tuviera una válida se usa 422101 / 422102 según la moneda
            const cuentaAnticipoId = await resolverCuentaAnticipoProveedor(
              prisma,
              anticipo.detalles?.[0]?.producto,
              Number(anticipo.monedaId) === 1
            );
            const igvSoles = convertirMontoASoles(igvAnticipo, ordenCompra);
            const glosaRecl = `Reclasificación IGV anticipo ${anticipo.numeroDocumentoFinal || anticipo.numeroDocumento}`;
            const comun = {
              monedaId: 1,
              tipoCambio: ordenCompra.tipoCambio,
              entidadComercialId: ordenCompra.proveedorId,
              tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
              numeroDocumentoOrigen: ordenCompra.numeroDocumento,
              fechaDocumentoOrigen: ordenCompra.fechaDocumento,
            };
            borrador.detalles.push({ ...comun, numeroLinea: numeroLinea++, planCuentaId: cuentaIGV.id, glosa: glosaRecl, debe: igvSoles, haber: 0, debeMonedaExtranjera: igvAnticipo, haberMonedaExtranjera: 0 });
            borrador.detalles.push({ ...comun, numeroLinea: numeroLinea++, planCuentaId: cuentaAnticipoId, glosa: glosaRecl, debe: 0, haber: igvSoles, debeMonedaExtranjera: 0, haberMonedaExtranjera: igvAnticipo });
          }
        }

        // ⭐ CALCULAR MONTO DE CUENTA POR PAGAR (reducido si hay retención)
        let montoCuentaPorPagar = total;
        const tieneRetencion = ordenCompra.aplicaRetencion && ordenCompra.montoRetencion > 0;

        if (tieneRetencion) {
          const empresa = await prisma.empresa.findUnique({
            where: { id: ordenCompra.empresaId },
            select: { soyAgenteRetencion: true }
          });

          if (empresa?.soyAgenteRetencion) {
            // Convertir retención de soles a moneda original para restar correctamente
            const montoRetencionEnMonedaOriginal = Number(ordenCompra.monedaId) === 1
              ? Number(ordenCompra.montoRetencion)
              : Number(ordenCompra.montoRetencion) / Number(ordenCompra.tipoCambio);
            montoCuentaPorPagar = total - montoRetencionEnMonedaOriginal;
          }
        }

        // ⭐ CALCULAR CxP AJUSTADO PARA CUADRAR
        // Sumar todos los DEBE ya generados
        const totalDebeGenerado = borrador.detalles.reduce((sum, d) => sum + Number(d.debe || 0), 0);
        const totalHaberGenerado = borrador.detalles.reduce((sum, d) => sum + Number(d.haber || 0), 0);


        // CxP debe ser igual al total DEBE para cuadrar perfectamente
        // ⭐ PARA NC: usar totalHaberGenerado porque los gastos están en HABER
        const montoCxPEnSoles = convertirMontoASoles(montoCuentaPorPagar, ordenCompra);
        const montoCxPAjustado = tieneRetencion ? montoCxPEnSoles : (esNotaCredito ? totalHaberGenerado - totalDebeGenerado : totalDebeGenerado - totalHaberGenerado);
        const { debe, haber } = invertirSiEsNC(0, montoCxPAjustado, esNotaCredito);

        const { debe: debeOriginal, haber: haberOriginal } = invertirSiEsNC(0, montoCuentaPorPagar, esNotaCredito);

        borrador.detalles.push({
          numeroLinea: numeroLinea++,
          planCuentaId: cuentaHaber.id,
          glosa: esSaldoInicial
            ? `Saldo Inicial CxP según ${referenciaDoc}`
            : `Compra según ${referenciaDoc}`,
          debe: debe,
          haber: haber,
          monedaId: 1,
          tipoCambio: ordenCompra.tipoCambio,
          debeMonedaExtranjera: debeOriginal,
          haberMonedaExtranjera: haberOriginal,
          entidadComercialId: ordenCompra.proveedorId,
          tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
          numeroDocumentoOrigen: ordenCompra.numeroDocumento,
          fechaDocumentoOrigen: ordenCompra.fechaDocumento,
        });
        // ⭐ AGREGAR CUENTA 401141 SI HAY RETENCIÓN Y EMPRESA ES AGENTE
        if (tieneRetencion) {
          const empresa = await prisma.empresa.findUnique({
            where: { id: ordenCompra.empresaId },
            select: { soyAgenteRetencion: true }
          });

          if (empresa?.soyAgenteRetencion) {
            const cuentaRetencion = await prisma.planCuentasContable.findFirst({
              where: {
                codigoCuenta: "401141",
                activo: true,
              },
            });

            if (!cuentaRetencion) {
              throw new ValidationError(
                "No se encontró la cuenta 401141 (IGV Régimen de Retenciones). Configure el plan de cuentas antes de generar el asiento."
              );
            }

            const montoRetencion = Number(ordenCompra.montoRetencion); // YA ESTÁ EN SOLES
            const { debe: debeRet, haber: haberRet } = invertirSiEsNC(0, montoRetencion, esNotaCredito);
            const { debe: debeRetOriginal, haber: haberRetOriginal } = invertirSiEsNC(0, Number(ordenCompra.montoRetencion), esNotaCredito);

            borrador.detalles.push({
              numeroLinea: numeroLinea++,
              planCuentaId: cuentaRetencion.id,
              glosa: `Retención ${ordenCompra.porcentajeRetencion}% según ${referenciaDoc}`,
              debe: debeRet,
              haber: haberRet,
              monedaId: 1,
              tipoCambio: ordenCompra.tipoCambio,
              debeMonedaExtranjera: debeRetOriginal,
              haberMonedaExtranjera: haberRetOriginal,
              entidadComercialId: ordenCompra.proveedorId,
              tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
              numeroDocumentoOrigen: ordenCompra.numeroDocumento,
              fechaDocumentoOrigen: ordenCompra.fechaDocumento,
            });
          }
        }

        // ⭐ AGREGAR LÍNEAS DE INVENTARIO/VARIACIÓN si hay productos con inventario
        if (totalInventario > 0) {
          const productoConInventario = ordenCompra.detalles.find(d => d.producto.cuentaInventarioId);

          if (productoConInventario) {
            const montoInventario = convertirMontoASoles(totalInventario, ordenCompra);
            const { debe: debeInv, haber: haberInv } = invertirSiEsNC(montoInventario, 0, esNotaCredito);
            const { debe: debeVar, haber: haberVar } = invertirSiEsNC(0, montoInventario, esNotaCredito);

            borrador.detalles.push({
              numeroLinea: numeroLinea++,
              planCuentaId: productoConInventario.producto.cuentaInventarioId,
              glosa: `Inventario - ${referenciaDoc}`,
              debe: debeInv,
              haber: haberInv,
              monedaId: 1, // ⭐ SIEMPRE SOLES
              tipoCambio: ordenCompra.tipoCambio,
              centroCostoId: ordenCompra.centroCostoId,
              entidadComercialId: ordenCompra.proveedorId,
              tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
              numeroDocumentoOrigen: ordenCompra.numeroDocumento,
              fechaDocumentoOrigen: ordenCompra.fechaDocumento,
            });

            if (productoConInventario.producto.cuentaVariacionId) {
              borrador.detalles.push({
                numeroLinea: numeroLinea++,
                planCuentaId: productoConInventario.producto.cuentaVariacionId,
                glosa: `Variación de Existencias - ${referenciaDoc}`,
                debe: debeVar,
                haber: haberVar,
                monedaId: 1, // ⭐ SIEMPRE SOLES
                tipoCambio: ordenCompra.tipoCambio,
                entidadComercialId: ordenCompra.proveedorId,
                tipoDocumentoOrigenId: ordenCompra.tipoDocumentoId,
                numeroDocumentoOrigen: ordenCompra.numeroDocumento,
                fechaDocumentoOrigen: ordenCompra.fechaDocumento,
              });
            }
          }
        }
      }
    }

    // ========================================
    // AGREGAR WARNINGS AL BORRADOR
    // ========================================
    if (warnings.length > 0) {
      borrador.warnings = warnings;
    }

    // ========================================
    // 🔍 DIAGNÓSTICO FINAL DE CUADRE
    // ========================================
    const totalDebe = borrador.detalles.reduce((sum, d) => sum + Number(d.debe || 0), 0);
    const totalHaber = borrador.detalles.reduce((sum, d) => sum + Number(d.haber || 0), 0);
    const diferencia = totalDebe - totalHaber;

    if ((ordenCompra.anticiposAplicados || []).length > 0) {
      const factor = Number(ordenCompra.monedaId) === 1 ? 1 : Number(ordenCompra.tipoCambio) || 1;
      borrador.totalDebe = Math.round((totalDebe / factor) * 100) / 100;
      borrador.totalHaber = Math.round((totalHaber / factor) * 100) / 100;
    }

    return borrador;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};
/**
 * Genera asiento de destino para centro de costo (92xxxx / 791101)
 * Solo aplica para Facturas, Boletas y Notas de Débito
 * NO aplica para Notas de Crédito ni Saldos Iniciales
 */
const generarAsientoDestinoCentroCosto = async (ordenCompraId, prismaClient = prisma) => {
  try {
    const ordenCompra = await prismaClient.ordenCompra.findUnique({
      where: { id: ordenCompraId },
      include: {
        empresa: true,
        periodoContable: true,
        tipoDocumento: true,
        tipoDocumentoFinal: true,
        proveedor: true,
        moneda: true,
        centroCosto: {
          include: {
            cuentaContable: {
              include: {
                cuentaPadre: true,
              },
            },
          },
        },
        detalles: {
          include: {
            producto: true,
          },
        },
      },
    });

    if (!ordenCompra) {
      throw new NotFoundError("OrdenCompra no encontrada");
    }

    // Validar condiciones para generar el asiento
    const esSaldoInicial = ordenCompra.tipoDocumento?.codigo?.startsWith("SI");
    const esNotaCredito = Number(ordenCompra.tipoDocumentoFinalId) === 8;

    // NO generar asiento si es NC o SI
    if (esNotaCredito || esSaldoInicial) {
      return null;
    }

    // Validar que tenga centro de costo con cuenta contable
    if (!ordenCompra.centroCostoId || !ordenCompra.centroCosto?.cuentaContableId) {
      return null;
    }

    // ⭐ Función helper para formatear referencia del documento
    const obtenerReferenciaDocumento = () => {
      const proveedor = ordenCompra.proveedor?.razonSocial || 'Proveedor';
      const moneda = ordenCompra.moneda?.simbolo || '';
      const monto = Math.abs(Number(ordenCompra.subtotal)).toFixed(2);

      if (ordenCompra.tipoDocumentoFinal && ordenCompra.numeroDocumentoFinal && ordenCompra.fechaFacturacion) {
        const fecha = new Date(ordenCompra.fechaFacturacion);
        const fechaFormateada = `${String(fecha.getDate()).padStart(2, '0')}/${String(fecha.getMonth() + 1).padStart(2, '0')}/${fecha.getFullYear()}`;
        return `${proveedor} - ${ordenCompra.tipoDocumentoFinal.codigo} ${ordenCompra.numeroDocumentoFinal} ${fechaFormateada} - ${moneda} ${monto}`;
      }
      // Fallback a número de OC si no hay documento final
      return `OC ${ordenCompra.numeroDocumento} - ${proveedor} - ${moneda} ${monto}`;
    };
    const referenciaDoc = obtenerReferenciaDocumento();

    // Buscar cuenta 791101 (Cargas Imputables)
    const cuenta791101 = await prismaClient.planCuentasContable.findFirst({
      where: {
        codigoCuenta: "791101",
        activo: true,
      },
    });

    if (!cuenta791101) {
      throw new ValidationError(
        "No se encontró la cuenta 791101 (Cargas Imputables). Configure el plan de cuentas antes de generar el asiento."
      );
    }

    // ⭐ CALCULAR SUBTOTAL AJUSTADO
    // Debe coincidir con la suma de detalles 60xxx del asiento principal
    // Para evitar descuadres por redondeo, sumamos los detalles convertidos
    let subtotalEnSoles = 0;

    for (const detalle of ordenCompra.detalles) {
      const subtotalDetalle = Number(detalle.subtotal);
      const montoDetalle = convertirMontoASoles(subtotalDetalle, ordenCompra);
      subtotalEnSoles += montoDetalle;
    }

    // Redondear a 2 decimales
    subtotalEnSoles = Math.round(subtotalEnSoles * 100) / 100;
    if (subtotalEnSoles === 0) {
      return null;
    }

    // Determinar tipo de libro según esGerencial de la orden
    const tipoLibro = ordenCompra.esGerencial ? "GERENCIAL" : "FISCAL";

    // Crear borrador del asiento de destino
    const subtotalOriginal = Number(ordenCompra.subtotal) || 0;

    // ⭐ CALCULAR TOTALES SEGÚN MONEDA DEL ASIENTO
    // Si es USD, usar subtotalOriginal; si es PEN, usar subtotalEnSoles
    const esDolares = Number(ordenCompra.monedaId) === 2;
    const totalDebeHaber = esDolares
      ? Math.round(subtotalOriginal * 100) / 100
      : Math.round(subtotalEnSoles * 100) / 100;

    const borrador = {
      empresaId: ordenCompra.empresaId,
      periodoContableId: ordenCompra.periodoContableId,
      fechaAsiento: ordenCompra.fechaContable,
      glosa: `COSTO DE PRODUCCION - C.C: ${ordenCompra.centroCosto.Nombre} - ${referenciaDoc}`,
      tipoLibro: tipoLibro,
      origenAsiento: "AUTOMATICO",
      monedaId: Number(ordenCompra.monedaId),
      tipoCambio: Number(ordenCompra.tipoCambio),
      totalDebe: Number(totalDebeHaber),
      totalHaber: Number(totalDebeHaber),
      detalles: [],
    };

    let numeroLinea = 1;

    // ⭐ Usar valores absolutos (NC no invierte este asiento, simplemente no se genera)
    // Línea DEBE: Centro de Costo (92xxxx)
    borrador.detalles.push({
      numeroLinea: numeroLinea++,
      planCuentaId: ordenCompra.centroCosto.cuentaContableId,
      glosa: `COSTO DE PRODUCCION - C.C: ${ordenCompra.centroCosto.Nombre} - ${referenciaDoc}`,
      debe: Math.abs(subtotalEnSoles),
      haber: 0,
      monedaId: 1,
      tipoCambio: ordenCompra.tipoCambio,
      debeMonedaExtranjera: subtotalOriginal,
      haberMonedaExtranjera: 0,
      entidadComercialId: ordenCompra.proveedorId,
    });

    borrador.detalles.push({
      numeroLinea: numeroLinea++,
      planCuentaId: cuenta791101.id,
      glosa: `Transferencia cargas imputables - ${referenciaDoc}`,
      debe: 0,
      haber: Math.abs(subtotalEnSoles),
      monedaId: 1,
      tipoCambio: ordenCompra.tipoCambio,
      debeMonedaExtranjera: 0,
      haberMonedaExtranjera: subtotalOriginal,
      entidadComercialId: ordenCompra.proveedorId,
    });

    return borrador;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};
/**
 * Guarda el asiento contable editado por el usuario y lo vincula a la OrdenCompra
 * Patrón: Igual a PreFactura.guardarAsientoContable
 * 
 * @param {BigInt} ordenCompraId - ID de la OrdenCompra
 * @param {Object} asientoData - Datos del asiento editado por el usuario
 * @param {BigInt} creadoPor - ID del usuario que crea el asiento
 * @returns {Promise<Object>} - Asiento contable creado
 */
const guardarAsientoContable = async (ordenCompraId, asientoData, creadoPor) => {
  try {
    // ⭐ VALIDAR QUE asientoData TENGA LA ESTRUCTURA CORRECTA

    if (!asientoData) {
      throw new ValidationError("No se recibieron datos del asiento contable");
    }

    if (!asientoData.detalles || !Array.isArray(asientoData.detalles)) {
      throw new ValidationError(
        `Estructura de asiento inválida. Se esperaba 'detalles' como array, se recibió: ${typeof asientoData.detalles}`
      );
    }

    if (asientoData.detalles.length === 0) {
      throw new ValidationError("El asiento debe tener al menos un detalle");
    }

    // ✅ DETECTAR SI ES EDICIÓN O CREACIÓN
    const esEdicion = asientoData.id !== undefined && asientoData.id !== null;

    // Buscar submódulo "OrdenCompra" dinámicamente
    const submodulo = await prisma.submoduloSistema.findFirst({
      where: {
        nombreModeloOrigen: "OrdenCompra",
        activo: true,
      },
    });

    if (!submodulo) {
      throw new ValidationError(
        'No se encontró el submódulo "OrdenCompra" en el sistema.'
      );
    }

    // ⭐ Calcular totales EN MONEDA ORIGINAL del documento
    // Los detalles están en soles, pero el encabezado debe mostrar el total original
    const MONEDA_SOLES_ID = 1;
    const tipoCambio = Number(asientoData.tipoCambio) || 1;

    // ⭐ LA RETENCIÓN YA VIENE APLICADA DESDE generarBorradorAsiento
    // NO hacer nada aquí, solo validar cuadratura



    // Calcular totales en soles (de los detalles) para validación de cuadre
    const totalDebeEnSoles = asientoData.detalles.reduce(
      (sum, d) => sum + Math.abs(Number(d.debe || 0)),
      0
    );
    const totalHaberEnSoles = asientoData.detalles.reduce(
      (sum, d) => sum + Math.abs(Number(d.haber || 0)),
      0
    );

    // ⭐ USAR TOTALES DEL ASIENTO SI VIENEN DEFINIDOS (desde generarBorradorAsiento)
    // Si no vienen, calcular desde los detalles (compatibilidad con asientos antiguos)

    const totalDebe = asientoData.totalDebe !== undefined && asientoData.totalDebe !== null
      ? Number(asientoData.totalDebe)
      : (Number(asientoData.monedaId) === MONEDA_SOLES_ID
        ? totalDebeEnSoles
        : Math.round((totalDebeEnSoles / tipoCambio) * 100) / 100);

    const totalHaber = asientoData.totalHaber !== undefined && asientoData.totalHaber !== null
      ? Number(asientoData.totalHaber)
      : (Number(asientoData.monedaId) === MONEDA_SOLES_ID
        ? totalHaberEnSoles
        : Math.round((totalHaberEnSoles / tipoCambio) * 100) / 100);


    // ⭐ Validar cuadratura en SOLES (detalles), NO en moneda original
    const diferenciaEnSoles = totalDebeEnSoles - totalHaberEnSoles;

    if (Math.abs(diferenciaEnSoles) > 0.02) {
      throw new ValidationError(
        `El asiento no está cuadrado. Diferencia en soles: ${diferenciaEnSoles.toFixed(2)}`
      );
    }

    // Calcular diferencia en moneda original solo para registro
    const diferencia = totalDebe - totalHaber;

    // Buscar estado "PENDIENTE" para Asientos Contables
    const estadoPendiente = await prisma.estadoMultiFuncion.findFirst({
      where: { id: Number(ESTADO_ASIENTO_CONTABLE.PENDIENTE) },
    });

    if (!estadoPendiente) {
      throw new ValidationError(
        "No se encontró el estado 'PENDIENTE' para asientos contables."
      );
    }

    return await prisma.$transaction(async (tx) => {
      let asiento;

      // Obtener OrdenCompra completa para heredar campos del documento final
      // Se obtiene antes de los bloques condicionales para estar disponible en ambos
      const ordenCompraCompleta = await tx.ordenCompra.findUnique({
        where: { id: ordenCompraId },
        include: {
          submoduloOrigen: true,
        }
      });

      // Validar que no se intente modificar asientos de Rendición de Gastos
      if (ordenCompraCompleta?.submoduloOrigen?.ruta === 'rendicionGastos') {
        throw new ValidationError(
          'Los asientos contables de Rendición de Gastos no pueden ser modificados desde Orden de Compra. ' +
          'Debe regenerarlos desde el módulo de Rendición de Gastos donde se creó el gasto original.'
        );
      }
      if (esEdicion) {
        // ✅ EDITAR: Actualizar asiento existente SIN eliminar registros
        // Primero, obtener IDs de detalles existentes
        const detallesExistentes = await tx.detalleAsientoContable.findMany({
          where: { asientoContableId: Number(asientoData.id) },
          select: { id: true },
        });
        // Actualizar asiento (siempre vuelve a PENDIENTE al editar)
        asiento = await tx.asientoContable.update({
          where: { id: Number(asientoData.id) },
          data: {
            fechaAsiento: asientoData.fechaAsiento,
            glosa: asientoData.glosa,
            tipoLibro: asientoData.tipoLibro,
            estadoId: estadoPendiente.id,
            totalDebe: totalDebe,
            totalHaber: totalHaber,
            diferencia: diferencia,
            estaCuadrado: Math.abs(diferencia) < 0.01,
            monedaId: asientoData.monedaId,
            tipoCambio: asientoData.tipoCambio,
            esGerencial: ordenCompraCompleta?.esGerencial || false,
          },
        });

        // Actualizar detalles uno por uno (UPDATE, no DELETE+CREATE)
        for (let i = 0; i < asientoData.detalles.length; i++) {
          const detalle = asientoData.detalles[i];
          const detalleExistente = detallesExistentes[i];

          if (detalleExistente) {
            // Actualizar detalle existente
            await tx.detalleAsientoContable.update({
              where: { id: detalleExistente.id },
              data: {
                numeroLinea: detalle.numeroLinea,
                planCuentaId: detalle.planCuentaId,
                glosa: detalle.glosa,
                debe: detalle.debe,
                haber: detalle.haber,
                monedaId: 1,
                tipoCambio: asientoData.tipoCambio,
                debeMonedaExtranjera: detalle.debeMonedaExtranjera || null,
                haberMonedaExtranjera: detalle.haberMonedaExtranjera || null,
                centroCostoId: detalle.centroCostoId || null,
                entidadComercialId: detalle.entidadComercialId || null,
                tipoDocumentoOrigenId: ordenCompraCompleta?.tipoDocumentoFinalId || null,
                numeroDocumentoOrigen: ordenCompraCompleta?.numeroDocumentoFinal || null,
                fechaDocumentoOrigen: ordenCompraCompleta?.fechaFacturacion || null,
                fechaVenceDocumentoOrigen: ordenCompraCompleta?.fechaVencimiento || null,
              },
            });
          } else {
            // Crear nuevo detalle si hay más detalles que antes
            await tx.detalleAsientoContable.create({
              data: {
                asientoContableId: Number(asientoData.id),
                numeroLinea: detalle.numeroLinea,
                planCuentaId: detalle.planCuentaId,
                glosa: detalle.glosa,
                debe: detalle.debe,
                haber: detalle.haber,
                monedaId: 1,
                tipoCambio: asientoData.tipoCambio,
                debeMonedaExtranjera: detalle.debeMonedaExtranjera || null,
                haberMonedaExtranjera: detalle.haberMonedaExtranjera || null,
                centroCostoId: detalle.centroCostoId || null,
                entidadComercialId: detalle.entidadComercialId || null,
                tipoDocumentoOrigenId: ordenCompraCompleta?.tipoDocumentoFinalId || null,
                numeroDocumentoOrigen: ordenCompraCompleta?.numeroDocumentoFinal || null,
                fechaDocumentoOrigen: ordenCompraCompleta?.fechaFacturacion || null,
                fechaVenceDocumentoOrigen: ordenCompraCompleta?.fechaVencimiento || null,
                submoduloOrigenLineaId: submodulo.id,
                procesoOrigenLineaId: ordenCompraId,
                creadoPor: creadoPor,
              },
            });
          }
        }

        // Si había más detalles antes, marcarlos como inactivos (NO eliminar)
        if (detallesExistentes.length > asientoData.detalles.length) {
          const idsAMantener = detallesExistentes
            .slice(0, asientoData.detalles.length)
            .map((d) => d.id);

          // Aquí podrías agregar un campo 'activo' en el schema
          // Por ahora, los dejamos (no se eliminan)
        }
      } else {
        // ✅ CREAR: Nuevo asiento
        // Obtener OrdenCompra completa para heredar campos
        const ordenCompraCompleta = await tx.ordenCompra.findUnique({
          where: { id: ordenCompraId },
          select: {
            esGerencial: true,
            tipoDocumentoFinalId: true,
            numeroDocumentoFinal: true,
            fechaFacturacion: true,
            fechaVencimiento: true,
          }
        });

        // Obtener último asiento del período para calcular correlativo
        const ultimoAsiento = await tx.asientoContable.findFirst({
          where: {
            empresaId: asientoData.empresaId,
            periodoContableId: asientoData.periodoContableId,
          },
          orderBy: { correlativo: "desc" },
        });

        const nuevoCorrelativo = ultimoAsiento
          ? ultimoAsiento.correlativo + 1
          : 1;
        const numeroAsiento = `ASI-${new Date().getFullYear()}-${String(nuevoCorrelativo).padStart(5, "0")}`;

        asiento = await tx.asientoContable.create({
          data: {
            empresaId: asientoData.empresaId,
            periodoContableId: asientoData.periodoContableId,
            numeroAsiento: numeroAsiento,
            correlativo: nuevoCorrelativo,
            fechaAsiento: asientoData.fechaAsiento,
            glosa: asientoData.glosa,
            tipoLibro: asientoData.tipoLibro,
            tipoLibroId: asientoData.esSaldoInicial ? TIPO_LIBRO.DIARIO : TIPO_LIBRO.COMPRAS,
            origenAsiento: "AUTOMATICO",
            submoduloOrigenId: submodulo.id,
            procesoOrigenId: ordenCompraId,
            estadoId: estadoPendiente.id,
            totalDebe: totalDebe,
            totalHaber: totalHaber,
            diferencia: diferencia,
            estaCuadrado: Math.abs(diferencia) < 0.01,
            monedaId: asientoData.monedaId,
            tipoCambio: asientoData.tipoCambio,
            esGerencial: ordenCompraCompleta?.esGerencial || false,
            esSaldoInicial: asientoData.esSaldoInicial || false,
            creadoPor: creadoPor,
            ordenesCompra: {
              connect: { id: ordenCompraId },
            },
            detalles: {
              create: asientoData.detalles.map((detalle) => ({
                numeroLinea: detalle.numeroLinea,
                planCuentaId: detalle.planCuentaId,
                glosa: detalle.glosa,
                debe: detalle.debe,
                haber: detalle.haber,
                monedaId: 1,
                tipoCambio: asientoData.tipoCambio,
                debeMonedaExtranjera: detalle.debeMonedaExtranjera || null,
                haberMonedaExtranjera: detalle.haberMonedaExtranjera || null,
                centroCostoId: detalle.centroCostoId || null,
                entidadComercialId: detalle.entidadComercialId || null,
                tipoDocumentoOrigenId: ordenCompraCompleta?.tipoDocumentoFinalId || null,
                numeroDocumentoOrigen: ordenCompraCompleta?.numeroDocumentoFinal || null,
                fechaDocumentoOrigen: ordenCompraCompleta?.fechaFacturacion || null,
                fechaVenceDocumentoOrigen: ordenCompraCompleta?.fechaVencimiento || null,
                submoduloOrigenLineaId: submodulo.id,
                procesoOrigenLineaId: ordenCompraId,
                creadoPor: creadoPor,
              })),
            },
          },
        });
      }
      // ⭐ GENERAR ASIENTO DE DESTINO (92xxxx / 791101) si aplica
      let asientoDestino = null;
      if (!esEdicion) {
        // Solo generar asiento destino en creación, no en edición
        try {
          const borradorDestino = await generarAsientoDestinoCentroCosto(ordenCompraId, tx);

          if (borradorDestino) {
            // ⭐ USAR TOTALES DEL BORRADOR (ya calculados según moneda)
            const totalDebeDestino = Number(borradorDestino.totalDebe);
            const totalHaberDestino = Number(borradorDestino.totalHaber);
            const diferenciaDestino = totalDebeDestino - totalHaberDestino;

            // Generar numeroAsiento y correlativo para asiento destino
            const ultimoAsientoDestino = await tx.asientoContable.findFirst({
              where: {
                empresaId: borradorDestino.empresaId,
                periodoContableId: borradorDestino.periodoContableId,
              },
              orderBy: { correlativo: "desc" },
            });

            const nuevoCorrelativoDestino = ultimoAsientoDestino
              ? ultimoAsientoDestino.correlativo + 1
              : 1;
            const numeroAsientoDestino = `ASI-${new Date().getFullYear()}-${String(nuevoCorrelativoDestino).padStart(5, "0")}`;

            asientoDestino = await tx.asientoContable.create({
              data: {
                empresaId: borradorDestino.empresaId,
                periodoContableId: borradorDestino.periodoContableId,
                numeroAsiento: numeroAsientoDestino,
                correlativo: nuevoCorrelativoDestino,
                fechaAsiento: borradorDestino.fechaAsiento,
                glosa: borradorDestino.glosa,
                tipoLibro: borradorDestino.tipoLibro,
                tipoLibroId: borradorDestino.esSaldoInicial ? TIPO_LIBRO.DIARIO : TIPO_LIBRO.COMPRAS,
                origenAsiento: "AUTOMATICO",
                submoduloOrigenId: submodulo.id,
                procesoOrigenId: ordenCompraId,
                estadoId: estadoPendiente.id,
                totalDebe: totalDebeDestino,
                totalHaber: totalHaberDestino,
                diferencia: diferenciaDestino,
                estaCuadrado: Math.abs(diferenciaDestino) < 0.01,
                monedaId: borradorDestino.monedaId,
                tipoCambio: borradorDestino.tipoCambio,
                esGerencial: ordenCompraCompleta?.esGerencial || false,
                creadoPor: creadoPor,
                ordenesCompra: {
                  connect: { id: ordenCompraId },
                },
                detalles: {
                  create: borradorDestino.detalles.map((detalle) => ({
                    numeroLinea: detalle.numeroLinea,
                    planCuentaId: detalle.planCuentaId,
                    glosa: detalle.glosa,
                    debe: detalle.debe,
                    haber: detalle.haber,
                    monedaId: 1,
                    tipoCambio: borradorDestino.tipoCambio,
                    debeMonedaExtranjera: detalle.debeMonedaExtranjera || null,
                    haberMonedaExtranjera: detalle.haberMonedaExtranjera || null,
                    centroCostoId: detalle.centroCostoId || null,
                    entidadComercialId: detalle.entidadComercialId || null,
                    tipoDocumentoOrigenId: detalle.tipoDocumentoOrigenId || null,
                    numeroDocumentoOrigen: detalle.numeroDocumentoOrigen || null,
                    fechaDocumentoOrigen: detalle.fechaDocumentoOrigen || null,
                    submoduloOrigenLineaId: submodulo.id,
                    procesoOrigenLineaId: ordenCompraId,
                    creadoPor: creadoPor,
                  })),
                },
              },
            });
          }
        } catch (errDestino) {
          // No fallar la transacción principal si falla el asiento destino
        }
      }

      // Retornar asiento principal con detalles y planCuenta incluidos
      const asientoPrincipal = await tx.asientoContable.findUnique({
        where: { id: asiento.id },
        include: {
          detalles: {
            include: {
              planCuenta: true,
            },
            orderBy: { numeroLinea: "asc" },
          },
        },
      });

      // Retornar ambos asientos si se generó el destino
      return {
        asientoPrincipal,
        asientoDestino: asientoDestino ? await tx.asientoContable.findUnique({
          where: { id: asientoDestino.id },
          include: {
            detalles: {
              include: {
                planCuenta: true,
              },
              orderBy: { numeroLinea: "asc" },
            },
          },
        }) : null,
      };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Elimina un asiento contable específico
 * Patrón: Igual a PreFactura.eliminarAsientoContable
 * 
 * @param {BigInt} asientoId - ID del asiento a eliminar
 * @returns {Promise<boolean>} - true si se eliminó correctamente
 */
const eliminarAsientoContable = async (asientoId) => {
  try {
    const asiento = await prisma.asientoContable.findUnique({
      where: { id: asientoId },
    });

    if (!asiento) {
      throw new NotFoundError("Asiento contable no encontrado");
    }

    // Validar que NO esté aprobado
    if (Number(asiento.estadoId) === ESTADO_ASIENTO_CONTABLE.APROBADO) {
      throw new ValidationError(
        "No se puede eliminar un asiento contable aprobado. Debe desaprobarlo primero."
      );
    }

    await prisma.asientoContable.delete({ where: { id: asientoId } });
    return true;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Asigna un centro de costo a múltiples órdenes de compra de forma masiva
 * Utiliza updateMany para actualizar todos los registros en una sola transacción
 * 
 * @param {number} centroCostoId - ID del centro de costo a asignar
 * @param {Array<number>} ordenesIds - Array de IDs de órdenes de compra a actualizar
 * @returns {Promise<Object>} Objeto con success, count y message
 * @throws {DatabaseError} Si ocurre un error de base de datos
 */
const asignarCentroCostoMasivo = async (centroCostoId, ordenesIds) => {
  try {
    const resultado = await prisma.ordenCompra.updateMany({
      where: {
        id: {
          in: ordenesIds.map(id => BigInt(id))
        }
      },
      data: {
        centroCostoId: BigInt(centroCostoId)
      }
    });

    return {
      success: true,
      count: resultado.count,
      message: `${resultado.count} órdenes actualizadas correctamente`
    };
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Asigna un activo a múltiples órdenes de compra de forma masiva
 * Actualiza el campo activoAfectoId en todas las órdenes seleccionadas
 * Utiliza updateMany para operación atómica en base de datos
 * 
 * PROPÓSITO: Permite identificar a qué activo pertenece el gasto de cada orden de compra,
 * facilitando la trazabilidad de gastos que afectan activos específicos de la empresa.
 * 
 * @param {number} activoId - ID del activo a asignar
 * @param {Array<number>} ordenesIds - Array de IDs de órdenes de compra a actualizar
 * @returns {Promise<Object>} Objeto con success, count y message indicando cantidad de registros actualizados
 * @throws {ValidationError} Si el activo especificado no existe
 * @throws {DatabaseError} Si ocurre un error de base de datos (código P*)
 * 
 * @example
 * const resultado = await asignarActivoMasivo(5, [1, 2, 3]);
 * // { success: true, count: 3, message: "3 orden(es) de compra actualizada(s) con activo correctamente" }
 */
const asignarActivoMasivo = async (activoId, ordenesIds) => {
  try {
    // Validar que el activo existe antes de asignar
    const activo = await prisma.activo.findUnique({
      where: { id: BigInt(activoId) }
    });

    if (!activo) {
      throw new ValidationError("El activo especificado no existe");
    }

    // Actualizar todas las órdenes seleccionadas en una sola operación
    const resultado = await prisma.ordenCompra.updateMany({
      where: {
        id: {
          in: ordenesIds.map(id => BigInt(id))
        }
      },
      data: {
        activoAfectoId: BigInt(activoId)
      }
    });

    return {
      success: true,
      count: resultado.count,
      message: `${resultado.count} orden(es) de compra actualizada(s) con activo correctamente`
    };
  } catch (err) {
    // Manejo de errores de Prisma (códigos P*)
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos al asignar activo", err.message);
    throw err;
  }
};

/**
 * Actualiza ÚNICAMENTE el tipo de cambio de una Orden de Compra.
 *
 * Creado para la Regeneración Masiva (FASE 0): corregir el TC histórico con el
 * TC Venta SUNAT de la fechaFacturacion antes de regenerar CxP y asientos.
 *
 * NO se usa el PUT genérico `actualizar()` porque con un payload parcial:
 *   - fuerza pagosPreviosSI = null,
 *   - recalcula totales/impuestos,
 *   - y ejecuta validarTipoCambio() con fechaDocumento (fecha incorrecta para SUNAT).
 *
 * Reglas:
 *   - No se modifica una OC ANULADA.
 *   - No se modifica si su CxP ya tiene pagos registrados: cambiar el TC de una deuda
 *     con dinero movido descuadraría pagos vs. CxP (mismo criterio que reactivar/regenerar).
 */
const actualizarTipoCambio = async (id, tipoCambio, usuarioId) => {
  try {
    const tc = Number(tipoCambio);
    if (!tc || tc <= 0) {
      throw new ValidationError("El tipo de cambio debe ser un número mayor a cero");
    }

    const ordenCompra = await prisma.ordenCompra.findUnique({
      where: { id },
      include: { cuentaPorPagar: true },
    });
    if (!ordenCompra) throw new NotFoundError("OrdenCompra no encontrada");

    if (Number(ordenCompra.estadoId) === ESTADO_ORDEN_COMPRA.ANULADO) {
      throw new ValidationError("No se puede modificar el tipo de cambio de una orden anulada");
    }

    const montoPagado = Number(ordenCompra.cuentaPorPagar?.montoPagado || 0);
    if (montoPagado > 0) {
      throw new ValidationError(
        `No se puede modificar el tipo de cambio: la CxP ya tiene pagos registrados (${montoPagado.toFixed(2)})`
      );
    }

    const actualizada = await prisma.ordenCompra.update({
      where: { id },
      data: {
        tipoCambio: tc,
        actualizadoEn: new Date(),
        actualizadoPor: usuarioId,
      },
      select: { id: true, tipoCambio: true },
    });

    return {
      id: actualizada.id,
      tipoCambioAnterior: Number(ordenCompra.tipoCambio || 0),
      tipoCambioNuevo: Number(actualizada.tipoCambio),
    };
  } catch (err) {
    if (err instanceof ValidationError || err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

// Quinto día hábil (lunes a viernes) del mes siguiente al período. El sistema no tiene tabla de feriados: los feriados
// no se descuentan, así que el plazo podría ser unos días más corto que el legal en meses con feriados.
const quintoDiaHabilMesSiguiente = (anio, mes) => {
  const fecha = new Date(anio, mes, 1); // "mes" va de 1 a 12: como índice de JS ya es el mes siguiente
  let habiles = 0;
  while (habiles < 5) {
    const dia = fecha.getDay();
    if (dia !== 0 && dia !== 6) habiles++;
    if (habiles < 5) fecha.setDate(fecha.getDate() + 1);
  }
  fecha.setHours(23, 59, 59, 999);
  return fecha;
};

const formatearFechaCorta = (fecha) =>
  `${String(fecha.getDate()).padStart(2, '0')}/${String(fecha.getMonth() + 1).padStart(2, '0')}/${fecha.getFullYear()}`;

/**
 * Registro de Compras: solo se declaran los comprobantes con detracción pagada por completo hasta el quinto día
 * hábil del mes siguiente al período. Devuelve, por orden de compra, si cumple y el motivo cuando no cumple.
 * Las compras sin detracción cumplen siempre (la retención y la percepción no condicionan el registro).
 */
async function evaluarDetraccionesRegistroCompras(ordenes, periodo) {
  // Una compra con detracción sale en el Registro del MES EN QUE SE PAGÓ la detracción (si es posterior a su periodo, saldrá en el
  // registro de ese mes por obtenerOrdenesCreditoFiscalPosterior). El plazo es, entonces, el último día del periodo consultado.
  const plazo = new Date(periodo.anio, periodo.mes, 0, 23, 59, 59, 999);
  const resultado = new Map();
  // Si el IGV de la compra ya se usó en otro periodo (periodoCreditoFiscalId), no se vuelve a declarar aquí: duplicaría el crédito
  const yaUsadas = ordenes.filter((oc) => oc.periodoCreditoFiscalId && Number(oc.periodoCreditoFiscalId) !== Number(periodo.id));
  yaUsadas.forEach((oc) => resultado.set(Number(oc.id), { cumple: false, motivo: 'El IGV de esta compra ya se usó en otro periodo' }));
  ordenes = ordenes.filter((oc) => !yaUsadas.includes(oc));
  const conDetraccion = ordenes.filter((oc) => oc.aplicaDetraccion);
  ordenes.filter((oc) => !oc.aplicaDetraccion).forEach((oc) => resultado.set(Number(oc.id), { cumple: true }));
  if (conDetraccion.length === 0) return { resultado, plazo };

  const detracciones = await prisma.detraccion.findMany({
    where: { ordenCompraId: { in: conDetraccion.map((oc) => oc.id) } },
    select: { id: true, ordenCompraId: true, saldoPendiente: true },
  });
  const detraccionPorOrden = new Map(detracciones.map((d) => [Number(d.ordenCompraId), d]));

  // Fecha del último pago de cada detracción (movimientos de caja no revertidos). El ITF y las comisiones de la
  // operación llevan la misma fecha del pago, por eso no hace falta distinguirlos.
  const movimientos = await prisma.movimientoCaja.groupBy({
    by: ['detraccionId'],
    where: { detraccionId: { in: detracciones.map((d) => d.id) }, NOT: { esReversion: true } },
    _max: { fechaOperacionMovCaja: true },
  });
  const ultimoPago = new Map(movimientos.map((m) => [Number(m.detraccionId), m._max.fechaOperacionMovCaja]));

  conDetraccion.forEach((oc) => {
    const detraccion = detraccionPorOrden.get(Number(oc.id));
    if (!detraccion) {
      return resultado.set(Number(oc.id), { cumple: false, motivo: 'Tiene detracción pero no se generó su registro de detracción' });
    }
    if (Number(detraccion.saldoPendiente) > 0) {
      return resultado.set(Number(oc.id), { cumple: false, motivo: `Detracción pendiente de pago (saldo ${Number(detraccion.saldoPendiente).toFixed(2)})` });
    }
    const fechaPago = ultimoPago.get(Number(detraccion.id));
    if (!fechaPago) {
      return resultado.set(Number(oc.id), { cumple: false, motivo: 'Detracción sin movimiento de pago registrado' });
    }
    if (new Date(fechaPago) > plazo) {
      return resultado.set(Number(oc.id), {
        cumple: false,
        motivo: `Detracción pagada el ${formatearFechaCorta(new Date(fechaPago))}, después de este periodo: su IGV saldrá en el Registro del mes del pago`,
      });
    }
    return resultado.set(Number(oc.id), { cumple: true });
  });
  return { resultado, plazo };
}

// Documentos oficiales que van al Registro de Compras SUNAT: factura, boleta, nota de crédito y nota de débito
const CODIGOS_SUNAT_REGISTRO_COMPRAS = ['01', '03', '07', '08'];

// Índice de mes (año * 12 + mes) para comparar periodos sin depender de los días
const indiceMes = (fecha) => fecha.getFullYear() * 12 + fecha.getMonth() + 1;

/**
 * Compras de periodos ANTERIORES cuyo IGV se puede usar en el periodo consultado.
 *  - La detracción está pagada por completo y el último pago cae en este mes o antes (si no, el IGV aún no es crédito fiscal).
 *  - El IGV todavía no se usó en ningún periodo (periodoCreditoFiscalId vacío), o ya se marcó en ESTE periodo (así el reporte da lo
 *    mismo al regenerarlo después de declarar).
 *  - La factura está dentro de los 12 meses: el periodo consultado no pasa del mes de emisión + 12 (en noviembre de 2026 se pueden
 *    usar las emitidas desde noviembre de 2025). Pasado ese plazo el crédito se pierde.
 * Incluye tanto las de detracción pagada fuera de plazo como las pagadas a tiempo cuyo IGV no se usó en su propio periodo.
 * Devuelve también la fecha de anotación para el TXT: la del depósito si cae en el periodo; si no, el último día del periodo.
 */
async function obtenerOrdenesCreditoFiscalPosterior(empresaId, periodo) {
  const inicioMes = new Date(periodo.anio, periodo.mes - 1, 1);
  const finMes = new Date(periodo.anio, periodo.mes, 0, 23, 59, 59, 999);
  const indicePeriodo = periodo.anio * 12 + periodo.mes;
  // Margen en base de datos (la regla exacta se aplica abajo): nada emitido antes de hace 13 meses puede estar vigente
  const emitidasDesde = new Date(periodo.anio, periodo.mes - 1 - 13, 1);

  const detracciones = await prisma.detraccion.findMany({
    where: {
      saldoPendiente: { lte: 0 },
      ordenCompra: {
        empresaId,
        esGerencial: false,
        comprobanteRecibido: true,
        aplicaDetraccion: true,
        periodoContableId: { not: periodo.id },
        OR: [{ periodoCreditoFiscalId: null }, { periodoCreditoFiscalId: periodo.id }],
        AND: [{ OR: [{ fechaFacturacion: { gte: emitidasDesde } }, { fechaDocumento: { gte: emitidasDesde } }] }],
      },
    },
    select: {
      id: true,
      ordenCompra: {
        select: {
          id: true, numeroDocumento: true, numeroDocumentoFinal: true, total: true, fechaDocumento: true, fechaFacturacion: true,
          periodoContable: { select: { anio: true, mes: true } },
          proveedor: { select: { razonSocial: true } },
        },
      },
    },
  });
  if (detracciones.length === 0) return [];

  const ultimos = await prisma.movimientoCaja.groupBy({
    by: ['detraccionId'],
    where: { detraccionId: { in: detracciones.map((d) => d.id) }, NOT: { esReversion: true } },
    _max: { fechaOperacionMovCaja: true },
  });
  const ultimoPago = new Map(ultimos.map((m) => [Number(m.detraccionId), m._max.fechaOperacionMovCaja]));

  const resultado = [];
  for (const d of detracciones) {
    const oc = d.ordenCompra;
    const fechaPago = ultimoPago.get(Number(d.id)) ? new Date(ultimoPago.get(Number(d.id))) : null;
    const periodoOC = oc.periodoContable;
    if (!fechaPago || !periodoOC) continue;
    if (indiceMes(fechaPago) > indicePeriodo) continue; // el IGV todavía no es crédito fiscal en este periodo
    if (periodoOC.anio * 12 + periodoOC.mes >= indicePeriodo) continue; // del propio periodo o posterior: no es "de un mes anterior"
    const fechaEmision = new Date(oc.fechaFacturacion || oc.fechaDocumento);
    if (indicePeriodo > indiceMes(fechaEmision) + 12) continue; // pasados 12 meses el crédito se pierde
    const fechaAnotacion = indiceMes(fechaPago) === indicePeriodo ? fechaPago : finMes;
    resultado.push({
      id: oc.id,
      numeroDocumento: oc.numeroDocumentoFinal || oc.numeroDocumento,
      proveedor: oc.proveedor?.razonSocial || '',
      total: oc.total,
      fechaEmision,
      fechaPagoDetraccion: fechaPago,
      fechaAnotacion,
    });
  }
  return resultado;
}

/**
 * Compras fiscales con comprobante del período, separadas en las que se pueden declarar y las que quedan fuera por
 * la regla de la detracción. Lo usan el TXT SUNAT (internamente) y el Excel/PDF del Registro de Compras.
 */
const obtenerElegiblesRegistroCompras = async (empresaId, periodoContableId) => {
  const periodo = await prisma.periodoContable.findUnique({ where: { id: periodoContableId } });
  if (!periodo) throw new NotFoundError('Periodo no encontrado');

  const ordenes = await prisma.ordenCompra.findMany({
    where: { empresaId, periodoContableId, comprobanteRecibido: true, esGerencial: false },
    select: { id: true, numeroDocumento: true, aplicaDetraccion: true, periodoCreditoFiscalId: true, total: true, proveedor: { select: { razonSocial: true } } },
  });
  const { resultado, plazo } = await evaluarDetraccionesRegistroCompras(ordenes, periodo);
  const creditoPosterior = await obtenerOrdenesCreditoFiscalPosterior(empresaId, periodo);

  return {
    plazoDetraccion: plazo,
    // Compras de meses anteriores que entran en este registro solo por su IGV (detracción pagada en este mes, fuera de plazo)
    creditoPosterior,
    idsCreditoPosterior: creditoPosterior.map((oc) => oc.id),
    idsElegibles: ordenes.filter((oc) => resultado.get(Number(oc.id))?.cumple).map((oc) => oc.id),
    excluidas: ordenes
      .filter((oc) => !resultado.get(Number(oc.id))?.cumple)
      .map((oc) => ({
        id: oc.id,
        numeroDocumento: oc.numeroDocumento,
        proveedor: oc.proveedor?.razonSocial || '',
        total: oc.total,
        motivo: resultado.get(Number(oc.id))?.motivo,
      })),
  };
};

/**
 * "Declarar periodo": marca como usado en este periodo el IGV de todas las compras que salen en su Registro de Compras (las del propio
 * periodo que cumplen la regla de la detracción y las de meses anteriores con IGV sin usar). Así no vuelven a salir en otro periodo.
 * Solo se marcan los documentos oficiales (factura, boleta, NC, ND) y no los saldos iniciales, igual que el TXT.
 */
const declararPeriodoRegistroCompras = async (empresaId, periodoContableId) => {
  try {
    const periodo = await prisma.periodoContable.findFirst({ where: { id: periodoContableId, empresaId } });
    if (!periodo) throw new NotFoundError('El periodo no existe para esa empresa');
    const elegibles = await obtenerElegiblesRegistroCompras(empresaId, periodoContableId);
    const ids = [...elegibles.idsElegibles, ...elegibles.idsCreditoPosterior].map(Number);
    const resultado = await prisma.ordenCompra.updateMany({
      where: {
        id: { in: ids },
        OR: [{ periodoCreditoFiscalId: null }, { periodoCreditoFiscalId: periodoContableId }],
        tipoDocumentoFinal: { codigoSunat: { in: CODIGOS_SUNAT_REGISTRO_COMPRAS } },
        tipoDocumento: { codigo: { not: { startsWith: 'SI' } } },
      },
      data: { periodoCreditoFiscalId: periodoContableId },
    });
    return { periodo: periodo.nombrePeriodo, comprasMarcadas: resultado.count, deMesesAnteriores: elegibles.idsCreditoPosterior.length };
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
};

/** Deshace "Declarar periodo": las compras vuelven a quedar con el IGV sin usar para poder declararlas en este u otro periodo. */
const reabrirPeriodoRegistroCompras = async (empresaId, periodoContableId) => {
  try {
    const periodo = await prisma.periodoContable.findFirst({ where: { id: periodoContableId, empresaId } });
    if (!periodo) throw new NotFoundError('El periodo no existe para esa empresa');
    const resultado = await prisma.ordenCompra.updateMany({
      where: { empresaId, periodoCreditoFiscalId: periodoContableId },
      data: { periodoCreditoFiscalId: null },
    });
    return { periodo: periodo.nombrePeriodo, comprasLiberadas: resultado.count };
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
};

/**
 * IGV por vencer: compras con detracción cuyo IGV todavía no se usó, con su fecha límite (mes de emisión + 12 meses, hasta el último día
 * de ese mes) y qué falta para usarlo: pagar la detracción o incluirlo en el Registro de Compras. Ordenadas por el vencimiento más cercano.
 * Por defecto no se listan las ya vencidas (crédito perdido); con incluirVencidas se muestran para revisarlas con el contador.
 */
const obtenerIgvPorVencer = async (empresaId, { incluirVencidas = false, diasAviso = 90 } = {}) => {
  try {
    const hoy = new Date();
    const ordenes = await prisma.ordenCompra.findMany({
      where: {
        empresaId,
        esGerencial: false,
        comprobanteRecibido: true,
        aplicaDetraccion: true,
        periodoCreditoFiscalId: null,
        estadoId: { notIn: [38, 40] },
        tipoDocumentoFinal: { codigoSunat: { in: CODIGOS_SUNAT_REGISTRO_COMPRAS } },
        tipoDocumento: { codigo: { not: { startsWith: 'SI' } } },
      },
      select: {
        id: true, numeroDocumento: true, numeroDocumentoFinal: true, fechaDocumento: true, fechaFacturacion: true, totalIGV: true, total: true, tipoCambio: true,
        proveedor: { select: { razonSocial: true } },
        moneda: { select: { codigoSunat: true, simbolo: true } },
        periodoContable: { select: { nombrePeriodo: true } },
      },
    });
    if (ordenes.length === 0) return [];

    const detracciones = await prisma.detraccion.findMany({
      where: { ordenCompraId: { in: ordenes.map((o) => o.id) } },
      select: { id: true, ordenCompraId: true, saldoPendiente: true },
    });
    const detraccionPorOrden = new Map(detracciones.map((d) => [Number(d.ordenCompraId), d]));
    const ultimos = await prisma.movimientoCaja.groupBy({
      by: ['detraccionId'],
      where: { detraccionId: { in: detracciones.map((d) => d.id) }, NOT: { esReversion: true } },
      _max: { fechaOperacionMovCaja: true },
    });
    const ultimoPago = new Map(ultimos.map((m) => [Number(m.detraccionId), m._max.fechaOperacionMovCaja]));

    const filas = [];
    for (const oc of ordenes) {
      const fechaEmision = new Date(oc.fechaFacturacion || oc.fechaDocumento);
      // Último día del mes de emisión + 12 meses
      const fechaLimite = new Date(fechaEmision.getFullYear(), fechaEmision.getMonth() + 13, 0, 23, 59, 59, 999);
      const diasRestantes = Math.ceil((fechaLimite.getTime() - hoy.getTime()) / 86400000);
      const vencida = diasRestantes < 0;
      if (vencida && !incluirVencidas) continue;
      const detraccion = detraccionPorOrden.get(Number(oc.id));
      const saldoDetraccion = detraccion ? Number(detraccion.saldoPendiente) : null;
      const fechaPagoDetraccion = detraccion ? ultimoPago.get(Number(detraccion.id)) || null : null;
      const igv = Number(oc.totalIGV || 0);
      const esPEN = oc.moneda?.codigoSunat === 'PEN';
      filas.push({
        id: oc.id,
        numeroDocumento: oc.numeroDocumentoFinal || oc.numeroDocumento,
        proveedor: oc.proveedor?.razonSocial || '',
        periodoCompra: oc.periodoContable?.nombrePeriodo || '',
        fechaEmision,
        igv,
        igvPEN: Math.round(igv * (esPEN ? 1 : Number(oc.tipoCambio || 1)) * 100) / 100,
        moneda: oc.moneda?.simbolo || '',
        detraccionPendiente: saldoDetraccion !== null && saldoDetraccion > 0,
        saldoDetraccion,
        fechaPagoDetraccion,
        fechaLimite,
        diasRestantes,
        estado: vencida ? 'VENCIDO' : diasRestantes <= diasAviso ? 'POR_VENCER' : 'VIGENTE',
        accion: vencida
          ? 'Crédito perdido: revisar con el contador'
          : saldoDetraccion !== null && saldoDetraccion > 0
            ? 'Pagar la detracción antes del límite'
            : 'Incluir en el Registro de Compras',
      });
    }
    return filas.sort((a, b) => a.fechaLimite - b.fechaLimite);
  } catch (err) {
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
};

/**
 * Marca o desmarca, documento por documento o en bloque, el IGV de compras como USADO en un periodo. El usuario es quien conoce qué se
 * declaró (por ejemplo con el sistema anterior): el sistema solo lo registra para no duplicar el crédito fiscal.
 *  - desmarcar: el IGV vuelve a quedar sin usar.
 *  - usarPeriodoPropio: cada compra queda usada en su propio periodo (lo habitual para lo ya declarado).
 *  - periodoContableId: todas quedan usadas en ese periodo (por ejemplo, una compra de enero usada en la declaración de noviembre).
 * Solo compras fiscales de la empresa; las demás se informan como omitidas con su motivo.
 */
const establecerCreditoFiscalCompras = async (empresaId, ordenesIds, { periodoContableId = null, usarPeriodoPropio = false, desmarcar = false } = {}) => {
  try {
    const ids = [...new Set((Array.isArray(ordenesIds) ? ordenesIds : []).map(Number).filter(Boolean))];
    if (ids.length === 0) throw new ValidationError('Seleccione al menos una compra.');
    if (!desmarcar && !usarPeriodoPropio && !periodoContableId) {
      throw new ValidationError('Indique en qué periodo se usó el IGV, o elija "su propio periodo".');
    }
    if (periodoContableId) {
      const periodo = await prisma.periodoContable.findFirst({ where: { id: Number(periodoContableId), empresaId } });
      if (!periodo) throw new NotFoundError('El periodo no existe para esa empresa');
    }

    const ordenes = await prisma.ordenCompra.findMany({
      where: { id: { in: ids } },
      select: { id: true, empresaId: true, numeroDocumento: true, numeroDocumentoFinal: true, esGerencial: true, periodoContableId: true },
    });
    const omitidas = [];
    const validas = [];
    for (const oc of ordenes) {
      const numero = oc.numeroDocumentoFinal || oc.numeroDocumento;
      if (Number(oc.empresaId) !== Number(empresaId)) omitidas.push({ id: oc.id, numero, motivo: 'Pertenece a otra empresa' });
      else if (oc.esGerencial) omitidas.push({ id: oc.id, numero, motivo: 'Es un documento gerencial: no entra en el Registro de Compras' });
      else validas.push(oc);
    }
    ids.filter((id) => !ordenes.some((o) => Number(o.id) === id)).forEach((id) => omitidas.push({ id, numero: String(id), motivo: 'No existe' }));

    let actualizadas = 0;
    await prisma.$transaction(async (tx) => {
      if (desmarcar || periodoContableId) {
        const r = await tx.ordenCompra.updateMany({
          where: { id: { in: validas.map((o) => o.id) } },
          data: { periodoCreditoFiscalId: desmarcar ? null : Number(periodoContableId) },
        });
        actualizadas = r.count;
        return;
      }
      // Cada compra queda usada en su propio periodo: se agrupa por periodo para actualizar en pocas consultas
      const porPeriodo = new Map();
      validas.forEach((o) => porPeriodo.set(Number(o.periodoContableId), [...(porPeriodo.get(Number(o.periodoContableId)) || []), o.id]));
      for (const [periodoId, lista] of porPeriodo) {
        const r = await tx.ordenCompra.updateMany({ where: { id: { in: lista } }, data: { periodoCreditoFiscalId: periodoId } });
        actualizadas += r.count;
      }
    });
    return { actualizadas, omitidas };
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
};

/**
 * Marca como usado, en bloque, el IGV de todas las compras fiscales de periodos hasta el indicado (cada una en su propio periodo),
 * excepto las de excluirIds: las compras cuyo IGV NO se usó y se quiere usar después. Es el arranque cuando lo anterior se declaró
 * con otro sistema. Con simular solo informa cuántas marcaría. Mismas reglas del Registro de Compras: documentos 01/03/07/08, sin
 * saldos iniciales, no anuladas, con comprobante recibido y sin marca previa.
 */
const marcarIgvUsadoHastaPeriodo = async (empresaId, hastaPeriodoContableId, { excluirIds = [], simular = false } = {}) => {
  try {
    const hasta = await prisma.periodoContable.findFirst({ where: { id: hastaPeriodoContableId, empresaId } });
    if (!hasta) throw new NotFoundError('El periodo no existe para esa empresa');
    const excluidas = (Array.isArray(excluirIds) ? excluirIds : []).map(Number).filter(Boolean);
    const candidatas = await prisma.ordenCompra.findMany({
      where: {
        empresaId,
        esGerencial: false,
        comprobanteRecibido: true,
        periodoCreditoFiscalId: null,
        estadoId: { notIn: [38, 40] },
        tipoDocumentoFinal: { codigoSunat: { in: CODIGOS_SUNAT_REGISTRO_COMPRAS } },
        tipoDocumento: { codigo: { not: { startsWith: 'SI' } } },
        periodoContable: { OR: [{ anio: { lt: hasta.anio } }, { anio: hasta.anio, mes: { lte: hasta.mes } }] },
        ...(excluidas.length ? { id: { notIn: excluidas } } : {}),
      },
      select: { id: true, periodoContableId: true },
    });
    const porPeriodo = new Map();
    candidatas.forEach((o) => porPeriodo.set(Number(o.periodoContableId), [...(porPeriodo.get(Number(o.periodoContableId)) || []), o.id]));
    if (!simular) {
      await prisma.$transaction(async (tx) => {
        for (const [periodoId, lista] of porPeriodo) {
          await tx.ordenCompra.updateMany({ where: { id: { in: lista } }, data: { periodoCreditoFiscalId: periodoId } });
        }
      });
    }
    return { simulacion: simular, hasta: hasta.nombrePeriodo, compras: candidatas.length, periodos: porPeriodo.size, excluidas: excluidas.length };
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
};

async function exportarRegistroComprasSUNAT(empresaId, periodoContableId, incluirSaldosIniciales = false) {
  try {
    const [empresa, periodo] = await Promise.all([
      prisma.empresa.findUnique({ where: { id: empresaId } }),
      prisma.periodoContable.findUnique({ where: { id: periodoContableId } })
    ]);

    if (!empresa || !periodo) {
      throw new NotFoundError('Empresa o Periodo no encontrado');
    }

    // Construir filtro dinámico para tipoDocumento
    const filtroTipoDocumento = incluirSaldosIniciales 
      ? {} 
      : {
          tipoDocumento: {
            codigo: {
              not: {
                startsWith: "SI"
              }
            }
          }
        };

    const ordenesCompra = await prisma.ordenCompra.findMany({
      where: {
        empresaId,
        periodoContableId,
        comprobanteRecibido: true,
        esGerencial: false,
        ...filtroTipoDocumento
      },
      include: {
        proveedor: {
          include: {
            tipoDocumento: true
          }
        },
        tipoDocumento: true,
        tipoDocumentoFinal: true,
        moneda: true,
        tipoOperacionSunat: true,
        dcmtoAfectoNCND: {
          include: {
            tipoDocumentoFinal: true
          }
        },
        detalles: {
          include: {
            tipoAfectacionIGV: true
          }
        }
      },
      orderBy: [
        { fechaFacturacion: 'asc' },
        { numCorreDocFinal: 'asc' }
      ]
    });

    // Detracción: solo se declaran los comprobantes con la detracción pagada hasta el quinto día hábil del mes siguiente
    const { resultado: evaluacionDetraccion } = await evaluarDetraccionesRegistroCompras(ordenesCompra, periodo);

    // Filtrar solo documentos oficiales SUNAT: Factura (01), Boleta (03), NC (07), ND (08)
    let documentosOficialesSunat = ordenesCompra.filter(oc => {
      const codigo = oc.tipoDocumentoFinal?.codigoSunat;
      return (codigo === "01" || codigo === "03" || codigo === "07" || codigo === "08") &&
        evaluacionDetraccion.get(Number(oc.id))?.cumple;
    });

    // Compras de meses anteriores cuya detracción se terminó de pagar en este mes: se registran aquí, solo para usar su IGV
    // (fecha de emisión original; periodo y fecha de anotación del mes del depósito; indicador 6 = emisión anterior al periodo)
    const creditoPosterior = await obtenerOrdenesCreditoFiscalPosterior(empresaId, periodo);
    if (creditoPosterior.length > 0) {
      const fechaPagoPorOrden = new Map(creditoPosterior.map((c) => [Number(c.id), c.fechaAnotacion]));
      const anteriores = await prisma.ordenCompra.findMany({
        where: { id: { in: creditoPosterior.map((c) => c.id) }, ...filtroTipoDocumento },
        include: {
          proveedor: { include: { tipoDocumento: true } },
          tipoDocumento: true,
          tipoDocumentoFinal: true,
          moneda: true,
          tipoOperacionSunat: true,
          dcmtoAfectoNCND: { include: { tipoDocumentoFinal: true } },
          detalles: { include: { tipoAfectacionIGV: true } },
        },
      });
      for (const oc of anteriores) {
        const codigo = oc.tipoDocumentoFinal?.codigoSunat;
        if (codigo === "01" || codigo === "03" || codigo === "07" || codigo === "08") {
          oc.creditoFiscalPosteriorFecha = fechaPagoPorOrden.get(Number(oc.id));
          documentosOficialesSunat.push(oc);
        }
      }
    }

    // Ordenar por fecha de emisión del comprobante del proveedor (fechaFacturacion) ASC.
    // SUNAT exige la fecha del comprobante, no la fecha de creación de la OC (fechaDocumento).
    documentosOficialesSunat = documentosOficialesSunat.sort((a, b) => {
      const fechaA = a.fechaFacturacion ? new Date(a.fechaFacturacion).getTime() : 0;
      const fechaB = b.fechaFacturacion ? new Date(b.fechaFacturacion).getTime() : 0;
      return fechaA - fechaB;
    });

    const lineas = [];
    let correlativo = 1;

    for (const oc of documentosOficialesSunat) {
      // Fecha de emisión = fechaFacturacion (fecha del comprobante del proveedor), NO fechaDocumento
      // (fecha interna de creación de la OC). Es lo que SUNAT exige en el campo 4 del formato 8.1.
      const fechaDoc = oc.fechaFacturacion ? new Date(oc.fechaFacturacion) : null;
      // Compras de meses anteriores: el periodo y la fecha de anotación son los del depósito de la detracción
      const fechaCont = oc.creditoFiscalPosteriorFecha
        ? new Date(oc.creditoFiscalPosteriorFecha)
        : oc.fechaContable ? new Date(oc.fechaContable) : null;
      
      if (!fechaDoc || !fechaCont) {
        continue;
      }
      
      const periodo = `${fechaCont.getFullYear()}${String(fechaCont.getMonth() + 1).padStart(2, '0')}00`;
      const correlativoStr = `M${String(correlativo).padStart(9, '0')}`;
      const fechaEmision = `${String(fechaDoc.getDate()).padStart(2, '0')}/${String(fechaDoc.getMonth() + 1).padStart(2, '0')}/${fechaDoc.getFullYear()}`;
      const fechaVenc = oc.fechaVencimiento ? (() => { const fv = new Date(oc.fechaVencimiento); return `${String(fv.getDate()).padStart(2, '0')}/${String(fv.getMonth() + 1).padStart(2, '0')}/${fv.getFullYear()}`; })() : "";
      const fechaContable = `${String(fechaCont.getDate()).padStart(2, '0')}/${String(fechaCont.getMonth() + 1).padStart(2, '0')}/${fechaCont.getFullYear()}`;

      const tipoDocCodigo = oc.tipoDocumentoFinal?.codigoSunat || "";
      const serie = oc.numSerieDocFinal || "";
      const numero = oc.numCorreDocFinal || "";
      const tipoDocProv = oc.proveedor?.tipoDocumento?.codSunat || "6";
      const nroDocProv = oc.proveedor?.numeroDocumento || "";
      const razonSocialProv = oc.proveedor?.razonSocial || "";

      // ============================================================
      // CONVERSIÓN A SOLES PARA REPORTE SUNAT
      // Todos los montos deben reportarse en PEN según normativa SUNAT.
      // El TC se resuelve con obtenerTipoCambioEfectivo(): FAC/BV usan su propio TC
      // (fechaFacturacion); NC/ND usan el TC del documento afectado (fechaDcmtoAfectoNCND)
      // para que el ajuste cuadre en soles con el comprobante que corrige.
      // ============================================================
      const esMonedaExtranjera = oc.moneda?.codigoSunat !== "PEN";
      const { tc: tcAplicable, origen: origenTC } = obtenerTipoCambioEfectivo(oc);

      // Trazabilidad de casos que requieren revisión de datos
      
      // ============================================================
      // CALCULAR MONTOS POR CATEGORÍA DE AFECTACIÓN IGV PARA SUNAT
      // ============================================================
      // Separar items por categoría según normativa SUNAT:
      // - GRAVADO: Base imponible que genera IGV
      // - EXONERADO: Operaciones exoneradas del IGV
      // - INAFECTO: Operaciones inafectas (no gravan IGV)
      // El total del documento para SUNAT = Base Gravada + IGV (sin inafectos)
      
      let subtotalGravadoPEN = 0;
      let subtotalExoneradoPEN = 0;
      let subtotalInafectoPEN = 0;
      
      // Recorrer detalles para clasificar por tipo de afectación
      if (oc.detalles && Array.isArray(oc.detalles)) {
        oc.detalles.forEach(detalle => {
          const subtotalDetalle = Number(detalle.subtotal || 0) * tcAplicable;
          const categoria = detalle.tipoAfectacionIGV?.categoria;
          
          if (categoria === 'INAFECTO') {
            subtotalInafectoPEN += subtotalDetalle;
          } else if (categoria === 'EXONERADO' || oc.esExoneradoAlIGV) {
            subtotalExoneradoPEN += subtotalDetalle;
          } else {
            // GRAVADO o sin categoría específica (default gravado)
            subtotalGravadoPEN += subtotalDetalle;
          }
        });
      } else {
        // Fallback: Si no hay detalles, usar el subtotal general
        const subtotalPEN = Number(oc.subtotal || 0) * tcAplicable;
        if (oc.esExoneradoAlIGV) {
          subtotalExoneradoPEN = subtotalPEN;
        } else {
          subtotalGravadoPEN = subtotalPEN;
        }
      }
      
      let totalIGVPEN = Number(oc.totalIGV || 0) * tcAplicable;
      
      // Total para SUNAT = Base Gravada + IGV (los inafectos NO se suman al total)
      let totalPEN = subtotalGravadoPEN + totalIGVPEN;
      
      // Si es Nota de Crédito (07), los montos deben ser negativos
      if (tipoDocCodigo === "07") {
        subtotalGravadoPEN = Math.abs(subtotalGravadoPEN) * -1;
        subtotalExoneradoPEN = Math.abs(subtotalExoneradoPEN) * -1;
        subtotalInafectoPEN = Math.abs(subtotalInafectoPEN) * -1;
        totalIGVPEN = Math.abs(totalIGVPEN) * -1;
        totalPEN = Math.abs(totalPEN) * -1;
      }
      
      // Construir campos para el TXT SUNAT (siempre en soles)
      const baseGravada = subtotalGravadoPEN.toFixed(2);
      const igv = totalIGVPEN.toFixed(2);
      const exonerado = subtotalExoneradoPEN.toFixed(2);
      const inafecto = subtotalInafectoPEN.toFixed(2);
      const total = totalPEN.toFixed(2);
      const moneda = oc.moneda?.codigoSunat || "PEN";  // Moneda original del documento
      // Se reporta el TC realmente aplicado en la conversión (para NC/ND es el del doc afectado)
      const tipoCambio = Number(tcAplicable).toFixed(3);

      const esNCND = ["07", "08"].includes(tipoDocCodigo);
      const fechaDocMod = esNCND && oc.fechaDcmtoAfectoNCND ? (() => { const fdm = new Date(oc.fechaDcmtoAfectoNCND); return `${String(fdm.getDate()).padStart(2, '0')}/${String(fdm.getMonth() + 1).padStart(2, '0')}/${fdm.getFullYear()}`; })() : "";
      const tipoDocMod = esNCND && oc.dcmtoAfectoNCND ? oc.dcmtoAfectoNCND.tipoDocumentoFinal?.codigoSunat || "" : "";
      const serieDocMod = esNCND && oc.dcmtoAfectoNCND ? oc.dcmtoAfectoNCND.numSerieDocFinal || "" : "";
      const nroDocMod = esNCND && oc.dcmtoAfectoNCND ? oc.dcmtoAfectoNCND.numCorreDocFinal || "" : "";

      const indDetraccion = oc.aplicaDetraccion ? "1" : "";
      const estadoId = Number(oc.estadoId);
      // 6 = comprobante con fecha de emisión anterior al periodo (crédito fiscal usado en un mes posterior, dentro de los 12 meses)
      const estadoSunat = oc.creditoFiscalPosteriorFecha ? "6" : estadoId === 39 ? "1" : "2";

      // Formato SUNAT 8.1 - Campos de montos (posiciones 15-25):
      // 15: Base Gravada, 16: IGV, 17: Base No Gravada, 18: ISC
      // 19: Exonerado, 20: Inafecto, 21: ISC, 22: Base Grav IVAP, 23: IVAP, 24: ICBPER, 25: Otros Tributos
      const linea = [
        periodo, correlativoStr, correlativoStr, fechaEmision, fechaVenc, fechaContable,
        tipoDocCodigo, serie, "", numero, "",
        tipoDocProv, nroDocProv, razonSocialProv,
        baseGravada, igv, "0.00", "0.00", exonerado, inafecto, "0.00", "0.00", "0.00", "0.00", "0.00",
        total, moneda, tipoCambio,
        fechaDocMod, tipoDocMod, serieDocMod, "", nroDocMod,
        indDetraccion, "01", "", "", "", "", "", "", estadoSunat, ""
      ].join('|');

      lineas.push(linea);
      correlativo++;
    }

    return lineas.join('\n');
  } catch (err) {
    if (err.code && err.code.startsWith('P'))
      throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
}

// ════════════════════════════════════════════════════════════
// ANTICIPOS A PROVEEDORES
// ════════════════════════════════════════════════════════════
// Un anticipo es una OC marcada esAnticipo (producto "ANTICIPO A PROVEEDORES", cuenta 422101) que se paga por Tesorería
// (DEBE 422101 / HABER caja o banco por el total). La factura final del proveedor llega NETA de anticipos: se registra con
// una línea NEGATIVA por cada anticipo descontado (base del anticipo, editable para igualar el comprobante físico). Cada
// anticipo se aplica completo a UNA sola factura final (ordenCompraFinalAnticipoId); una final puede descontar varios.
const MARCA_ANTICIPO = (anticipoId) => `ANTICIPO-OC:${anticipoId} `;

const numeroVisibleOC = (oc) => oc.numeroDocumentoFinal || oc.numeroDocumento || String(oc.id);

/** Reglas de la factura final: sin CxP ni asiento (se generan DESPUÉS de aplicar o revertir anticipos). */
const validarFinalSinDocumentos = async (tx, final) => {
  if (final.esAnticipo) throw new ValidationError("Un anticipo no puede descontar otros anticipos: use una factura final.");
  if (Number(final.estadoId) === ESTADO_ORDEN_COMPRA.ANULADO) throw new ValidationError("La orden está anulada.");
  if ([TIPO_DOC_ID.NOTA_CREDITO, TIPO_DOC_ID.NOTA_DEBITO].includes(Number(final.tipoDocumentoFinalId))) {
    throw new ValidationError("Una nota de crédito o de débito no puede descontar anticipos.");
  }
  if (final.cuentaPorPagar) {
    throw new ValidationError(
      "La factura ya tiene cuenta por pagar: elimínela antes de aplicar o revertir anticipos y vuélvala a generar después (su monto cambia).",
    );
  }
  const asientos = await tx.asientoContable.count({ where: { ordenesCompra: { some: { id: final.id } } } });
  if (asientos > 0) {
    throw new ValidationError("La factura ya tiene asientos contables: elimínelos antes de aplicar o revertir anticipos.");
  }
};

const recalcularTotalesFinal = async (tx, ordenCompraId) => {
  const totales = await calcularTotalesEImpuestos(ordenCompraId, tx);
  if (Number(totales.total) < 0) {
    throw new ValidationError(
      `Los anticipos superan el total de la factura (queda ${Number(totales.total).toFixed(2)}). Revise los importes.`,
    );
  }
  await tx.ordenCompra.update({ where: { id: ordenCompraId }, data: totales });
  return totales;
};

/**
 * Anticipos que se pueden descontar en una factura final: mismo proveedor, empresa y moneda, ya pagados y sin aplicar.
 */
const listarAnticiposDisponibles = async (ordenCompraId) => {
  const final = await prisma.ordenCompra.findUnique({
    where: { id: ordenCompraId },
    select: { id: true, empresaId: true, proveedorId: true, monedaId: true },
  });
  if (!final) throw new NotFoundError("OrdenCompra no encontrada");

  const anticipos = await prisma.ordenCompra.findMany({
    where: {
      esAnticipo: true,
      ordenCompraFinalAnticipoId: null,
      id: { not: final.id },
      empresaId: final.empresaId,
      proveedorId: final.proveedorId,
      monedaId: final.monedaId,
      estadoId: { not: ESTADO_ORDEN_COMPRA.ANULADO },
      cuentaPorPagar: { is: { saldoPendiente: { lte: 0.005 } } },
    },
    include: { moneda: true },
    orderBy: [{ fechaDocumento: "asc" }, { id: "asc" }],
  });

  const aplicados = await prisma.ordenCompra.findMany({
    where: { ordenCompraFinalAnticipoId: final.id },
    include: { moneda: true },
    orderBy: { id: "asc" },
  });

  const resumir = (a) => ({
    id: a.id,
    numero: numeroVisibleOC(a),
    fechaDocumento: a.fechaDocumento,
    subtotal: Number(a.subtotal || 0),
    totalIGV: Number(a.totalIGV || 0),
    total: Number(a.total || 0),
    simboloMoneda: a.moneda?.simbolo || "",
  });
  return { disponibles: anticipos.map(resumir), aplicados: aplicados.map(resumir) };
};

/**
 * Descuenta anticipos en una factura final: crea una línea negativa por anticipo y recalcula los totales.
 * @param {Number} ordenCompraFinalId
 * @param {Array<Number>} anticipoIds
 */
const aplicarAnticipos = async (ordenCompraFinalId, anticipoIds) => {
  try {
    const ids = [...new Set((anticipoIds || []).map(Number).filter(Boolean))];
    if (ids.length === 0) throw new ValidationError("Seleccione al menos un anticipo para aplicar.");

    return await prisma.$transaction(async (tx) => {
      const final = await tx.ordenCompra.findUnique({
        where: { id: ordenCompraFinalId },
        include: { cuentaPorPagar: { select: { id: true } } },
      });
      if (!final) throw new NotFoundError("OrdenCompra no encontrada");
      await validarFinalSinDocumentos(tx, final);

      const anticipos = await tx.ordenCompra.findMany({
        where: { id: { in: ids } },
        include: { cuentaPorPagar: true, detalles: { orderBy: { id: "asc" }, take: 1 } },
      });
      if (anticipos.length !== ids.length) throw new NotFoundError("Alguno de los anticipos seleccionados no existe.");

      for (const a of anticipos) {
        const n = numeroVisibleOC(a);
        if (!a.esAnticipo) throw new ValidationError(`El documento ${n} no está marcado como anticipo.`);
        if (Number(a.estadoId) === ESTADO_ORDEN_COMPRA.ANULADO) throw new ValidationError(`El anticipo ${n} está anulado.`);
        if (a.ordenCompraFinalAnticipoId) throw new ValidationError(`El anticipo ${n} ya fue descontado en otra factura final.`);
        if (Number(a.empresaId) !== Number(final.empresaId)) throw new ValidationError(`El anticipo ${n} es de otra empresa.`);
        if (Number(a.proveedorId) !== Number(final.proveedorId)) throw new ValidationError(`El anticipo ${n} es de otro proveedor.`);
        if (Number(a.monedaId) !== Number(final.monedaId)) throw new ValidationError(`El anticipo ${n} está en otra moneda.`);
        if (!a.cuentaPorPagar || Number(a.cuentaPorPagar.saldoPendiente) > 0.005) {
          throw new ValidationError(`El anticipo ${n} aún no está pagado por Tesorería: páguelo antes de descontarlo.`);
        }
        if (!a.detalles[0]) throw new ValidationError(`El anticipo ${n} no tiene líneas.`);
        const base = redondear2NC(a.subtotal);
        if (!(base > 0)) throw new ValidationError(`El anticipo ${n} no tiene un importe válido.`);

        const linea = a.detalles[0];
        await tx.detalleOrdenCompra.create({
          data: {
            ordenCompraId: final.id,
            productoId: linea.productoId,
            cantidad: 1,
            precioUnitario: -base,
            subtotal: -base,
            cantidadRecibida: 0,
            tipoAfectacionIGVId: linea.tipoAfectacionIGVId,
            tipoDetraccionId: null,
            porcentajeDetraccion: null,
            observaciones: `${MARCA_ANTICIPO(a.id)}| Anticipo ${n} descontado (monto editable si el comprobante del proveedor difiere)`,
          },
        });
        await tx.ordenCompra.update({ where: { id: a.id }, data: { ordenCompraFinalAnticipoId: final.id } });
      }

      const totales = await recalcularTotalesFinal(tx, final.id);
      return { ordenCompraId: final.id, anticiposAplicados: ids.length, subtotal: totales.subtotal, totalIGV: totales.totalIGV, total: totales.total };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
    if (err.code && err.code.startsWith("P")) throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Revierte los anticipos descontados en una factura final: borra sus líneas negativas, libera los anticipos y recalcula.
 */
const revertirAnticipos = async (ordenCompraFinalId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const final = await tx.ordenCompra.findUnique({
        where: { id: ordenCompraFinalId },
        include: { cuentaPorPagar: { select: { id: true } }, anticiposAplicados: true },
      });
      if (!final) throw new NotFoundError("OrdenCompra no encontrada");
      if (final.anticiposAplicados.length === 0) throw new ValidationError("La factura no tiene anticipos aplicados.");
      await validarFinalSinDocumentos(tx, final);

      for (const a of final.anticiposAplicados) {
        await tx.detalleOrdenCompra.deleteMany({
          where: { ordenCompraId: final.id, observaciones: { startsWith: MARCA_ANTICIPO(a.id) } },
        });
        await tx.ordenCompra.update({ where: { id: a.id }, data: { ordenCompraFinalAnticipoId: null } });
      }

      const totales = await recalcularTotalesFinal(tx, final.id);
      return { ordenCompraId: final.id, anticiposRevertidos: final.anticiposAplicados.length, total: totales.total };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
    if (err.code && err.code.startsWith("P")) throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

export default {
  listar,
  listarDetalleExportacion,
  obtenerPorId,
  crear,
  actualizar,
  eliminar,
  aprobar,
  anular,
  reactivarDocumentoOrdenCompra,
  generarKardex,
  regenerarKardexConDatos,
  obtenerRecepciones,
  eliminarIngresoOrdenCompra,
  regenerarKardex,
  partirOrdenCompra,
  generarDesdeRequerimiento,
  obtenerSeriesDoc,
  generarCuentaPorPagar,
  aplicarNotaCredito,
  revertirNotaCredito,
  listarAnticiposDisponibles,
  aplicarAnticipos,
  revertirAnticipos,
  obtenerEstadoAplicacionNotaCredito,
  generarBorradorAsiento,
  generarAsientoDestinoCentroCosto,
  guardarAsientoContable,
  eliminarAsientoContable,
  calcularTotalesEImpuestos,
  asignarCentroCostoMasivo,
  asignarActivoMasivo, // ⭐ AGREGADO: Asignación masiva de activo a órdenes de compra
  actualizarTipoCambio,
  obtenerTodos,
  exportarRegistroComprasSUNAT,
  obtenerElegiblesRegistroCompras,
  declararPeriodoRegistroCompras,
  reabrirPeriodoRegistroCompras,
  establecerCreditoFiscalCompras,
  marcarIgvUsadoHastaPeriodo,
  obtenerIgvPorVencer
};
