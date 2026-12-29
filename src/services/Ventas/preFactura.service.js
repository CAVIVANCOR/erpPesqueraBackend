import prisma from "../../config/prismaClient.js";
import emisionComprobanteService, { validarComprobanteGenerado } from "../FacturacionElectronica/emisionComprobante.service.js";
import pdfService from "../pdf/pdfService.js";
import {
  NotFoundError,
  DatabaseError,
  ValidationError,
  ConflictError,
} from "../../utils/errors.js";
import { resolverCuentaAnticipoCliente, obtenerIdsCuentasAnticipoCliente, cuentaDeIngresoDelDetalle } from "../../utils/cuentaAnticipoCliente.js";
import { validarTipoCambio, validarTipoCambioDocumento, obtenerTipoCambioEfectivo } from "../../utils/tipoCambio.util.js";
import crearMovimientoAlmacenService from "../Almacen/crearMovimientoAlmacen.service.js";
import {
  capturarCombinacionesAfectadas,
  eliminarKardexDeMovimiento,
  recalcularSaldosAfectados,
} from '../Almacen/kardexGenerico.service.js';
import { ESTADO_PERIODO_CONTABLE, ESTADO_PREFACTURA, ESTADO_ASIENTO_CONTABLE, ESTADO_CUENTA_POR_COBRAR } from "../../utils/estados.constants.js";
import { sincronizarCxCDesdePreFactura } from "../CuentasPorCobrarPagar/sincronizarCxCConPreFactura.service.js";
import { aplicarSignoMonto, TIPO_DOC_ID } from '../../utils/tiposDocumento.constants.js';
import { TIPO_LIBRO } from "../../utils/tiposLibroContable.js";
import { adjuntarControlDetraccion } from "../CuentasPorCobrarPagar/autodetraccionPendiente.service.js";

// ========================================
// CONSTANTES DE ESTADOS PREFACTURA
// ========================================
const TIPO_PROVIENE_PREFACTURA = 14; // Tipo Proviene De: PRE FACTURA

// ========================================
// CONSTANTES DE ESTADOS IMPUESTOS TRIBUTARIOS
// Definidos en EstadoMultiFuncion
// ========================================
const ESTADOS_DETRACCION = {
  PENDIENTE: 126,
  VALIDADO: 127,
  ASIENTO_GENERADO: 128
};

const ESTADOS_RETENCION = {
  PENDIENTE: 129,
  VALIDADO: 130,
  ASIENTO_GENERADO: 131
};

const ESTADOS_PERCEPCION = {
  PENDIENTE: 132,
  VALIDADO: 133,
  ASIENTO_GENERADO: 134
};

const BANCO_NACION_ID = 7; // Banco de la Nación
/**
 * Servicio CRUD para PreFactura
 * Gestiona pre-facturas generadas desde cotizaciones aprobadas
 * Incluye generación automática de código y número de documento
 * Documentado en español.
 */

async function validarUnicidadCodigo(codigo, id = null) {
  const where = id ? { codigo, NOT: { id } } : { codigo };
  const existe = await prisma.preFactura.findFirst({ where });
  if (existe)
    throw new ConflictError("Ya existe una PreFactura con ese código.");
}

async function validarClavesForaneas(data) {
  const checks = [
    prisma.empresa.findUnique({ where: { id: data.empresaId } }),
    prisma.entidadComercial.findUnique({ where: { id: data.clienteId } }),
    prisma.tipoDocumento.findUnique({ where: { id: data.tipoDocumentoId } }),
    prisma.formaPago.findUnique({ where: { id: data.formaPagoId } }),
    prisma.estadoMultiFuncion.findUnique({ where: { id: data.estadoId } }),
    data.serieDocId
      ? prisma.serieDoc.findUnique({ where: { id: data.serieDocId } })
      : Promise.resolve(true),
    data.preFacturaOrigenId
      ? prisma.preFactura.findUnique({ where: { id: data.preFacturaOrigenId } })
      : Promise.resolve(true),
    data.cotizacionVentaId
      ? prisma.cotizacionVentas.findUnique({
        where: { id: data.cotizacionVentaId },
      })
      : Promise.resolve(true),
    data.movSalidaAlmacenId
      ? prisma.movimientoAlmacen.findUnique({
        where: { id: data.movSalidaAlmacenId },
      })
      : Promise.resolve(true),
    data.contratoServicioId
      ? prisma.contratoServicio.findUnique({
        where: { id: data.contratoServicioId },
      })
      : Promise.resolve(true),
    data.paisDestinoId
      ? prisma.pais.findUnique({ where: { id: data.paisDestinoId } })
      : Promise.resolve(true),
    data.puertoEmbarqueId
      ? prisma.puertoPesca.findUnique({ where: { id: data.puertoEmbarqueId } })
      : Promise.resolve(true),
    data.puertoDestinoId
      ? prisma.puertoPesca.findUnique({ where: { id: data.puertoDestinoId } })
      : Promise.resolve(true),
    data.incotermId
      ? prisma.incoterm.findUnique({ where: { id: data.incotermId } })
      : Promise.resolve(true),
    data.agenteAduanaId
      ? prisma.entidadComercial.findUnique({
        where: { id: data.agenteAduanaId },
      })
      : Promise.resolve(true),
    data.bancoId
      ? prisma.banco.findUnique({ where: { id: data.bancoId } })
      : Promise.resolve(true),
    data.monedaId
      ? prisma.moneda.findUnique({ where: { id: data.monedaId } })
      : Promise.resolve(true),
    Promise.resolve(true),
  ];
  const [
    empresa,
    cliente,
    tipoDoc,
    formaPago,
    estado,
    serieDoc,
    preFacturaOrigen,
    cotizacion,
    movSalida,
    contratoServicio,
    paisDestino,
    puertoEmbarque,
    puertoDestino,
    incoterm,
    agenteAduana,
    banco,
    moneda,
  ] = await Promise.all(checks);
  if (!empresa) throw new ValidationError("El empresaId no existe.");
  if (!cliente) throw new ValidationError("El clienteId no existe.");
  if (!tipoDoc) throw new ValidationError("El tipoDocumentoId no existe.");
  if (!formaPago) throw new ValidationError("El formaPagoId no existe.");
  if (!estado) throw new ValidationError("El estadoId no existe.");
  if (data.serieDocId && !serieDoc)
    throw new ValidationError("El serieDocId no existe.");
  if (data.preFacturaOrigenId && !preFacturaOrigen)
    throw new ValidationError("La PreFactura Origen no existe.");
  if (data.cotizacionVentaId && !cotizacion)
    throw new ValidationError("El cotizacionVentaId no existe.");
  if (data.movSalidaAlmacenId && !movSalida)
    throw new ValidationError("El movSalidaAlmacenId no existe.");
  if (data.contratoServicioId && !contratoServicio)
    throw new ValidationError("El Contrato de Servicio no existe.");
  if (data.paisDestinoId && !paisDestino)
    throw new ValidationError("El paisDestinoId no existe.");
  if (data.puertoEmbarqueId && !puertoEmbarque)
    throw new ValidationError("El puertoEmbarqueId no existe.");
  if (data.puertoDestinoId && !puertoDestino)
    throw new ValidationError("El puertoDestinoId no existe.");
  if (data.incotermId && !incoterm)
    throw new ValidationError("El incotermId no existe.");
  if (data.agenteAduanaId && !agenteAduana)
    throw new ValidationError("El agenteAduanaId no existe.");
  if (data.bancoId && !banco)
    throw new ValidationError("El bancoId no existe.");
  if (data.monedaId && !moneda)
    throw new ValidationError("El monedaId no existe.");
}

// Una venta puede tener N movimientos de salida (uno por almacén): se enlazan por MovimientoAlmacen.pedidoVentaId.
// Se exponen en cada PreFactura como movimientosSalida y tieneMovimientosSalida.
const adjuntarMovimientosSalida = async (preFacturas) => {
  const ids = preFacturas.filter(Boolean).map((pf) => pf.id);
  if (ids.length === 0) return;
  const movimientos = await prisma.movimientoAlmacen.findMany({
    where: { pedidoVentaId: { in: ids } },
    select: { id: true, numeroDocumento: true, pedidoVentaId: true },
    orderBy: { id: "asc" },
  });
  const porPreFactura = new Map();
  for (const m of movimientos) {
    const clave = Number(m.pedidoVentaId);
    if (!porPreFactura.has(clave)) porPreFactura.set(clave, []);
    porPreFactura.get(clave).push({ id: m.id, numeroDocumento: m.numeroDocumento });
  }
  for (const pf of preFacturas) {
    if (!pf) continue;
    pf.movimientosSalida = porPreFactura.get(Number(pf.id)) || [];
    pf.tieneMovimientosSalida = pf.movimientosSalida.length > 0 || Boolean(pf.movSalidaAlmacenId);
  }
};

// Forma histórica (completa): todas las relaciones. La usan los reportes que necesitan cada campo.
const INCLUDE_PREFACTURA_COMPLETO = {
        empresa: true,
        tipoDocumento: true,
        serieDoc: true,
        cliente: {
          include: {
            tipoDocumento: true
          }
        },
        contactoCliente: true,
        dirEntrega: true,
        dirFiscal: true,
        respVentas: true,
        autorizaVenta: true,
        tipoProducto: true,
        formaPago: true,
        banco: true,
        moneda: true,
        incoterm: true,
        tipoContenedor: true,
        cotizacionVenta: true,
        contratoServicio: true,
        movSalidaAlmacen: true,
        unidadNegocio: true,
        periodoContable: true,
        motivoNotaCreditoDebito: true,
        tipoDocumentoFinal: true,
        serieDocFinal: true,
        preFacturaOrigen: true,
        dcmtoAfectoNCND: {
          include: {
            tipoDocumentoFinal: true
          }
        },
        tipoAfectacionIGV: true,
        tipoOperacionSunat: true,
        tipoDetraccion: true,
        detalles: {
          include: {
            producto: {
              include: {
                unidadMedida: true,
                unidadMedidaComercial: true
              }
            },
            tipoAfectacionIGV: true,
            tipoDetraccion: true
          },
        },
};

// Forma liviana de la lista de ventas: todas las columnas propias de la PreFactura, pero de cada relación solo lo
// que la pantalla muestra o usa en sus filtros. El resto se carga por id al abrir un documento o al exportar.
const INCLUDE_PREFACTURA_LISTA = {
  empresa: { select: { id: true, razonSocial: true, entidadComercialId: true } },
  cliente: { select: { id: true, razonSocial: true, numeroDocumento: true } },
  moneda: { select: { id: true, codigoSunat: true, simbolo: true, colorFondo: true } },
  tipoDocumentoFinal: { select: { id: true, codigo: true, codigoSunat: true, descripcion: true } },
  tipoOperacionSunat: { select: { id: true, codigo: true, descripcion: true } },
  tipoAfectacionIGV: { select: { id: true, codigo: true, nombre: true } },
  // tipoAfectacionIGVId de la línea y del producto: la lista de ventas los compara para marcar los documentos cuyo IGV se calculó con la afectación del documento
  detalles: { select: { id: true, tipoAfectacionIGVId: true, producto: { select: { id: true, descripcionArmada: true, tipoAfectacionIGVId: true } } } },
};

// Agrega montos en PEN para reportes SUNAT.
// El TC aplicado sigue la regla centralizada en obtenerTipoCambioEfectivo():
// NC/ND usan el TC del documento afectado; FAC/BV el propio. Se expone
// `tipoCambioAplicado` para que Excel/PDF muestren el mismo TC con el que se convirtió.
const agregarMontosPEN = (preFacturas) =>
  preFacturas.map((pf) => {
    const { tc } = obtenerTipoCambioEfectivo(pf);
    return {
      ...pf,
      tipoCambioAplicado: tc,
      subtotalPEN: Number(pf.subtotal || 0) * tc,
      totalIGVPEN: Number(pf.totalIGV || 0) * tc,
      totalPEN: Number(pf.total || 0) * tc,
      totalDescuentosPEN: Number(pf.totalDescuentos || 0) * tc,
      montoDetraccionPEN: Number(pf.montoDetraccion || 0) * tc,
      montoImpuestoRentaPEN: Number(pf.montoImpuestoRenta || 0) * tc,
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

/**
 * Lista de ventas. Sin filtros devuelve la forma histórica completa (compatibilidad). Con filtros (empresa, rango de
 * fechaDocumento y/o tipo de libro) filtra en la base de datos y devuelve la forma liviana, sin tope de rango.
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

    const preFacturas = await prisma.preFactura.findMany({
      where,
      include: filtrada ? INCLUDE_PREFACTURA_LISTA : INCLUDE_PREFACTURA_COMPLETO,
      orderBy: { fechaDocumento: "desc" },
    });

    await adjuntarMovimientosSalida(preFacturas);
    // Control de la detracción pendiente (autodetracción por registrar o depósito del cliente), para la alerta y el filtro de Ventas
    await adjuntarControlDetraccion(preFacturas);

    return filtrada ? preFacturas : agregarMontosPEN(preFacturas);
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Detalle completo (forma histórica con montos en PEN) de las ventas indicadas. Lo usan los reportes de la
 * pantalla: la lista es liviana y el detalle viaja solo para los documentos que se exportan.
 */
const listarDetalleExportacion = async (ids) => {
  try {
    const lista = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Boolean))];
    if (lista.length === 0) throw new ValidationError("Indique los documentos a exportar.");
    const preFacturas = await prisma.preFactura.findMany({
      where: { id: { in: lista } },
      include: INCLUDE_PREFACTURA_COMPLETO,
      orderBy: { fechaDocumento: "desc" },
    });
    await adjuntarMovimientosSalida(preFacturas);
    return agregarMontosPEN(preFacturas);
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};
const obtenerPorId = async (id) => {
  try {
    const pf = await prisma.preFactura.findUnique({
      where: { id },
      include: {
        empresa: true,
        cliente: true,
        tipoDocumento: true,
        serieDoc: true,
        moneda: true,
        formaPago: true,
        incoterm: true,
        tipoContenedor: true,
        periodoContable: true, // ✅ AGREGADO
        movSalidaAlmacen: true,
        contratoServicio: true,
        tipoDocumentoFinal: true,
        serieDocFinal: true,
        asientosContables: {
          include: {
            estado: true,
            moneda: true,
            detalles: {
              include: {
                planCuenta: true,
                entidadComercial: true,
              },
              orderBy: { numeroLinea: "asc" },
            },
          },
          orderBy: { fechaAsiento: "desc" },
        },
        comprobantesElectronicos: {
          include: {
            tipoComprobante: true,
          },
        },
        detalles: {
          include: {
            producto: {
              include: {
                familia: true,
                subfamilia: true,
                unidadMedida: true,
                unidadMedidaComercial: true,
              },
            },
          },
          orderBy: { id: "asc" },
        },
      },
    });
    if (!pf) throw new NotFoundError("PreFactura no encontrada");
    await adjuntarMovimientosSalida([pf]);
    return pf;
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

// Obtener PreFacturas con filtros dinámicos (para selector de documentos afectos)
const obtenerTodos = async (where = {}) => {
  try {
    const preFacturas = await prisma.preFactura.findMany({
      where,
      include: {
        empresa: true,
        cliente: true,
        tipoDocumento: true,
        tipoDocumentoFinal: true,  // ⭐ AGREGADO: Incluir tipo de documento final
        moneda: true,
        // Necesario para resolver el TC efectivo de NC/ND (obtenerTipoCambioEfectivo)
        dcmtoAfectoNCND: { select: { tipoCambio: true } },
        detalles: {
          include: {
            producto: {
              include: {
                familia: true,
                subfamilia: true,
                unidadMedida: true,
                unidadMedidaComercial: true,
              },
            },
          },
        },
      },
      orderBy: { fechaDocumento: "desc" },
    });

    // Agregar montos en PEN para reportes SUNAT (misma regla de TC que listar)
    return preFacturas.map(pf => {
      const { tc } = obtenerTipoCambioEfectivo(pf);
      return {
        ...pf,
        tipoCambioAplicado: tc,
        subtotalPEN: Number(pf.subtotal || 0) * tc,
        totalIGVPEN: Number(pf.totalIGV || 0) * tc,
        totalPEN: Number(pf.total || 0) * tc,
        totalDescuentosPEN: Number(pf.totalDescuentos || 0) * tc,
        montoDetraccionPEN: Number(pf.montoDetraccion || 0) * tc,
        montoImpuestoRentaPEN: Number(pf.montoImpuestoRenta || 0) * tc
      };
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

const obtenerPorCliente = async (clienteId) => {
  try {
    return await prisma.preFactura.findMany({
      where: { clienteId },
      include: {
        empresa: true,
        tipoDocumento: true,
        moneda: true,
        incoterm: true,
        periodoContable: true, // ✅ AGREGADO
      },
      orderBy: { fechaDocumento: "desc" },
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

const obtenerPorCotizacion = async (cotizacionVentaId) => {
  try {
    return await prisma.preFactura.findMany({
      where: { cotizacionVentaId },
      include: {
        empresa: true,
        cliente: true,
        tipoDocumento: true,
        moneda: true,
        incoterm: true,
        periodoContable: true, // ✅ AGREGADO
        detalles: {
          include: {
            producto: {
              include: {
                familia: true,
                subfamilia: true,
                unidadMedida: true,
                unidadMedidaComercial: true,
              },
            },
          },
        },
      },
      orderBy: { fechaDocumento: "desc" },
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};



// Día calendario en Lima (YYYY-MM-DD): las fechas se guardan a medianoche local y SUNAT compara por día
const diaLima = (fecha) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(new Date(fecha));

/**
 * El vencimiento no puede ser anterior a la fecha del documento. Se avisa al GRABAR la venta (y no recién al emitir el
 * comprobante), porque SUNAT rechaza una factura cuyo vencimiento es anterior a su emisión.
 */
const validarFechasVenta = (fechaDocumento, fechaVencimiento) => {
  if (fechaDocumento && fechaVencimiento && diaLima(fechaVencimiento) < diaLima(fechaDocumento)) {
    throw new ValidationError(
      `La fecha de vencimiento (${diaLima(fechaVencimiento)}) no puede ser anterior a la fecha del documento (${diaLima(fechaDocumento)}). Corrija la fecha de vencimiento.`,
    );
  }
};

const crear = async (data) => {
  try {
    // Validar campos obligatorios
    if (
      !data.empresaId ||
      !data.clienteId ||
      !data.tipoDocumentoId ||
      !data.monedaId ||
      !data.formaPagoId ||
      !data.estadoId
    ) {
      throw new ValidationError(
        "Faltan campos obligatorios: empresaId, clienteId, tipoDocumentoId, monedaId, formaPagoId, estadoId",
      );
    }

    if (!data.serieDocId) {
      throw new ValidationError("El campo serieDocId es obligatorio.");
    }

    // ✅ Validar y obtener tipo de cambio si es necesario
    const tipoCambioFinal = await validarTipoCambioDocumento(prisma, {
      tipoCambio: data.tipoCambio,
      fechaDocumento: data.fechaDocumento || new Date(),
      tipoDocumentoFinalId: data.tipoDocumentoFinalId,
      fechaDcmtoAfectoNCND: data.fechaDcmtoAfectoNCND,
    });

    // Usar transacción para generar número y actualizar correlativo atómicamente
    return await prisma.$transaction(async (tx) => {
      // 2. Validar existencia de empresa
      const empresa = await tx.empresa.findUnique({
        where: { id: data.empresaId },
      });
      if (!empresa) throw new ValidationError("Empresa no existente.");

      // 3. Validar existencia de cliente
      const cliente = await tx.entidadComercial.findUnique({
        where: { id: data.clienteId },
      });
      if (!cliente) throw new ValidationError("Cliente no existente.");

      // 4. Validar Incoterm si se proporciona
      if (data.incotermId) {
        const incoterm = await tx.incoterm.findUnique({
          where: { id: data.incotermId },
        });
        if (!incoterm) throw new ValidationError("Incoterm no existente.");
      }

      // 5. Obtener la serie seleccionada
      const serie = await tx.serieDoc.findUnique({
        where: { id: Number(data.serieDocId) },
      });

      if (!serie) {
        throw new ValidationError("Serie de documento no encontrada.");
      }

      // 6. Calcular nuevo correlativo
      const nuevoCorrelativo = Number(serie.correlativo) + 1;

      // 7. Generar números con formato
      const numSerie = String(serie.serie).padStart(
        serie.numCerosIzqSerie,
        "0",
      );
      const numCorre = String(nuevoCorrelativo).padStart(
        serie.numCerosIzqCorre,
        "0",
      );
      const numeroDocumento = `${numSerie}-${numCorre}`;

      // 8. Actualizar el correlativo en SerieDoc
      await tx.serieDoc.update({
        where: { id: Number(data.serieDocId) },
        data: { correlativo: Number(nuevoCorrelativo) },
      });

      // 9. Validar que fechaDocumento y fechaVencimiento sean obligatorios
      if (!data.fechaDocumento) {
        throw new ValidationError('La fecha de documento es obligatoria');
      }
      if (!data.fechaVencimiento) {
        throw new ValidationError('La fecha de vencimiento es obligatoria');
      }

      const fechaDocumento = new Date(data.fechaDocumento);
      const fechaVencimiento = new Date(data.fechaVencimiento);
      validarFechasVenta(fechaDocumento, fechaVencimiento);

      // 10. Crear objeto limpio solo con campos del modelo (patrón estándar)
      // El código se asigna con el id después de crear (ver paso 12)
      const datosLimpios = {
        empresaId: data.empresaId,
        tipoDocumentoId: data.tipoDocumentoId,
        serieDocId: data.serieDocId,
        numeroDocumento,
        numSerieDoc: numSerie,
        numCorreDoc: numCorre,
        fechaDocumento,
        fechaVencimiento,
        fechaContable: data.fechaContable,
        periodoContableId: data.periodoContableId, // ✅ AGREGADO - Campo obligatorio para contabilidad
        tipoDocumentoFinalId: data.tipoDocumentoFinalId,
        serieDocFinalId: data.serieDocFinalId,
        numeroDocumentoFinal: data.numeroDocumentoFinal,
        numSerieDocFinal: data.numSerieDocFinal,
        numCorreDocFinal: data.numCorreDocFinal,
        facturado: data.facturado,
        fechaFacturacion: data.fechaFacturacion,
        esGerencial: data.esGerencial,
        esAnticipo: data.esAnticipo === true,
        preFacturaOrigenId: data.preFacturaOrigenId,
        esParticionada:
          data.esParticionada !== undefined ? data.esParticionada : false,
        clienteId: data.clienteId,
        contactoClienteId: data.contactoClienteId,
        dirEntregaId: data.dirEntregaId,
        dirFiscalId: data.dirFiscalId,
        respVentasId: data.respVentasId,
        autorizaVentaId: data.autorizaVentaId,
        supervisorVentaCampoId: data.supervisorVentaCampoId,
        respEmbarqueId: data.respEmbarqueId,
        respProduccionId: data.respProduccionId,
        respAlmacenId: data.respAlmacenId,
        tipoProductoId: data.tipoProductoId,
        formaPagoId: data.formaPagoId,
        bancoId: data.bancoId,
        monedaId: data.monedaId,
        tipoCambio: tipoCambioFinal, // ✅ Usar valor validado
        montoAdelantadoCliente: data.montoAdelantadoCliente,
        porcentajeAdelanto: data.porcentajeAdelanto,
        estadoId: data.estadoId,
        motivoRechazo: data.motivoRechazo,
        fechaAprobacion: data.fechaAprobacion,
        aprobadoPorId: data.aprobadoPorId,
        preFacturaOrigenId: data.preFacturaOrigenId,
        cotizacionVentaId: data.cotizacionVentaId,
        incotermId: data.incotermId,
        puertoEmbarqueId: data.puertoEmbarqueId,
        puertoDestinoId: data.puertoDestinoId,
        paisDestinoId: data.paisDestinoId,
        agenteAduanaId: data.agenteAduanaId,
        numeroBuque: data.numeroBuque,
        numeroBL: data.numeroBL,
        numContenedor: data.numContenedor,
        tipoContenedorId: data.tipoContenedorId,
        exoneradoIgv:
          data.exoneradoIgv !== undefined ? data.exoneradoIgv : false,
        porcentajeIgv: data.porcentajeIgv,
        aplicaImpuestoRenta: data.aplicaImpuestoRenta || false,
        porcentajeImpuestoRenta: data.porcentajeImpuestoRenta || null,
        factorExportacion: data.factorExportacion,
        factorExportacionReal: data.factorExportacionReal,
        observaciones: data.observaciones,
        urlPreFacturaPdf: data.urlPreFacturaPdf,
        centroCostoId: data.centroCostoId,
        unidadNegocioId: data.unidadNegocioId,
        contratoServicioId: data.contratoServicioId,
        movSalidaAlmacenId: data.movSalidaAlmacenId,
        // ════════════════════════════════════════════════════════════
        // AUDITORÍA - CREACIÓN
        // En creación: creadoPor y actualizadoPor deben ser el mismo usuario
        // fechaCreacion: Prisma lo asigna con @default(now())
        // fechaActualizacion: Prisma lo asigna con @updatedAt
        // ════════════════════════════════════════════════════════════
        creadoPor: data.creadoPor || null,
        actualizadoPor: data.actualizadoPor || data.creadoPor || null, // En creación, copiar de creadoPor
        nroLiquidacionFacturacion:
          data.nroLiquidacionFacturacion?.trim() || null,
        // ✅ CAMPOS DE TOTALES - Inicializar en 0
        subtotal: 0,
        totalIGV: 0,
        total: 0,
      };

      // ════════════════════════════════════════════════════════════
      // VALIDACIÓN DOCUMENTO AFECTO (NC/ND)
      // Si dcmtoAfectoNCNDId > 0, obtener datos actuales del documento
      // ════════════════════════════════════════════════════════════
      if (data.dcmtoAfectoNCNDId && Number(data.dcmtoAfectoNCNDId) > 0) {
        const docAfecto = await tx.preFactura.findUnique({
          where: { id: Number(data.dcmtoAfectoNCNDId) },
          select: {
            numeroDocumentoFinal: true,
            fechaFacturacion: true,
          },
        });

        if (docAfecto) {
          datosLimpios.dcmtoAfectoNCNDId = Number(data.dcmtoAfectoNCNDId);
          datosLimpios.numeroDcmtoAfectoNCND = docAfecto.numeroDocumentoFinal;
          datosLimpios.fechaDcmtoAfectoNCND = docAfecto.fechaFacturacion;
        }
      } else {
        // Respetar valores manuales para documentos antiguos (2025 o anteriores)
        datosLimpios.dcmtoAfectoNCNDId = data.dcmtoAfectoNCNDId || null;
        datosLimpios.numeroDcmtoAfectoNCND = data.numeroDcmtoAfectoNCND || null;
        datosLimpios.fechaDcmtoAfectoNCND = data.fechaDcmtoAfectoNCND || null;
      }
      datosLimpios.motivoNotaCreditoDebitoId = data.motivoNotaCreditoDebitoId || null;



      // ════════════════════════════════════════════════════════════
      // DOCUMENTO FINAL (COMPROBANTE ELECTRÓNICO)
      // ════════════════════════════════════════════════════════════
      datosLimpios.tipoDocumentoFinalId = data.tipoDocumentoFinalId || null;
      datosLimpios.serieDocFinalId = data.serieDocFinalId || null;
      datosLimpios.numeroDocumentoFinal = data.numeroDocumentoFinal || null;
      datosLimpios.numSerieDocFinal = data.numSerieDocFinal || null;
      datosLimpios.numCorreDocFinal = data.numCorreDocFinal || null;
      datosLimpios.facturado = data.facturado !== undefined ? data.facturado : false;
      datosLimpios.fechaFacturacion = data.fechaFacturacion || null;

      // ════════════════════════════════════════════════════════════
      // VALIDACIÓN DOCUMENTO AFECTO (NC/ND)
      // Si dcmtoAfectoNCNDId > 0, obtener datos actuales del documento
      // ════════════════════════════════════════════════════════════
      if (data.dcmtoAfectoNCNDId && Number(data.dcmtoAfectoNCNDId) > 0) {
        const docAfecto = await tx.preFactura.findUnique({
          where: { id: Number(data.dcmtoAfectoNCNDId) },
          select: {
            numeroDocumentoFinal: true,
            fechaFacturacion: true,
          },
        });

        if (docAfecto) {
          datosLimpios.dcmtoAfectoNCNDId = Number(data.dcmtoAfectoNCNDId);
          datosLimpios.numeroDcmtoAfectoNCND = docAfecto.numeroDocumentoFinal;
          datosLimpios.fechaDcmtoAfectoNCND = docAfecto.fechaFacturacion;
        }
      } else {
        datosLimpios.dcmtoAfectoNCNDId = data.dcmtoAfectoNCNDId || null;
        datosLimpios.numeroDcmtoAfectoNCND = data.numeroDcmtoAfectoNCND || null;
        datosLimpios.fechaDcmtoAfectoNCND = data.fechaDcmtoAfectoNCND || null;
      }
      datosLimpios.motivoNotaCreditoDebitoId = data.motivoNotaCreditoDebitoId || null;



      // 11. Limpiar campos undefined antes de crear (Prisma strict mode)
      const datosLimpiosSinUndefined = Object.fromEntries(
        Object.entries(datosLimpios).filter(([_, v]) => v !== undefined),
      );

      // 12. Crear la pre-factura con código temporal único
      const codigoTemporal = `TMP-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      const preFacturaCreada = await tx.preFactura.create({
        data: { ...datosLimpiosSinUndefined, codigo: codigoTemporal },
      });

      // 13. Asignar código definitivo = id (garantiza unicidad absoluta)
      const codigoDefinitivo = String(preFacturaCreada.id);
      await tx.preFactura.update({
        where: { id: preFacturaCreada.id },
        data: { codigo: codigoDefinitivo },
      });

      // ✅ Calcular totales e impuestos en backend
      const totales = await calcularTotalesEImpuestos(preFacturaCreada.id, tx);

      // ✅ Actualizar preFactura con totales calculados
      const preFacturaConTotales = await tx.preFactura.update({
        where: { id: preFacturaCreada.id },
        data: totales,
        include: {
          empresa: true,
          cliente: true,
          tipoDocumento: true,
          serieDoc: true,
          moneda: true,
          formaPago: true,
          incoterm: true,
          periodoContable: true,
        },
      });

      return preFacturaConTotales;
    });
  } catch (err) {
    if (err instanceof ValidationError || err instanceof ConflictError)
      throw err;
    if (err.code && err.code.startsWith("P")) {
      console.error("[PreFacturaService.crear] Prisma error:", err);
      throw new DatabaseError(`Error de base de datos: ${err.message}`, err.message);
    }
    throw err;
  }
};


const actualizar = async (id, data) => {
  try {
    const existente = await prisma.preFactura.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError("PreFactura no encontrada");
    if (data.codigo && data.codigo !== existente.codigo) {
      await validarUnicidadCodigo(data.codigo, id);
    }
    // Validar claves foráneas si cambian
    const claves = [
      "empresaId",
      "clienteId",
      "tipoDocumentoId",
      "formaPagoId",
      "estadoId",
      "serieDocId",
      "preFacturaOrigenId",
      "cotizacionVentaId",
      "contratoServicioId",
      "movSalidaAlmacenId",
      "paisDestinoId",
      "puertoEmbarqueId",
      "puertoDestinoId",
      "incotermId",
      "agenteAduanaId",
      "bancoId",
      "monedaId",
      "centroCostoId",
      "unidadNegocioId",
    ];
    if (claves.some((k) => data[k] && data[k] !== existente[k])) {
      await validarClavesForaneas({ ...existente, ...data });
    }

    // ✅ Validar y obtener tipo de cambio si es necesario
    if (data.hasOwnProperty("tipoCambio")) {
      data.tipoCambio = await validarTipoCambioDocumento(prisma, {
        tipoCambio: data.tipoCambio,
        fechaDocumento: data.fechaDocumento || existente.fechaDocumento,
        tipoDocumentoFinalId: data.tipoDocumentoFinalId ?? existente.tipoDocumentoFinalId,
        fechaDcmtoAfectoNCND: data.fechaDcmtoAfectoNCND ?? existente.fechaDcmtoAfectoNCND,
      });
    }

    // ✅ Validar que fechaDocumento y fechaVencimiento sean obligatorios
    if (data.hasOwnProperty("fechaDocumento") && !data.fechaDocumento) {
      throw new ValidationError('La fecha de documento es obligatoria');
    }
    if (data.hasOwnProperty("fechaVencimiento") && !data.fechaVencimiento) {
      throw new ValidationError('La fecha de vencimiento es obligatoria');
    }
    // Con las fechas que quedarían guardadas (las enviadas o, si no vienen, las actuales)
    if (data.hasOwnProperty("fechaDocumento") || data.hasOwnProperty("fechaVencimiento")) {
      validarFechasVenta(data.fechaDocumento ?? existente.fechaDocumento, data.fechaVencimiento ?? existente.fechaVencimiento);
    }

    // ════════════════════════════════════════════════════════════
    // AUDITORÍA - ACTUALIZACIÓN
    // creadoPor: NUNCA cambiar, mantener el original
    // actualizadoPor: SIEMPRE actualizar con el usuario que está editando
    // fechaCreacion: NUNCA cambiar, mantener la original
    // fechaActualizacion: Prisma lo actualiza automáticamente con @updatedAt
    // ════════════════════════════════════════════════════════════
    const datosConAuditoria = {
      ...data,
      creadoPor: existente.creadoPor, // PRESERVAR el creador original
      actualizadoPor: data.actualizadoPor || null, // Actualizar con usuario actual
      // fechaCreacion y fechaActualizacion: Prisma los maneja automáticamente
      // ⭐ PRESERVAR nroLiquidacionFacturacion si no viene en data
      nroLiquidacionFacturacion: data.hasOwnProperty('nroLiquidacionFacturacion')
        ? (data.nroLiquidacionFacturacion?.trim() || null)
        : existente.nroLiquidacionFacturacion,
    };


    // ════════════════════════════════════════════════════════════
    // VALIDACIÓN DOCUMENTO AFECTO (NC/ND)
    // Si dcmtoAfectoNCNDId > 0, obtener datos actuales del documento
    // ════════════════════════════════════════════════════════════
    if (data.hasOwnProperty('dcmtoAfectoNCNDId')) {
      if (data.dcmtoAfectoNCNDId && Number(data.dcmtoAfectoNCNDId) > 0) {
        const docAfecto = await prisma.preFactura.findUnique({
          where: { id: Number(data.dcmtoAfectoNCNDId) },
          select: {
            numeroDocumentoFinal: true,
            fechaFacturacion: true,
          },
        });

        if (docAfecto) {
          datosConAuditoria.dcmtoAfectoNCNDId = Number(data.dcmtoAfectoNCNDId);
          datosConAuditoria.numeroDcmtoAfectoNCND = docAfecto.numeroDocumentoFinal;
          datosConAuditoria.fechaDcmtoAfectoNCND = docAfecto.fechaFacturacion;
        }
      }
      // Si es null o 0, respetar valores manuales (no sobrescribir)
    }



    // ════════════════════════════════════════════════════════════
    // VALIDACIÓN DOCUMENTO AFECTO (NC/ND)
    // Si dcmtoAfectoNCNDId > 0, obtener datos actuales del documento
    // ════════════════════════════════════════════════════════════
    if (data.hasOwnProperty('dcmtoAfectoNCNDId')) {
      if (data.dcmtoAfectoNCNDId && Number(data.dcmtoAfectoNCNDId) > 0) {
        const docAfecto = await prisma.preFactura.findUnique({
          where: { id: Number(data.dcmtoAfectoNCNDId) },
          select: {
            numeroDocumentoFinal: true,
            fechaFacturacion: true,
          },
        });

        if (docAfecto) {
          datosConAuditoria.dcmtoAfectoNCNDId = Number(data.dcmtoAfectoNCNDId);
          datosConAuditoria.numeroDcmtoAfectoNCND = docAfecto.numeroDocumentoFinal;
          datosConAuditoria.fechaDcmtoAfectoNCND = docAfecto.fechaFacturacion;
        }
      }
    }


    return await prisma.$transaction(async (tx) => {
      const actualizado = await tx.preFactura.update({
        where: { id },
        data: datosConAuditoria,
      });

      // ✅ Calcular totales e impuestos en backend
      const totales = await calcularTotalesEImpuestos(id, tx);

      // ✅ Actualizar preFactura con totales calculados
      await tx.preFactura.update({
        where: { id },
        data: totales,
      });

      // La pre-factura es la fuente de verdad: si cambió el número final o las fechas, se refleja en su CxC
      await sincronizarCxCDesdePreFactura(tx, id);

      return await tx.preFactura.findUnique({
        where: { id },
        include: {
          empresa: true,
          cliente: true,
          tipoDocumento: true,
          moneda: true,
          incoterm: true,
        },
      });
    });
  } catch (err) {
    if (
      err instanceof NotFoundError ||
      err instanceof ValidationError ||
      err instanceof ConflictError
    )
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Calcula TODOS los totales e impuestos de una PreFactura
 * Subtotal, IGV, Total, Detracción, Retención, Percepción
 * @param {Number} preFacturaId - ID de la PreFactura
 * @param {Object} tx - Transacción de Prisma (opcional)
 * @param {Number} descuentoNotaCredito - Monto (positivo, en la moneda del documento) de la NC aplicada que
 *   reduce la base de los impuestos. Solo lo usa la aplicación/reversión de NC; por defecto 0 (sin efecto).
 * @returns {Object} - Campos calculados para actualizar
 */
const calcularTotalesEImpuestos = async (preFacturaId, tx = prisma, descuentoNotaCredito = 0) => {
  try {
    const preFactura = await tx.preFactura.findUnique({
      where: { id: preFacturaId },
      include: {
        empresa: true,
        cliente: true,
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
            // Detracción elegida en la línea (el producto solo la sugiere), igual que en Compras
            tipoDetraccion: true,
          },
        },
        anticiposAplicados: { select: { total: true } }, // la detracción se calcula sobre la operación completa
      },
    });
    if (!preFactura) {
      throw new NotFoundError("PreFactura no encontrada");
    }
    // PASO 1: CALCULAR SUBTOTAL
    const subtotal = preFactura.detalles.reduce((sum, detalle) => {
      // Calcular subtotal desde cantidad * precioUnitario (DetallePreFactura NO tiene campo subtotal)
      const subtotalDetalle = Number(detalle.cantidad || 0) * Number(detalle.precioUnitario || 0);
      return sum + subtotalDetalle;
    }, 0);
    // PASO 2: CALCULAR IGV
    const esExonerado = preFactura.exoneradoIgv || false;
    const porcentajeIGV = Number(preFactura.porcentajeIgv || preFactura.empresa.porcentajeIgv || 18);
    const totalIGV = esExonerado ? 0 : subtotal * (porcentajeIGV / 100);

    // PASO 3: CALCULAR IMPUESTO A LA RENTA
    // Ninguna empresa del grupo emite recibos por honorarios (solo personas naturales con RUC 10), así que en
    // ventas no existe retención de renta de 4ta: si llegara activada, el total quedaría menor que las ventas
    // y el asiento descuadrado. Por eso nunca se aplica.
    const aplicaImpuestoRenta = false;
    const porcentajeImpuestoRenta = Number(preFactura.porcentajeImpuestoRenta || 0);
    const montoImpuestoRenta = aplicaImpuestoRenta
      ? subtotal * (porcentajeImpuestoRenta / 100)
      : 0;

    // PASO 4: CALCULAR TOTAL
    const total = subtotal + totalIGV - montoImpuestoRenta - Number(descuentoNotaCredito || 0);

    // VALIDAR: Solo calcular impuestos para Facturas (01) y Boletas (03)
    const codigoSunat = preFactura.tipoDocumentoFinal?.codigoSunat || preFactura.tipoDocumento?.codigoSunat || '';
    const aplicaImpuestos = codigoSunat === '01' || codigoSunat === '03';

    // PASO 5: EVALUAR DETRACCIÓN (solo Facturas y Boletas)
    let aplicaDetraccion = false;
    let tipoDetraccionId = null;
    let porcentajeDetraccion = null;
    let montoDetraccion = null;

    if (aplicaImpuestos) {
      // La detracción sale de lo elegido en cada LÍNEA (tipo y porcentaje de DetallePreFactura); una línea sin tipo no aplica detracción.
      // El producto solo sugiere el tipo al crear la línea. Con varias líneas se toma el mayor porcentaje, como antes.
      const detallesConDetraccion = preFactura.detalles.filter(
        (d) => d.tipoDetraccionId && d.tipoDetraccion
      );

      if (detallesConDetraccion.length > 0) {
        let porcentajeMax = 0;
        let tipoDetraccionMax = null;

        for (const detalle of detallesConDetraccion) {
          const porcentaje = Number(detalle.porcentajeDetraccion ?? detalle.tipoDetraccion.tasa ?? 0);
          if (porcentaje > porcentajeMax) {
            porcentajeMax = porcentaje;
            tipoDetraccionMax = detalle.tipoDetraccion;
          }
        }

        if (porcentajeMax > 0 && tipoDetraccionMax) {
          // Convertir total a soles si es necesario
          const esSoles = preFactura.moneda.codigoSunat === 'PEN';
          // El comprobante final va neto de anticipos, pero la detracción se calcula sobre la operación COMPLETA
          const totalOperacion = total + (preFactura.anticiposAplicados || []).reduce((sum, a) => sum + Number(a.total || 0), 0);
          const totalEnSoles = esSoles ? totalOperacion : totalOperacion * Number(preFactura.tipoCambio);

          const umbralMinimo = Number(
            tipoDetraccionMax.montoMinimo || preFactura.empresa.montoMinimoDetraccion || 700
          );

          if (totalEnSoles > umbralMinimo) {
            aplicaDetraccion = true;
            tipoDetraccionId = tipoDetraccionMax.id;
            porcentajeDetraccion = porcentajeMax;
            montoDetraccion = Math.round(totalEnSoles * (porcentajeMax / 100));
          }
        }
      }
    }
    // PASO 6: EVALUAR RETENCIÓN (Solo si NO hay detracción y es Factura/Boleta)
    let aplicaRetencion = false;
    let porcentajeRetencion = null;
    let montoRetencion = null;

    if (aplicaImpuestos && !aplicaDetraccion) {
      const empresaEsAgente = preFactura.empresa.soyAgenteRetencion || false;
      const clienteEsAgente = preFactura.cliente.esAgenteRetencion || false;
      const umbralRetencion = Number(preFactura.empresa.montoMinimoRetencion || 700);

      if (clienteEsAgente && !empresaEsAgente && total > umbralRetencion) {
        aplicaRetencion = true;
        porcentajeRetencion = Number(preFactura.empresa.porcentajeRetencion || 3);
        const esSoles = preFactura.moneda.codigoSunat === 'PEN';
        const totalEnSoles = esSoles ? total : total * Number(preFactura.tipoCambio);
        montoRetencion = totalEnSoles * (porcentajeRetencion / 100);
      }
    }

    // PASO 7: EVALUAR PERCEPCIÓN (solo Facturas y Boletas)
    let aplicaPercepcion = false;
    let porcentajePercepcion = null;
    let montoPercepcion = null;

    const empresaEsAgente = preFactura.empresa.soyAgentePercepcion || false;

    if (aplicaImpuestos && empresaEsAgente) {
      aplicaPercepcion = true;
      porcentajePercepcion = Number(preFactura.empresa.porcentajePercepcion || 1);
      const esSoles = preFactura.moneda.codigoSunat === 'PEN';
      const totalEnSoles = esSoles ? total : total * Number(preFactura.tipoCambio);
      montoPercepcion = totalEnSoles * (porcentajePercepcion / 100);
    }

    // Aplicar signo negativo si es Nota de Crédito
    const tipoDocFinalId = preFactura.tipoDocumentoFinalId || preFactura.tipoDocumentoId;
    const subtotalFinal = aplicarSignoMonto(subtotal, tipoDocFinalId);
    const totalIGVFinal = aplicarSignoMonto(totalIGV, tipoDocFinalId);
    const totalFinal = aplicarSignoMonto(total, tipoDocFinalId);

    return {
      subtotal: subtotalFinal,
      totalDescuentos: 0,
      totalIGV: totalIGVFinal,
      total: totalFinal,
      montoImpuestoRenta,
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
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    throw new DatabaseError("Error al calcular totales e impuestos", err.message);
  }
};


/**
 * ============================================================================
 * ELIMINAR PRE-FACTURA COMPLETO (SOLO SUPERUSUARIO)
 * ============================================================================
 * 
 * Elimina una PreFactura y TODOS sus registros relacionados en cascada:
 * - Pagos de Cuenta por Cobrar
 * - Cuenta por Cobrar
 * - Movimiento de Almacén (con kardex y regeneración de saldos)
 * - Detalles de PreFactura
 * - PreFactura
 * 
 * PATRÓN: Basado en eliminarMovimientoAlmacen.service.js y anular()
 * 
 * @param {Number} id - ID de la PreFactura a eliminar
 * @param {Number} usuarioId - ID del usuario que ejecuta
 * @param {PrismaTransaction} transaccion - Transacción opcional (para uso interno)
 * @returns {Promise<Object>} Resultado con contadores detallados
 */
const eliminar = async (id, usuarioId, transaccion = null) => {

  try {
    const ejecutarEnTransaccion = async (tx) => {

      // ========================================
      // PASO 1: VALIDACIONES PREVIAS
      // ========================================

      if (!id) {
        throw new ValidationError("El ID de la PreFactura es obligatorio");
      }

      if (!usuarioId) {
        throw new ValidationError("El ID del usuario es obligatorio");
      }

      await validarNotaCreditoNoAplicada(tx, id);

      // Validar que el usuario es SuperUsuario
      const usuario = await tx.usuario.findUnique({
        where: { id: usuarioId },
        select: { esSuperUsuario: true },
      });


      if (!usuario?.esSuperUsuario) {
        throw new ValidationError(
          "Solo SuperUsuarios pueden eliminar PreFacturas completas"
        );
      }

      // Validar que la PreFactura existe
      const preFactura = await tx.preFactura.findUnique({
        where: { id },
        include: {
          detalles: true,
        },
      });


      if (!preFactura) {
        throw new NotFoundError("PreFactura no encontrada");
      }
      // Inicializar contadores
      const resultados = {
        preFacturas: 0,
        detallesPreFactura: 0,
        cuentasPorCobrar: 0,
        pagos: 0,
        movimientosAlmacen: 0,
        detallesMovAlmacen: 0,
        kardexEliminados: 0,
        saldosDetRegenerados: 0,
        saldosGenRegenerados: 0,
        comprobantesElectronicos: 0,
        contratistasOT: 0,
        preFacturasHijas: 0,
      };


      // ========================================
      // PASO 1.5: ELIMINAR PREFACTURAS HIJAS (AUTO-REFERENCIA)
      // ========================================


      const preFacturasHijas = await tx.preFactura.findMany({
        where: { preFacturaOrigenId: id },
        select: { id: true },
      });


      if (preFacturasHijas.length > 0) {
        // Eliminar recursivamente cada PreFactura hija
        for (const hija of preFacturasHijas) {
          // Llamar recursivamente con la transacción actual
          const resultadoHija = await eliminar(hija.id, usuarioId, tx);
          resultados.preFacturasHijas += resultadoHija.resultados.preFacturas;
        }
      }

      // ========================================
      // PASO 2: ELIMINAR COMPROBANTES ELECTRÓNICOS
      // ========================================

      const comprobantesResult = await eliminarComprobantesDePreFactura(tx, id);
      resultados.comprobantesElectronicos = Number(comprobantesResult.count);

      // ========================================
      // PASO 3: CONTRATISTAS OT
      // ========================================
      // La columna DetContratistasOT.preFacturaId fue eliminada (Mantenimiento es de compras,
      // no de ventas). Ya no hay nada que desvincular.
      resultados.contratistasOT = 0;

      // ========================================
      // PASO 4: ELIMINAR CUENTA POR COBRAR Y PAGOS
      // ========================================


      const cuentaPorCobrar = await tx.cuentaPorCobrar.findFirst({
        where: { preFacturaId: id },
        include: { pagos: true },
      });


      if (cuentaPorCobrar) {
        // Eliminar pagos primero (patrón: deleteMany)
        if (cuentaPorCobrar.pagos?.length > 0) {
          const pagosResult = await tx.pagoCuentaPorCobrar.deleteMany({
            where: { cuentaPorCobrarId: cuentaPorCobrar.id },
          });
          resultados.pagos = Number(pagosResult.count);
        }

        // Eliminar cuenta por cobrar
        await tx.cuentaPorCobrar.delete({
          where: { id: cuentaPorCobrar.id },
        });
        resultados.cuentasPorCobrar = 1;
      }

      // ========================================
      // PASO 5: ELIMINAR MOVIMIENTO DE ALMACÉN
      // ========================================


      // Puede haber un movimiento de salida por cada almacén elegido en el despacho de stock
      const movimientosEliminados = await eliminarMovimientosSalidaPreFactura(tx, preFactura);
      if (movimientosEliminados.movimientos > 0) {
        resultados.movimientosAlmacen = movimientosEliminados.movimientos;
        resultados.detallesMovAlmacen = movimientosEliminados.detalles;
        resultados.kardexEliminados = movimientosEliminados.kardex;
        resultados.saldosDetRegenerados = movimientosEliminados.saldosDet;
        resultados.saldosGenRegenerados = movimientosEliminados.saldosGen;
      }

      // ========================================
      // PASO 6: ELIMINAR DETALLES DE PRE-FACTURA
      // ========================================


      const detallesResult = await tx.detallePreFactura.deleteMany({
        where: { preFacturaId: id },
      });
      resultados.detallesPreFactura = Number(detallesResult.count);

      // ========================================
      // PASO 7: ELIMINAR PRE-FACTURA
      // ========================================


      await tx.preFactura.delete({
        where: { id },
      });
      resultados.preFacturas = 1;

      // ========================================
      // PASO 6: RETORNAR RESULTADOsss
      // ========================================


      return {
        success: true,
        mensaje: "PreFactura eliminada exitosamente con todos sus registros relacionados",
        resultados: resultados,
      };
    };


    // Ejecutar en transacción (patrón: permitir transacción externa)
    let resultado;
    if (transaccion) {
      resultado = await ejecutarEnTransaccion(transaccion);
    } else {
      resultado = await prisma.$transaction(ejecutarEnTransaccion);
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
      "Error al eliminar PreFactura: " + error.message
    );
  }
};

/**
 * Particionar PreFactura: Clona una PreFactura APROBADA en DOS copias idénticas
 * Ambas copias tendrán estado PENDIENTE (45) para poder ser editadas
 * Conserva todos los IDs de referencia y clona cabecera + detalles
 */
const partirPreFactura = async (id) => {
  return await prisma.$transaction(async (prisma) => {
    try {
      // 1. Obtener PreFactura original con todos sus detalles
      const preFacturaOriginal = await prisma.preFactura.findUnique({
        where: { id },
        include: {
          detalles: true,
        },
      });

      if (!preFacturaOriginal) {
        throw new NotFoundError("PreFactura no encontrada.");
      }

      // 2. Validar que NO haya sido particionada previamente
      if (preFacturaOriginal.esParticionada) {
        throw new ValidationError(
          "Esta PreFactura ya fue particionada anteriormente. No se puede particionar nuevamente.",
        );
      }

      // 3. Validar que esté APROBADA (estado 46)
      if (
        !preFacturaOriginal.estadoId ||
        Number(preFacturaOriginal.estadoId) !== ESTADO_PREFACTURA.APROBADA
      ) {
        throw new ValidationError(
          `Solo se pueden particionar PreFacturas APROBADAS. Estado actual: ${preFacturaOriginal.estadoId}`,
        );
      }

      // 3. Marcar la original como PARTICIONADA (estado 48)
      await prisma.preFactura.update({
        where: { id },
        data: {
          estadoId: ESTADO_PREFACTURA.PARTICIONADA,
          esParticionada: true,
        },
      });

      // 4. Preparar datos base para clonación (excluir solo campos UNIQUE y autogenerados)
      // UNIQUE: codigo, numeroDocumento, numSerieDoc, numCorreDoc
      // AUTOGENERADOS: id, detalles, fechaCreacion, fechaActualizacion
      const {
        id: _,
        detalles,
        codigo,
        numeroDocumento,
        numSerieDoc,
        numCorreDoc,
        fechaCreacion,
        fechaActualizacion,
        ...datosBase
      } = preFacturaOriginal;

      // 5. Generar códigos únicos para ambas copias ANTES de crearlas
      const año = new Date().getFullYear();
      const ultimaPreFactura = await prisma.preFactura.findFirst({
        where: {
          empresaId: preFacturaOriginal.empresaId,
          codigo: {
            startsWith: `PF-${año}-`,
          },
        },
        orderBy: { id: "desc" },
      });

      let correlativoBase = 1;
      if (ultimaPreFactura) {
        const partes = ultimaPreFactura.codigo.split("-");
        correlativoBase = parseInt(partes[2]) + 1;
      }

      const codigoCopia1 = `PF-${año}-${String(correlativoBase).padStart(6, "0")}`;
      const codigoCopia2 = `PF-${año}-${String(correlativoBase + 1).padStart(6, "0")}`;

      // 6. Crear COPIA 1 - Idéntica a la original, solo cambia codigo y numeración

      // Obtener serie y generar nuevo correlativo para COPIA 1
      const serieCopia1 = await prisma.serieDoc.findUnique({
        where: { id: preFacturaOriginal.serieDocId },
      });

      const nuevoCorrelativoCopia1 = Number(serieCopia1.correlativo) + 1;
      const numSerieCopia1 = String(serieCopia1.serie).padStart(
        serieCopia1.numCerosIzqSerie,
        "0",
      );
      const numCorreCopia1 = String(nuevoCorrelativoCopia1).padStart(
        serieCopia1.numCerosIzqCorre,
        "0",
      );
      const numeroDocumentoCopia1 = `${numSerieCopia1}-${numCorreCopia1}`;

      // Actualizar correlativo en SerieDoc
      await prisma.serieDoc.update({
        where: { id: preFacturaOriginal.serieDocId },
        data: { correlativo: Number(nuevoCorrelativoCopia1) },
      });

      const dataCopia1 = {
        ...datosBase,
        codigo: codigoCopia1,
        numeroDocumento: numeroDocumentoCopia1,
        numSerieDoc: numSerieCopia1,
        numCorreDoc: numCorreCopia1,
        estadoId: Number(ESTADO_PREFACTURA.PENDIENTE),
        esParticionada: false,
        preFacturaOrigenId: preFacturaOriginal.id,
      };

      const copia1 = await prisma.preFactura.create({
        data: dataCopia1,
      });

      // 7. Crear COPIA 2 - Idéntica a la original, solo cambia codigo y numeración

      // Obtener serie actualizada y generar nuevo correlativo para COPIA 2
      const serieCopia2 = await prisma.serieDoc.findUnique({
        where: { id: preFacturaOriginal.serieDocId },
      });

      const nuevoCorrelativoCopia2 = Number(serieCopia2.correlativo) + 1;
      const numSerieCopia2 = String(serieCopia2.serie).padStart(
        serieCopia2.numCerosIzqSerie,
        "0",
      );
      const numCorreCopia2 = String(nuevoCorrelativoCopia2).padStart(
        serieCopia2.numCerosIzqCorre,
        "0",
      );
      const numeroDocumentoCopia2 = `${numSerieCopia2}-${numCorreCopia2}`;

      // Actualizar correlativo en SerieDoc
      await prisma.serieDoc.update({
        where: { id: preFacturaOriginal.serieDocId },
        data: { correlativo: Number(nuevoCorrelativoCopia2) },
      });

      const copia2 = await prisma.preFactura.create({
        data: {
          ...datosBase,
          codigo: codigoCopia2,
          numeroDocumento: numeroDocumentoCopia2,
          numSerieDoc: numSerieCopia2,
          numCorreDoc: numCorreCopia2,
          estadoId: ESTADO_PREFACTURA.PENDIENTE,
          esParticionada: false,
          preFacturaOrigenId: preFacturaOriginal.id,
        },
      });

      // 7. Clonar detalles para COPIA 1
      for (const detalle of detalles) {
        const { id: _, preFacturaId, ...datosDetalle } = detalle;
        await prisma.detallePreFactura.create({
          data: {
            ...datosDetalle,
            preFacturaId: copia1.id,
          },
        });
      }

      // 8. Clonar detalles para COPIA 2
      for (const detalle of detalles) {
        const { id: _, preFacturaId, ...datosDetalle } = detalle;
        await prisma.detallePreFactura.create({
          data: {
            ...datosDetalle,
            preFacturaId: copia2.id,
          },
        });
      }

      return {
        original: preFacturaOriginal,
        copia1,
        copia2,
        mensaje: `PreFactura ${preFacturaOriginal.codigo} particionada exitosamente. Copias creadas: ${codigoCopia1} y ${codigoCopia2} (Estado: PENDIENTE)`,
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

// ============================================================================
// FUNCIONES AUXILIARES PARA GENERACIÓN AUTOMÁTICA DE IMPUESTOS TRIBUTARIOS
// ============================================================================

/**
 * Genera observación detallada para Detracción
 * Incluye todos los datos del documento fiscal para trazabilidad completa
 * 
 * @param {Object} preFactura - PreFactura con relaciones (cliente, moneda, detalles, etc.)
 * @param {Object} totales - Totales calculados (subtotal, IGV, total, montoDetraccion, etc.)
 * @returns {String} - Observación formateada con todos los datos del documento
 */
function generarObservacionDetraccion(preFactura, totales) {
  const tipoDoc = preFactura.tipoDocumento?.descripcion || 'DOCUMENTO';
  const serie = preFactura.serieDoc?.serie || '';
  const correlativo = preFactura.numeroDocumento || '';
  const numeroCompleto = `${serie}-${correlativo}`;

  const fechaEmision = preFactura.fechaDocumento
    ? new Date(preFactura.fechaDocumento).toLocaleDateString('es-PE')
    : '';
  const fechaVence = preFactura.fechaVencimiento
    ? new Date(preFactura.fechaVencimiento).toLocaleDateString('es-PE')
    : '';

  const ruc = preFactura.cliente?.numeroDocumento || '';
  const razonSocial = preFactura.cliente?.razonSocial || '';

  const monedaSimbolo = preFactura.moneda?.simbolo || 'S/';
  const subtotal = Number(totales.subtotal || 0).toFixed(2);
  const igv = Number(totales.totalIGV || 0).toFixed(2);
  const total = Number(totales.total || 0).toFixed(2);
  const montoDetraccion = Number(totales.montoDetraccion || 0).toFixed(2);
  const porcentaje = Number(totales.porcentajeDetraccion || 0).toFixed(2);

  // Generar detalle de items
  let detalleItems = '';
  if (preFactura.detalles && preFactura.detalles.length > 0) {
    detalleItems = preFactura.detalles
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

  const observacion = `DETRACCIÓN GENERADA AUTOMÁTICAMENTE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Documento: ${tipoDoc} ${numeroCompleto}
Fecha Emisión: ${fechaEmision}
Fecha Vencimiento: ${fechaVence}

Cliente:
RUC: ${ruc}
Razón Social: ${razonSocial}

Importes:
Valor Venta: ${monedaSimbolo} ${subtotal}
IGV (18%): ${monedaSimbolo} ${igv}
Total: ${monedaSimbolo} ${total}

Detracción (${porcentaje}%): ${monedaSimbolo} ${montoDetraccion}

Detalle de Items:
${detalleItems}

Generado desde PreFactura ${preFactura.codigo}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

  return observacion;
}

/**
 * Genera observación detallada para Retención
 * 
 * @param {Object} preFactura - PreFactura con relaciones
 * @param {Object} totales - Totales calculados
 * @returns {String} - Observación formateada
 */
function generarObservacionRetencion(preFactura, totales) {
  const tipoDoc = preFactura.tipoDocumento?.descripcion || 'DOCUMENTO';
  const serie = preFactura.serieDoc?.serie || '';
  const correlativo = preFactura.numeroDocumento || '';
  const numeroCompleto = `${serie}-${correlativo}`;

  const fechaEmision = preFactura.fechaDocumento
    ? new Date(preFactura.fechaDocumento).toLocaleDateString('es-PE')
    : '';
  const fechaVence = preFactura.fechaVencimiento
    ? new Date(preFactura.fechaVencimiento).toLocaleDateString('es-PE')
    : '';

  const ruc = preFactura.cliente?.numeroDocumento || '';
  const razonSocial = preFactura.cliente?.razonSocial || '';

  const monedaSimbolo = preFactura.moneda?.simbolo || 'S/';
  const subtotal = Number(totales.subtotal || 0).toFixed(2);
  const igv = Number(totales.totalIGV || 0).toFixed(2);
  const total = Number(totales.total || 0).toFixed(2);
  const montoRetencion = Number(totales.montoRetencion || 0).toFixed(2);
  const porcentaje = Number(totales.porcentajeRetencion || 0).toFixed(2);

  let detalleItems = '';
  if (preFactura.detalles && preFactura.detalles.length > 0) {
    detalleItems = preFactura.detalles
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

  const observacion = `RETENCIÓN GENERADA AUTOMÁTICAMENTE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Documento: ${tipoDoc} ${numeroCompleto}
Fecha Emisión: ${fechaEmision}
Fecha Vencimiento: ${fechaVence}

Cliente (Agente de Retención):
RUC: ${ruc}
Razón Social: ${razonSocial}

Importes:
Valor Venta: ${monedaSimbolo} ${subtotal}
IGV (18%): ${monedaSimbolo} ${igv}
Total: ${monedaSimbolo} ${total}

Retención (${porcentaje}%): ${monedaSimbolo} ${montoRetencion}

Detalle de Items:
${detalleItems}

Generado desde PreFactura ${preFactura.codigo}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

  return observacion;
}

/**
 * Genera observación detallada para Percepción
 * 
 * @param {Object} preFactura - PreFactura con relaciones
 * @param {Object} totales - Totales calculados
 * @returns {String} - Observación formateada
 */
function generarObservacionPercepcion(preFactura, totales) {
  const tipoDoc = preFactura.tipoDocumento?.descripcion || 'DOCUMENTO';
  const serie = preFactura.serieDoc?.serie || '';
  const correlativo = preFactura.numeroDocumento || '';
  const numeroCompleto = `${serie}-${correlativo}`;

  const fechaEmision = preFactura.fechaDocumento
    ? new Date(preFactura.fechaDocumento).toLocaleDateString('es-PE')
    : '';
  const fechaVence = preFactura.fechaVencimiento
    ? new Date(preFactura.fechaVencimiento).toLocaleDateString('es-PE')
    : '';

  const ruc = preFactura.cliente?.numeroDocumento || '';
  const razonSocial = preFactura.cliente?.razonSocial || '';

  const monedaSimbolo = preFactura.moneda?.simbolo || 'S/';
  const subtotal = Number(totales.subtotal || 0).toFixed(2);
  const igv = Number(totales.totalIGV || 0).toFixed(2);
  const total = Number(totales.total || 0).toFixed(2);
  const montoPercepcion = Number(totales.montoPercepcion || 0).toFixed(2);
  const porcentaje = Number(totales.porcentajePercepcion || 0).toFixed(2);

  let detalleItems = '';
  if (preFactura.detalles && preFactura.detalles.length > 0) {
    detalleItems = preFactura.detalles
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

  const observacion = `PERCEPCIÓN GENERADA AUTOMÁTICAMENTE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Documento: ${tipoDoc} ${numeroCompleto}
Fecha Emisión: ${fechaEmision}
Fecha Vencimiento: ${fechaVence}

Cliente:
RUC: ${ruc}
Razón Social: ${razonSocial}

Importes:
Valor Venta: ${monedaSimbolo} ${subtotal}
IGV (18%): ${monedaSimbolo} ${igv}
Total: ${monedaSimbolo} ${total}

Percepción (${porcentaje}%): ${monedaSimbolo} ${montoPercepcion}

Detalle de Items:
${detalleItems}

Generado desde PreFactura ${preFactura.codigo}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;

  return observacion;
}

/**
 * Crea o regenera registro de Detracción desde PreFactura
 * 
 * REGLA DE REGENERACIÓN:
 * - Solo se regenera si importePagado = 0
 * - Si importePagado > 0, se preserva el registro existente
 * 
 * @param {Object} preFactura - PreFactura con todas las relaciones necesarias
 * @param {Object} totales - Totales calculados (incluye montoDetraccion, porcentajeDetraccion, etc.)
 * @param {Object} tx - Transacción de Prisma
 * @param {BigInt} personalId - ID del Personal que está generando la CxC
 */
async function crearDetraccionDesdePreFactura(preFactura, totales, tx, personalId) {
  // 1. Buscar detracción existente
  const existente = await tx.detraccion.findUnique({
    where: { preFacturaId: preFactura.id }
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

  // 3. Obtener cuenta Banco de la Nación para detracciones
  const cuentaBN = await tx.cuentaCorriente.findFirst({
    where: {
      empresaId: preFactura.empresaId,
      bancoId: BANCO_NACION_ID, // 7
      descripcion: "DETRACCIONES"
    }
  });

  // 4. Generar observación detallada
  const observacion = generarObservacionDetraccion(preFactura, totales);

  // 5. CREAR nueva detracción
  await tx.detraccion.create({
    data: {
      // DOCUMENTO ORIGEN
      empresaId: preFactura.empresaId,
      preFacturaId: preFactura.id,
      origenOperacionComprasVentas: false, // false = VENTA
      entidadComercialId: preFactura.clienteId,

      // TIPO Y TASA
      tipoDetraccionId: totales.tipoDetraccionId,
      tasaDetraccion: totales.porcentajeDetraccion,

      // DOCUMENTO
      tipoDocumentoId: preFactura.tipoDocumentoId,
      numeroDocumento: preFactura.numeroDocumento,
      fechaEmision: preFactura.fechaDocumento,

      // ⭐ MONTOS Y SALDO (CRÍTICO)
      monedaId: preFactura.monedaId,
      importeTotal: totales.total, // Total del documento original
      importeRequerido: totales.montoDetraccion, // Monto a detraer (FIJO)
      importePagado: 0,
      saldoPendiente: totales.montoDetraccion,

      // ESTADO Y CONTABILIDAD
      estadoPagoId: ESTADOS_DETRACCION.PENDIENTE, // 126
      periodoContableId: preFactura.periodoContableId,
      fechaContable: preFactura.fechaContable,

      // CUENTA BANCO NACIÓN
      cuentaBNSunatPropiaId: cuentaBN?.id || null,

      // AUDITORÍA
      observaciones: observacion,
      creadoPor: personalId, // Personal que está generando la CxC
      actualizadoPor: personalId
    }
  });
}

/**
 * Crea o regenera registro de Retención desde PreFactura
 * 
 * REGLA DE REGENERACIÓN:
 * - Solo se regenera si importePagado = 0
 * 
 * @param {Object} preFactura - PreFactura con todas las relaciones necesarias
 * @param {Object} totales - Totales calculados
 * @param {Object} tx - Transacción de Prisma
 * @param {BigInt} personalId - ID del Personal que está generando la CxC
 */
async function crearRetencionDesdePreFactura(preFactura, totales, tx, personalId) {
  const existente = await tx.retencion.findUnique({
    where: { preFacturaId: preFactura.id }
  });

  if (existente) {
    if (existente.importePagado > 0) return; // ❌ NO regenerar
    await tx.retencion.delete({ where: { id: existente.id } });
  }

  const observacion = generarObservacionRetencion(preFactura, totales);

  // Tipo de retención del catálogo SUNAT: se asigna solo si hay UNA coincidencia activa con la tasa (igual que en la compra);
  // si hay varias o ninguna queda sin tipo y se elige al registrar el comprobante
  const tiposPorTasa = await tx.tipoRetencionPercepcion.findMany({
    where: { tipo: "RETENCION", activo: true, tasa: Number(totales.porcentajeRetencion) },
    select: { id: true }
  });
  const tipoRetencionId = tiposPorTasa.length === 1 ? tiposPorTasa[0].id : null;

  const retencion = await tx.retencion.create({
    data: {
      empresaId: preFactura.empresaId,
      preFacturaId: preFactura.id,
      origenOperacionComprasVentas: false, // false = VENTA
      entidadComercialId: preFactura.clienteId,
      tasaRetencion: totales.porcentajeRetencion,
      ...(tipoRetencionId ? { tipoRetencionId } : {}),
      tipoDocumentoId: preFactura.tipoDocumentoId,
      numeroDocumento: preFactura.numeroDocumento,
      fechaEmision: preFactura.fechaDocumento,
      monedaId: preFactura.monedaId,
      importeTotal: totales.total,
      importeRequerido: totales.montoRetencion,
      importePagado: 0,
      saldoPendiente: totales.montoRetencion,
      estadoPagoId: ESTADOS_RETENCION.PENDIENTE, // 129
      periodoContableId: preFactura.periodoContableId,
      fechaContable: preFactura.fechaContable,
      observaciones: observacion,
      creadoPor: personalId,
      actualizadoPor: personalId
    }
  });
}

/**
 * Crea o regenera registro de Percepción desde PreFactura
 * 
 * REGLA DE REGENERACIÓN:
 * - Solo se regenera si importePagado = 0
 * 
 * @param {Object} preFactura - PreFactura con todas las relaciones necesarias
 * @param {Object} totales - Totales calculados
 * @param {Object} tx - Transacción de Prisma
 * @param {BigInt} personalId - ID del Personal que está generando la CxC
 */
async function crearPercepcionDesdePreFactura(preFactura, totales, tx, personalId) {
  const existente = await tx.percepcion.findUnique({
    where: { preFacturaId: preFactura.id }
  });

  if (existente) {
    if (existente.importePagado > 0) return; // ❌ NO regenerar
    await tx.percepcion.delete({ where: { id: existente.id } });
  }

  const observacion = generarObservacionPercepcion(preFactura, totales);

  const percepcion = await tx.percepcion.create({
    data: {
      empresaId: preFactura.empresaId,
      preFacturaId: preFactura.id,
      origenOperacionComprasVentas: false, // false = VENTA
      entidadComercialId: preFactura.clienteId,
      tasaPercepcion: totales.porcentajePercepcion,
      tipoDocumentoId: preFactura.tipoDocumentoId,
      numeroDocumento: preFactura.numeroDocumento,
      fechaEmision: preFactura.fechaDocumento,
      monedaId: preFactura.monedaId,
      importeTotal: totales.total,
      importeRequerido: totales.montoPercepcion,
      importePagado: 0,
      saldoPendiente: totales.montoPercepcion,
      estadoPagoId: ESTADOS_PERCEPCION.PENDIENTE, // 132
      periodoContableId: preFactura.periodoContableId,
      fechaContable: preFactura.fechaContable,
      observaciones: observacion,
      creadoPor: personalId,
      actualizadoPor: personalId
    }
  });
}

/**
 * Facturar PreFactura Blanca (SUNAT) - Caso 2: Comprobante Electrónico
 * Genera CuentaPorCobrar CON comprobante electrónico SUNAT
 * @param {BigInt} preFacturaId - ID de la PreFactura
 * @param {BigInt} userId - ID del usuario que está generando la CxC
 */
const facturarPreFacturaBlanca = async (preFacturaId, userId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      // 0. Buscar el personalId del usuario que está generando la CxC
      let personalId = null;
      if (userId) {
        const usuario = await tx.usuario.findUnique({
          where: { id: userId },
          select: { personalId: true }
        });
        personalId = usuario?.personalId || null;
      }

      // 1. Obtener PreFactura con todas las relaciones necesarias
      const preFactura = await tx.preFactura.findUnique({
        where: { id: preFacturaId },
        include: {
          cliente: true,
          moneda: true,
          detalles: {
            include: {
              producto: true, // Necesario para analizar detracción
            },
          },
          empresa: true,
          serieDoc: true,
          tipoDocumento: true,
          tipoDocumentoFinal: true,  // ✅ AGREGAR ESTA LÍNEA
          periodoContable: true, // ✅ AGREGADO: Necesario para heredar periodo
        },
      });

      if (!preFactura) {
        throw new NotFoundError("PreFactura no encontrada");
      }

      // Validar que esté APROBADA (estado 46) o EMITIDA (estado 96) para regenerar
      const estadoActual = Number(preFactura.estadoId);
      // Se puede regenerar también con el comprobante generado (97) mientras no se haya emitido en SUNAT:
      // eliminarComprobantesDePreFactura rechaza los emitidos y pide darlos de baja primero
      const regenerando = estadoActual === ESTADO_PREFACTURA.EMITIDA || estadoActual === ESTADO_PREFACTURA.COMPROBANTE_ELECTRONICO_GENERADO;
      if (estadoActual !== ESTADO_PREFACTURA.APROBADA && !regenerando) {
        throw new ValidationError(
          "Solo se pueden facturar PreFacturas APROBADAS, EMITIDAS o con comprobante electrónico generado que aún no se emitió en SUNAT",
        );
      }

      // Validar que NO sea GERENCIAL
      if (preFactura.esGerencial) {
        throw new ValidationError(
          "Las PreFacturas GERENCIALES deben usar 'Generar Venta' (CxC Negra)",
        );
      }

      // Validar que fechaDocumento y fechaVencimiento existan
      if (!preFactura.fechaDocumento) {
        throw new ValidationError('La fecha de documento es obligatoria para facturar');
      }
      if (!preFactura.fechaVencimiento) {
        throw new ValidationError('La fecha de vencimiento es obligatoria para facturar');
      }

      // 2. Buscar estado PENDIENTE DE PAGO para CxC (ID 100)
      const estadoPendiente = await tx.estadoMultiFuncion.findFirst({
        where: {
          tipoProvieneDeId: Number(24), // Tipo Proviene: CUENTAS POR COBRAR
          descripcion: { contains: "PENDIENTE", mode: "insensitive" },
        },
      });

      if (!estadoPendiente) {
        throw new ValidationError(
          "No se encontró el estado PENDIENTE para CuentaPorCobrar",
        );
      }

      // ⭐ NOTA DE CRÉDITO: no genera CxC (ni se regenera si está aplicada); un documento con NC aplicada tampoco se regenera
      const esNotaCredito = esPreFacturaNotaCredito(preFactura);
      await validarRegeneracionConCanjeNC(tx, preFactura, esNotaCredito);
      if (esNotaCredito) {
        return await emitirNotaCreditoSinCxC(
          tx,
          preFactura,
          ESTADO_PREFACTURA.EMITIDA,
          regenerando,
        );
      }

      // ⭐ REGENERACIÓN: Eliminar CXC y ComprobanteElectronico existentes si ya fueron generados
      if (regenerando) {
        // Eliminar CuentaPorCobrar existente
        await tx.cuentaPorCobrar.deleteMany({
          where: { preFacturaId: preFacturaId },
        });

        // Eliminar ComprobanteElectronico existente
        await eliminarComprobantesDePreFactura(tx, preFacturaId);
      }

      // ⭐ NUEVO: Detectar si es Saldo Inicial (tipo SI-CXC)
      const esSaldoInicial = preFactura.tipoDocumento.codigo === "SI-CXC";
      // ⭐ CALCULAR MONTO NETO (restar pagos previos SI)
      const pagosPreviosSI = Number(preFactura.pagosPreviosSI) || 0;
      const subtotalNeto = Number(preFactura.subtotal) - pagosPreviosSI;
      const porcentajeIGV = Number(preFactura.porcentajeIgv) || 0;
      const igvNeto = preFactura.esExoneradoAlIGV
        ? 0
        : subtotalNeto * (porcentajeIGV / 100);
      const totalNeto = subtotalNeto + igvNeto;

      // Usar totalNeto en lugar de preFactura.total para Saldos Iniciales
      const montoFinal = esSaldoInicial ? totalNeto : Number(preFactura.total);

      // ========================================
      // 3. OBTENER IMPUESTOS YA CALCULADOS DE LA PREFACTURA
      // ========================================
      // ⭐ ÚNICA FUENTE DE VERDAD: Los impuestos ya fueron calculados
      // por calcularTotalesEImpuestos() y están almacenados en la PreFactura.
      // NO recalcular aquí para evitar inconsistencias.

      const tieneDetraccion = Boolean(preFactura.aplicaDetraccion);
      const porcentajeDetraccion = preFactura.porcentajeDetraccion ? Number(preFactura.porcentajeDetraccion) : null;
      const montoDetraccion = preFactura.montoDetraccion ? Number(preFactura.montoDetraccion) : 0;

      const tieneRetencion = Boolean(preFactura.aplicaRetencion);
      const porcentajeRetencion = preFactura.porcentajeRetencion ? Number(preFactura.porcentajeRetencion) : null;
      const montoRetencion = preFactura.montoRetencion ? Number(preFactura.montoRetencion) : 0;

      const tienePercepcion = Boolean(preFactura.aplicaPercepcion);
      const porcentajePercepcion = preFactura.porcentajePercepcion ? Number(preFactura.porcentajePercepcion) : null;
      const montoPercepcion = preFactura.montoPercepcion ? Number(preFactura.montoPercepcion) : 0;

      // ========================================
      // 4. CREAR O ACTUALIZAR CUENTA POR COBRAR
      // ========================================

      // Verificar si ya existe CxC (caso regeneración)
      const cxcExistente = await tx.cuentaPorCobrar.findUnique({
        where: { preFacturaId: preFacturaId },
        include: { pagos: true },
      });

      // Calcular montos considerando pagos existentes
      let montoPagado = 0;
      let saldoPendiente = montoFinal;

      if (cxcExistente && cxcExistente.pagos && cxcExistente.pagos.length > 0) {
        // Recalcular monto pagado desde los pagos registrados
        montoPagado = cxcExistente.pagos.reduce(
          (sum, pago) => sum + Number(pago.montoPagado),
          0,
        );
        saldoPendiente = montoFinal - montoPagado;
      }

      // Preparar datos de la CxC
      const dataCxC = {
        // ORIGEN DEL DOCUMENTO
        preFacturaId: preFactura.id,
        empresaId: preFactura.empresaId,
        clienteId: preFactura.clienteId,

        // DOCUMENTO
        numeroPreFactura: `${preFactura.tipoDocumentoFinal?.codigo || ''} - ${preFactura.numeroDocumentoFinal || ''}`,
        fechaEmision: preFactura.fechaFacturacion || preFactura.fechaDocumento,
        fechaVencimiento: preFactura.fechaVencimiento,
        // MONTOS ALMACENADOS (recalculados si hay pagos)
        montoTotal: montoFinal,
        montoPagado: montoPagado,
        saldoPendiente: saldoPendiente,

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
        esSaldoInicial: esSaldoInicial,
        esGerencial: false, // BLANCA (Formal/SUNAT)
        comprobanteElectronicoId: null, // ⭐ CAMBIO: No se crea CE aquí

        // MONEDA Y TIPO DE VENTA
        monedaId: preFactura.monedaId,
        esContado: preFactura.esContado || false,
        estadoId: estadoPendiente.id,
        observaciones: esSaldoInicial
          ? `Saldo Inicial CxC - ${preFactura.cliente.razonSocial}`
          : `CxC Blanca generada desde PreFactura ${preFactura.codigo}`,

        // ✅ INTEGRACIÓN CONTABLE - HEREDADO DE PREFACTURA
        fechaContable: preFactura.fechaContable,
        periodoContableId: preFactura.periodoContableId,
        // AUDITORÍA
        creadoPor: preFactura.creadoPor,
        actualizadoPor: preFactura.actualizadoPor,
      };

      let cuentaPorCobrar;
      if (cxcExistente) {
        // REGENERAR: Actualizar CxC existente preservando pagos
        cuentaPorCobrar = await tx.cuentaPorCobrar.update({
          where: { id: cxcExistente.id },
          data: dataCxC,
        });
      } else {
        // CREAR: Nueva CxC
        cuentaPorCobrar = await tx.cuentaPorCobrar.create({
          data: dataCxC,
        });
      }

      // ========================================
      // 5. ACTUALIZAR PREFACTURA A EMITIDA (96) - SIN COMPROBANTE
      // ========================================
      const dataUpdateBlanca = {
        facturado: true,
        estadoId: ESTADO_PREFACTURA.EMITIDA, // Estado EMITIDA (solo CxC, sin CE)
      };

      // Solo asignar fechaFacturacion si NO existe (primera facturación)
      if (!preFactura.fechaFacturacion) {
        dataUpdateBlanca.fechaFacturacion = preFactura.fechaDocumento;
      }

      await tx.preFactura.update({
        where: { id: preFactura.id },
        data: dataUpdateBlanca,
      });

      // ========================================
      // 🆕 6. GENERAR IMPUESTOS TRIBUTARIOS AUTOMÁTICAMENTE
      // ========================================
      // Crear registros individuales de Detracción, Retención y Percepción
      // según corresponda, para control y trazabilidad de pagos SUNAT
      
      // 6.1 CREAR DETRACCIÓN si aplica
      if (tieneDetraccion && montoDetraccion > 0) {
        await crearDetraccionDesdePreFactura(
          preFactura,
          {
            subtotal: esSaldoInicial ? subtotalNeto : Number(preFactura.subtotal || 0),
            totalIGV: esSaldoInicial ? igvNeto : Number(preFactura.totalIGV || 0),
            total: montoFinal,
            montoDetraccion,
            porcentajeDetraccion,
            tipoDetraccionId: preFactura.tipoDetraccionId
          },
          tx,
          personalId
        );
      }

      // 6.2 CREAR RETENCIÓN si aplica
      if (tieneRetencion && montoRetencion > 0) {
        await crearRetencionDesdePreFactura(
          preFactura,
          {
            subtotal: esSaldoInicial ? subtotalNeto : Number(preFactura.subtotal || 0),
            totalIGV: esSaldoInicial ? igvNeto : Number(preFactura.totalIGV || 0),
            total: montoFinal,
            montoRetencion,
            porcentajeRetencion
          },
          tx,
          personalId
        );
      }

      // 6.3 CREAR PERCEPCIÓN si aplica
      if (tienePercepcion && montoPercepcion > 0) {
        await crearPercepcionDesdePreFactura(
          preFactura,
          {
            subtotal: esSaldoInicial ? subtotalNeto : Number(preFactura.subtotal || 0),
            totalIGV: esSaldoInicial ? igvNeto : Number(preFactura.totalIGV || 0),
            total: montoFinal,
            montoPercepcion,
            porcentajePercepcion
          },
          tx,
          personalId
        );
      }

      return {
        preFactura,
        cuentaPorCobrar,
        comprobanteElectronico: null, // ⭐ CAMBIO: No se genera CE
      };
    });
  } catch (err) {
    if (
      err instanceof NotFoundError ||
      err instanceof ValidationError ||
      err instanceof ConflictError
    )
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};



// Código SUNAT de unidad de medida según el símbolo de la unidad del ERP (UnidadMedida no guarda el código SUNAT).
// Cualquier símbolo no listado se factura como NIU (unidad / producto).
const UNIDAD_SUNAT_POR_SIMBOLO = { KG: "KGM", KGS: "KGM", TN: "TNE", TM: "TNE", TON: "TNE", L: "LTR", LT: "LTR", LTS: "LTR", M: "MTR", MT: "MTR" };

/**
 * Elimina los comprobantes electrónicos de una PreFactura junto con su bitácora de envíos (EnvioOSE).
 * Un comprobante ya emitido en SUNAT no se puede borrar del ERP: primero debe darse de baja.
 */
const eliminarComprobantesDePreFactura = async (tx, preFacturaId) => {
  const emitidos = await tx.comprobanteElectronico.findMany({
    where: { preFacturaId, OR: [{ aceptadoPorSunat: true }, { enlacePDF: { not: null } }] },
    select: { numeroCompleto: true },
  });
  if (emitidos.length > 0) {
    throw new ValidationError(
      `El comprobante ${emitidos.map((c) => c.numeroCompleto).join(", ")} ya fue emitido en SUNAT y no se puede eliminar desde el ERP. Anule primero el comprobante (baja) desde Comprobantes Electrónicos.`,
    );
  }
  await tx.envioOSE.deleteMany({ where: { comprobanteElectronico: { preFacturaId } } });
  return tx.comprobanteElectronico.deleteMany({ where: { preFacturaId } });
};

const redondear2 = (valor) => Math.round(valor * 100) / 100;

/**
 * Arma las líneas (DetalleComprobante) y los totales por tipo de afectación del comprobante
 * desde el detalle de la PreFactura. El precio de la PreFactura no incluye IGV: el precio unitario
 * del comprobante (con IGV) se deriva del porcentaje de IGV de la PreFactura.
 */
const construirLineasComprobante = async (tx, preFactura) => {
  const detallesPreFactura = await tx.detallePreFactura.findMany({
    where: { preFacturaId: preFactura.id },
    include: { producto: { include: { unidadMedida: true, unidadMedidaComercial: true } } },
    orderBy: { id: "asc" },
  });
  if (detallesPreFactura.length === 0) {
    throw new ValidationError(`La PreFactura ${preFactura.codigo} no tiene líneas de detalle para generar el comprobante.`);
  }

  const porcentajeIgvPreFactura = preFactura.exoneradoIgv ? 0 : Number(preFactura.porcentajeIgv ?? NaN);
  if (Number.isNaN(porcentajeIgvPreFactura)) {
    throw new ValidationError(`La PreFactura ${preFactura.codigo} no tiene porcentaje de IGV definido.`);
  }

  // Afectación de la línea; si no se guardó, la de la venta y, en último caso, la que corresponde al IGV con que se calculó la venta
  // (exonerada = 20, con IGV = 10). Nunca la del producto: la venta pudo calcularse distinto y el comprobante debe coincidir con ella.
  const codigoAfectacionPorDefecto = preFactura.exoneradoIgv ? "20" : porcentajeIgvPreFactura > 0 ? "10" : null;
  const idsAfectacion = [...new Set(detallesPreFactura.map((d) => d.tipoAfectacionIGVId || preFactura.tipoAfectacionIGVId).filter(Boolean))];
  const afectaciones = await tx.tipoAfectacionIGV.findMany({
    where: { OR: [{ id: { in: idsAfectacion } }, ...(codigoAfectacionPorDefecto ? [{ codigo: codigoAfectacionPorDefecto }] : [])] },
  });
  const afectacionPorId = new Map(afectaciones.map((a) => [String(a.id), a]));
  const afectacionPorDefecto = afectaciones.find((a) => a.codigo === codigoAfectacionPorDefecto);
  const afectacionDeLinea = (d) => afectacionPorId.get(String(d.tipoAfectacionIGVId || preFactura.tipoAfectacionIGVId)) || afectacionPorDefecto;

  const totales = { totalGravado: 0, totalExonerado: 0, totalInafecto: 0, totalGratuito: 0, totalDescuentos: 0, totalIsc: 0, totalIgv: 0, totalComprobante: 0 };

  // ANTICIPOS descontados: las líneas con precio NEGATIVO de la venta no son líneas del comprobante; se declaran a SUNAT como
  // anticipos (documento relacionado + pago anticipado + descuento global). Cada una se empareja por orden con un anticipo.
  const lineasNegativas = detallesPreFactura.filter((d) => Number(d.precioUnitario) < 0);
  const detallesNormales = detallesPreFactura.filter((d) => !(Number(d.precioUnitario) < 0));
  const anticiposAplicados = lineasNegativas.length
    ? await tx.preFactura.findMany({
        where: { preFacturaFinalAnticipoId: preFactura.id },
        include: {
          comprobantesElectronicos: {
            where: { aceptadoPorSunat: true },
            include: { tipoComprobante: true },
            orderBy: { id: "desc" },
            take: 1,
          },
        },
        orderBy: { id: "asc" },
      })
    : [];
  if (lineasNegativas.length !== anticiposAplicados.length) {
    throw new ValidationError(
      `La venta ${preFactura.codigo} tiene ${lineasNegativas.length} línea(s) negativa(s) y ${anticiposAplicados.length} anticipo(s) aplicados: deben coincidir. Revierta y vuelva a aplicar los anticipos.`,
    );
  }

  const detalles = detallesNormales.map((detalle, indice) => {
    const nombreLinea = detalle.producto?.descripcionBase || `línea ${indice + 1}`;
    if (detalle.mostrarDescripcionArmada === false && !String(detalle.observaciones || "").trim()) {
      throw new ValidationError(
        `La línea ${indice + 1} (${nombreLinea}) de la PreFactura ${preFactura.codigo} está marcada sin descripción armada y no tiene observación: el comprobante saldría sin descripción. Escriba la observación de la línea o vuelva a marcar "Mostrar descripción armada".`,
      );
    }
    const afectacion = afectacionDeLinea(detalle);
    if (!afectacion) {
      throw new ValidationError(`La línea ${indice + 1} (${nombreLinea}) de la PreFactura ${preFactura.codigo} no tiene tipo de afectación del IGV.`);
    }

    // El comprobante se emite en la unidad COMERCIAL en que se vendió (cantidadVenta, precioUnitarioVenta y unidad comercial del producto), no en
    // la de almacén. Solo si la línea no tiene datos comerciales se usa la cantidad y el precio de almacén.
    const usaComercial = detalle.cantidadVenta != null && detalle.precioUnitarioVenta != null && Boolean(detalle.producto?.unidadMedidaComercialId);
    const cantidad = usaComercial ? Number(detalle.cantidadVenta) : Number(detalle.cantidad);
    const valorUnitario = usaComercial ? Number(detalle.precioUnitarioVenta) : Number(detalle.precioUnitario || 0);
    const porcentajeIgv = afectacion.calculaIGV ? porcentajeIgvPreFactura : 0;
    const subtotal = redondear2(cantidad * valorUnitario);
    const igv = redondear2((subtotal * porcentajeIgv) / 100);

    totales.totalIgv += igv;
    totales.totalComprobante += subtotal + igv;
    // Las exportaciones se acumulan como inafectas (la cabecera no tiene una columna aparte)
    if (afectacion.categoria === "GRAVADO") totales.totalGravado += subtotal;
    else if (afectacion.categoria === "EXONERADO") totales.totalExonerado += subtotal;
    else if (afectacion.categoria === "GRATUITO") totales.totalGratuito += subtotal;
    else totales.totalInafecto += subtotal;

    // Unidad de la línea: la comercial del producto cuando se vendió en ella; si no, la de almacén
    const unidad = usaComercial ? detalle.producto.unidadMedidaComercial : detalle.producto?.unidadMedida;
    return {
      numeroLinea: indice + 1,
      productoId: detalle.productoId,
      // El código que ve el cliente en la factura es el ID del producto (no el código interno del catálogo)
      codigoProducto: detalle.producto?.id != null ? String(detalle.producto.id) : null,
      // Descripción armada del producto (la misma que se ve en la venta); solo si faltara se usa la base
      descripcion: String(detalle.producto?.descripcionArmada || "").trim() || nombreLinea,
      // Descripción complementaria escrita en la venta: queda congelada en el comprobante y viaja dentro del XML
      observaciones: String(detalle.observaciones || "").trim() || null,
      // Elección de la línea de venta (descripción armada + observación, o solo la observación): también queda congelada
      mostrarDescripcionArmada: detalle.mostrarDescripcionArmada !== false,
      unidadMedidaId: unidad?.id ?? detalle.producto?.unidadMedidaId,
      codigoUnidadSUNAT: UNIDAD_SUNAT_POR_SIMBOLO[String(unidad?.simbolo || "").toUpperCase()] || "NIU",
      // Lo que se imprime en la columna Unidad: el símbolo de la unidad comercial del producto (la que usa la venta); si no tiene, la del almacén.
      // El código de unidad que viaja al XML sigue siendo el de SUNAT (codigoUnidadSUNAT), no el símbolo.
      nombreUnidad: unidad?.simbolo || unidad?.nombre || null,
      cantidad,
      valorUnitario,
      precioUnitario: valorUnitario * (1 + porcentajeIgv / 100),
      subtotal,
      tipoAfectacionIGVId: afectacion.id,
      igv,
      porcentajeIgv,
      total: redondear2(subtotal + igv),
    };
  });

  // Líneas de ANTICIPO del comprobante (anticipo = true, montos en positivo): SUNAT rechaza (3218) una final cuyo anticipo no figura
  // aceptado, por eso cada anticipo debe tener ya su comprobante aceptado. Descuentan de la base, del IGV y del total.
  lineasNegativas.forEach((detalle, i) => {
    const anticipo = anticiposAplicados[i];
    const comprobanteAnticipo = anticipo.comprobantesElectronicos?.[0];
    const nombreAnticipo = anticipo.numeroDocumentoFinal || anticipo.numeroDocumento || anticipo.codigo;
    if (!comprobanteAnticipo) {
      throw new ValidationError(
        `El anticipo ${nombreAnticipo} aún no tiene comprobante electrónico ACEPTADO por SUNAT: emítalo y espere su aceptación antes de emitir la factura final.`,
      );
    }
    const tipoSunat = String(comprobanteAnticipo.tipoComprobante?.codigoSunat || "");
    if (!["01", "03"].includes(tipoSunat)) {
      throw new ValidationError(`El comprobante del anticipo ${nombreAnticipo} no es una factura ni una boleta.`);
    }
    const afectacion = afectacionDeLinea(detalle);
    if (!afectacion) throw new ValidationError(`La línea del anticipo ${nombreAnticipo} no tiene tipo de afectación del IGV.`);
    const porcentajeIgv = afectacion.calculaIGV ? porcentajeIgvPreFactura : 0;
    const base = redondear2(Math.abs(Number(detalle.precioUnitario)) * Number(detalle.cantidad));
    const igv = redondear2((base * porcentajeIgv) / 100);

    totales.totalIgv -= igv;
    totales.totalComprobante -= base + igv;
    if (afectacion.categoria === "GRAVADO") totales.totalGravado -= base;
    else if (afectacion.categoria === "EXONERADO") totales.totalExonerado -= base;
    else totales.totalInafecto -= base;

    const unidad = detalle.producto?.unidadMedida;
    detalles.push({
      numeroLinea: detalles.length + 1,
      productoId: detalle.productoId,
      // Serie-número y tipo (catálogo 12: 02 factura / 03 boleta emitida por anticipos) del comprobante del anticipo
      codigoProducto: comprobanteAnticipo.numeroCompleto,
      codigoProductoSunat: tipoSunat === "01" ? "02" : "03",
      descripcion: `ANTICIPO ${comprobanteAnticipo.numeroCompleto}`,
      unidadMedidaId: detalle.producto?.unidadMedidaId,
      codigoUnidadSUNAT: UNIDAD_SUNAT_POR_SIMBOLO[String(unidad?.simbolo || "").toUpperCase()] || "NIU",
      nombreUnidad: unidad?.nombre || null,
      cantidad: Number(detalle.cantidad),
      valorUnitario: base / Number(detalle.cantidad),
      precioUnitario: (base / Number(detalle.cantidad)) * (1 + porcentajeIgv / 100),
      subtotal: base,
      tipoAfectacionIGVId: afectacion.id,
      igv,
      porcentajeIgv,
      total: redondear2(base + igv),
      anticipo: true,
    });
  });

  // El comprobante es el documento que se declara a SUNAT: su total debe ser el de la venta
  const totalComprobante = redondear2(totales.totalComprobante);
  // En una nota de crédito la venta guarda el total con signo negativo (convención contable del ERP), pero el comprobante declara el importe en positivo
  const totalVenta = redondear2(Math.abs(Number(preFactura.total)));
  if (Math.abs(totalComprobante - totalVenta) > 0.1) {
    throw new ValidationError(
      `El total del comprobante (${totalComprobante.toFixed(2)}) no coincide con el total de la venta ${preFactura.codigo} (${totalVenta.toFixed(2)}). Revise el tipo de afectación del IGV de las líneas y el IGV de la venta antes de generar el comprobante.`
    );
  }

  return {
    detalles,
    totales: Object.fromEntries(Object.entries(totales).map(([clave, valor]) => [clave, redondear2(valor)])),
  };
};

/**
 * Generar Comprobante Electrónico desde PreFactura EMITIDA
 * 
 * REQUISITOS:
 * - PreFactura debe estar en estado EMITIDA (96)
 * - Debe tener CuentaPorCobrar creada
 * - NO debe tener ComprobanteElectronico previo
 * 
 * PROCESO:
 * 1. Valida estado EMITIDA
 * 2. Crea ComprobanteElectronico
 * 3. Vincula CE con CxC
 * 4. Cambia estado a COMPROBANTE GENERADO (97)
 * 
 * @param {Number} preFacturaId - ID de la PreFactura
 * @returns {Object} - ComprobanteElectronico generado
 */
const generarComprobanteElectronico = async (preFacturaId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      // ========================================
      // 1. OBTENER PREFACTURA CON RELACIONES
      // ========================================
      const preFactura = await tx.preFactura.findUnique({
        where: { id: preFacturaId },
        include: {
          // La dirección del comprobante sale de la dirección fiscal elegida en la pre-factura y, si no hay, de la fiscal activa del cliente
          cliente: { include: { direcciones: { where: { activo: true, fiscal: true }, take: 1 } } },
          dirFiscal: true,
          moneda: true,
          detalles: {
            include: {
              producto: true,
            },
          },
          empresa: true,
          serieDoc: true,
          tipoDocumento: true,
          tipoDocumentoFinal: true,  // ✅ AGREGAR ESTA LÍNEA
          cuentaPorCobrar: true,
          comprobantesElectronicos: true,
          formaPago: true,
          tipoDetraccion: true,
          // Comprobante emitido al que afecta una nota de crédito/débito
          dcmtoAfectoNCND: { include: { comprobantesElectronicos: true } },
        },
      });

      if (!preFactura) {
        throw new NotFoundError("PreFactura no encontrada");
      }

      // ========================================
      // 2. VALIDACIONES
      // ========================================

      // Validar que esté EMITIDA (estado 96)
      const estadoActual = Number(preFactura.estadoId);
      if (estadoActual !== ESTADO_PREFACTURA.EMITIDA) {
        throw new ValidationError(
          "Solo se pueden generar comprobantes desde PreFacturas EMITIDAS"
        );
      }

      // Validar que NO sea GERENCIAL
      if (preFactura.esGerencial) {
        throw new ValidationError(
          "Las PreFacturas GERENCIALES no generan Comprobantes Electrónicos SUNAT"
        );
      }

      // Validar que tenga CuentaPorCobrar (las notas de crédito no generan CxC)
      const esNotaCreditoCE = esPreFacturaNotaCredito(preFactura);
      if (!preFactura.cuentaPorCobrar && !esNotaCreditoCE) {
        throw new ValidationError(
          "La PreFactura debe tener una Cuenta por Cobrar antes de generar el Comprobante Electrónico"
        );
      }

      // Validar que NO tenga ComprobanteElectronico previo
      if (preFactura.comprobantesElectronicos && preFactura.comprobantesElectronicos.length > 0) {
        throw new ValidationError(
          "La PreFactura ya tiene un Comprobante Electrónico generado"
        );
      }

      // El usuario solo elige el tipo de documento final: la serie electrónica se deduce del tipo y el correlativo se asigna al emitir (con bloqueo de la serie)
      if (!preFactura.tipoDocumentoFinalId) {
        throw new ValidationError(
          "Seleccione el tipo de documento final (factura, boleta, nota de crédito o nota de débito) en la sección de facturación de Datos Generales antes de generar el comprobante electrónico."
        );
      }
      const codigoTipoFinal = preFactura.tipoDocumentoFinal?.codigoSunat;
      if (!["01", "03", "07", "08"].includes(codigoTipoFinal)) {
        throw new ValidationError(
          `El tipo de documento final "${preFactura.tipoDocumentoFinal?.descripcion || preFactura.tipoDocumentoFinalId}" no se emite como comprobante electrónico: solo factura, boleta, nota de crédito y nota de débito.`
        );
      }
      // SUNAT exige prefijo F para facturas y B para boletas; las notas toman el prefijo del documento que afectan
      let prefijoSerie = codigoTipoFinal === "01" ? "F" : codigoTipoFinal === "03" ? "B" : null;
      if (!prefijoSerie) {
        const serieAfectado =
          preFactura.dcmtoAfectoNCND?.comprobantesElectronicos?.[0]?.numeroSerie ||
          preFactura.dcmtoAfectoNCND?.numSerieDocFinal ||
          "";
        prefijoSerie = String(serieAfectado).trim().toUpperCase().charAt(0);
        if (!["F", "B"].includes(prefijoSerie)) {
          throw new ValidationError(
            `La ${codigoTipoFinal === "07" ? "nota de crédito" : "nota de débito"} debe indicar el documento que afecta (factura o boleta) para saber qué serie electrónica usar.`
          );
        }
      }
      // Solo se usan series marcadas como electrónicas (SerieDoc.esElectronica) de la empresa emisora: las series internas
      // (001, 002...) y las del portal SOL no se mezclan con la numeración que controla el ERP ante SUNAT
      const serieConfigurada = await tx.serieDoc.findFirst({
        where: {
          empresaId: preFactura.empresaId,
          tipoDocumentoId: preFactura.tipoDocumentoFinalId,
          activo: true,
          esElectronica: true,
          serie: { startsWith: prefijoSerie },
        },
        orderBy: { id: "asc" },
      });
      if (!serieConfigurada) {
        throw new ValidationError(
          `La empresa no tiene una serie electrónica activa del tipo "${preFactura.tipoDocumentoFinal?.descripcion}" con prefijo ${prefijoSerie}. Créela en Almacén > Series de documento con el check "Serie electrónica SUNAT".`
        );
      }
      const serieDocumentoFinal = String(serieConfigurada.serie).toUpperCase();

      // ========================================
      // 3. CREAR COMPROBANTE ELECTRÓNICO
      // ========================================
      const ahora = new Date();
      const horaEmision = ahora.toTimeString().split(" ")[0]; // HH:MM:SS

      // Al CRÉDITO la cuota vence después de la fecha de emisión (hoy): si la venta quedó con un vencimiento de hoy o anterior, se avisa
      // ANTES de crear el comprobante. Al contado el vencimiento no tiene efecto y se ajusta solo (ver fechaVencimiento más abajo).
      if (preFactura.formaPago?.esCredito && preFactura.fechaVencimiento && diaLima(preFactura.fechaVencimiento) <= diaLima(ahora)) {
        throw new ValidationError(
          `La venta es al crédito y vence el ${diaLima(preFactura.fechaVencimiento)}, que no es posterior a la fecha de emisión del comprobante (${diaLima(ahora)}). Corrija la fecha de vencimiento de la venta y vuelva a generar el comprobante.`,
        );
      }

      // DIRECCIÓN FISCAL DEL CLIENTE: queda grabada en el comprobante y en el XML firmado, y un comprobante aceptado por SUNAT no se puede
      // regenerar. Por eso se exige ANTES de emitir: la elegida en la venta o, si no hay, la dirección fiscal de la entidad. En facturas (01)
      // y para clientes con RUC es obligatoria; en boletas a consumidores sin RUC puede faltar.
      const direccionClienteFiscal = String(
        preFactura.dirFiscal?.direccionArmada ||
          preFactura.dirFiscal?.direccion ||
          preFactura.cliente.direcciones?.[0]?.direccionArmada ||
          preFactura.cliente.direcciones?.[0]?.direccion ||
          "",
      ).trim();
      // La dirección del adquirente es obligatoria solo en facturas; en boletas nunca (aunque el cliente tenga RUC). Las notas se validan
      // después contra el tipo del documento que modifican (validarComprobanteGenerado).
      const exigeDireccion = codigoTipoFinal === "01";
      if (exigeDireccion && direccionClienteFiscal.length < 5) {
        const errorDireccion = new ValidationError(
          `El cliente ${preFactura.cliente.razonSocial || preFactura.clienteId} no tiene una dirección fiscal válida: no se puede generar el comprobante. Registre su dirección fiscal en Entidades Comerciales (sección Direcciones, marcada como fiscal) y vuelva a generarlo.`,
        );
        // También viaja como lista para que la pantalla lo muestre en el diálogo de problemas del comprobante
        errorDireccion.problemas = [
          `El cliente ${preFactura.cliente.razonSocial || preFactura.clienteId} no tiene dirección fiscal: es obligatoria. Regístrela en Entidades Comerciales > Direcciones, marcada como fiscal, y vuelva a generar el comprobante.`,
        ];
        throw errorDireccion;
      }

      // Líneas del comprobante, totales por tipo de afectación y datos de notas/cuotas
      const lineasComprobante = await construirLineasComprobante(tx, preFactura);

      // Una nota de crédito/débito solo se puede emitir sobre un comprobante ya generado
      let comprobanteModificaId = null;
      if (preFactura.dcmtoAfectoNCNDId) {
        comprobanteModificaId = preFactura.dcmtoAfectoNCND?.comprobantesElectronicos?.[0]?.id || null;
        if (!comprobanteModificaId) {
          throw new ValidationError(
            `La nota afecta al documento ${preFactura.numeroDcmtoAfectoNCND || preFactura.dcmtoAfectoNCNDId}, que aún no tiene comprobante electrónico. Genere primero ese comprobante.`
          );
        }
      }

      // Guía de remisión del comprobante: número SUNAT de la guía del movimiento de salida de almacén de la venta
      const movimientoSalida = preFactura.movSalidaAlmacenId
        ? await tx.movimientoAlmacen.findUnique({ where: { id: preFactura.movSalidaAlmacenId }, select: { numGuiaSunat: true } })
        : null;
      const guiaRemisionSalida = movimientoSalida?.numGuiaSunat?.trim().toUpperCase() || null;

      const comprobanteElectronico = await tx.comprobanteElectronico.create({
        data: {
          // Origen
          preFacturaId: preFactura.id,
          // Empresa y sede
          empresaId: preFactura.empresaId,
          sedeId: preFactura.empresa.sedeId || Number(1),
          // Tipo y serie SUNAT
          tipoComprobanteId: preFactura.tipoDocumentoFinalId,
          serieDocId: serieConfigurada.id,
          numeroSerie: serieDocumentoFinal,
          numeroCorrelativo: 0, // provisional: se asigna al emitir, con bloqueo de la serie
          numeroCompleto: `${serieDocumentoFinal}-PENDIENTE`,
          // Fechas
          fechaEmision: ahora,
          horaEmision: horaEmision,
          // Al contado, un vencimiento anterior a la emisión (venta de días atrás emitida hoy) no es válido para SUNAT: vence el día de emisión
          fechaVencimiento:
            !preFactura.formaPago?.esCredito &&
            preFactura.fechaVencimiento &&
            new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(new Date(preFactura.fechaVencimiento)) <
              new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(ahora)
              ? ahora
              : preFactura.fechaVencimiento,
          // Cliente
          entidadComercialId: preFactura.clienteId,
          tipoDocumentoClienteId: preFactura.cliente.tipoDocumentoId || Number(6),
          numeroDocumentoCliente: preFactura.cliente.numeroDocumento || "",
          razonSocialCliente: preFactura.cliente.razonSocial || "",
          direccionCliente: direccionClienteFiscal || "Sin dirección",
          emailCliente: preFactura.cliente.email,
          // Referencias que se imprimen y viajan en el XML: la orden de compra es el "N° Dcmto Ref." de la venta y la guía de remisión es la
          // guía SUNAT del movimiento de salida de almacén relacionado (movSalidaAlmacenId)
          ordenCompra: preFactura.nroLiquidacionFacturacion?.trim() || null,
          guiaRemision: guiaRemisionSalida,
          // Moneda
          monedaId: preFactura.monedaId,
          tipoCambio: preFactura.tipoCambio || 1.0,
          // Totales por tipo de afectación (calculados desde las líneas)
          ...lineasComprobante.totales,
          // Condiciones de pago
          formaPagoId: preFactura.formaPagoId || Number(1),
          // Monto neto pendiente de pago (SUNAT): total menos detracción y retención. Es el que declara el XML en la forma de pago al crédito y
          // la suma de las cuotas debe ser igual a este importe (la cuota única de abajo se calcula con la misma fórmula).
          montoPendientePago: Math.round(
            (Number(preFactura.total) -
              (preFactura.aplicaDetraccion ? Number(preFactura.montoDetraccion || 0) : 0) -
              (preFactura.aplicaRetencion ? Number(preFactura.montoRetencion || 0) : 0)) * 100,
          ) / 100,
          // Detracción / retención / percepción
          sujetoDetraccion: Boolean(preFactura.aplicaDetraccion),
          codigoDetraccion: preFactura.aplicaDetraccion ? preFactura.tipoDetraccion?.codigo || null : null,
          porcentajeDetraccion: preFactura.aplicaDetraccion ? preFactura.porcentajeDetraccion : null,
          montoDetraccion: preFactura.aplicaDetraccion ? preFactura.montoDetraccion : null,
          sujetoRetencion: Boolean(preFactura.aplicaRetencion),
          porcentajeRetencion: preFactura.aplicaRetencion ? preFactura.porcentajeRetencion : null,
          montoRetencion: preFactura.aplicaRetencion ? preFactura.montoRetencion : null,
          sujetoPercepcion: Boolean(preFactura.aplicaPercepcion),
          porcentajePercepcion: preFactura.aplicaPercepcion ? preFactura.porcentajePercepcion : null,
          montoPercepcion: preFactura.aplicaPercepcion ? preFactura.montoPercepcion : null,
          // NC/ND
          motivoNotaCreditoDebitoId: preFactura.motivoNotaCreditoDebitoId,
          comprobanteModificaId,
          // Estados
          estadoOSEId: Number(50), // PENDIENTE
          estadoSUNATId: Number(60), // ACTIVO
          // Observaciones
          observaciones: `Comprobante generado desde PreFactura ${preFactura.codigo}`,
        },
      });

      // Detalle (líneas) del comprobante: es lo que se envía al proveedor de facturación electrónica
      for (const linea of lineasComprobante.detalles) {
        await tx.detalleComprobante.create({
          data: { ...linea, comprobanteElectronicoId: comprobanteElectronico.id },
        });
      }

      // Una única cuota por el saldo a pagar (neto de detracción y retención) cuando la venta es al crédito
      if (preFactura.formaPago?.esCredito) {
        const fechaVencimientoCuota =
          preFactura.fechaVencimiento ||
          new Date(ahora.getTime() + Number(preFactura.formaPago.diasCredito || 0) * 86400000);
        const montoCuota =
          Number(preFactura.total) -
          (preFactura.aplicaDetraccion ? Number(preFactura.montoDetraccion || 0) : 0) -
          (preFactura.aplicaRetencion ? Number(preFactura.montoRetencion || 0) : 0);
        await tx.cuotaPagoComprobante.create({
          data: {
            comprobanteElectronicoId: comprobanteElectronico.id,
            numeroCuota: 1,
            fechaVencimiento: fechaVencimientoCuota,
            montoCuota: Math.round(montoCuota * 100) / 100,
          },
        });
      }

      // ========================================
      // 4. VINCULAR CE CON CXC
      // ========================================
      if (preFactura.cuentaPorCobrar) {
        await tx.cuentaPorCobrar.update({
          where: { id: preFactura.cuentaPorCobrar.id },
          data: {
            comprobanteElectronicoId: comprobanteElectronico.id,
          },
        });
      }

      // ========================================
      // 5. ACTUALIZAR PREFACTURA A COMPROBANTE GENERADO (97)
      // ========================================
      await tx.preFactura.update({
        where: { id: preFactura.id },
        data: {
          estadoId: ESTADO_PREFACTURA.COMPROBANTE_ELECTRONICO_GENERADO,
        },
      });

      // Validación completa contra SUNAT antes de confirmar: si falla, se revierte todo y el usuario recibe la lista de problemas
      await validarComprobanteGenerado(tx, comprobanteElectronico.id);

      return comprobanteElectronico;
    });
  } catch (err) {
    if (
      err instanceof NotFoundError ||
      err instanceof ValidationError ||
      err instanceof ConflictError
    )
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};



/**
 * Facturar PreFactura Negra (Gerencial) - Caso 1: 100% Negro
 * Genera CuentaPorCobrar sin comprobante electrónico
 */
const facturarPreFacturaNegra = async (preFacturaId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      // 1. Obtener PreFactura con todas las relaciones necesarias
      const preFactura = await tx.preFactura.findUnique({
        where: { id: preFacturaId },
        include: {
          cliente: true,
          moneda: true,
          detalles: {
            include: {
              producto: true, // Necesario para analizar detracción
            },
          },
          empresa: true,
          periodoContable: true, // ✅ AGREGADO: Necesario para heredar periodo
          tipoDocumento: true, // ✅ AGREGADO: Necesario para detectar SI-CXC
          tipoDocumentoFinal: true,  // ✅ AGREGAR ESTA LÍNEA
        },
      });

      if (!preFactura) {
        throw new NotFoundError("PreFactura no encontrada");
      }

      // Validar que esté APROBADA (estado 46) o EMITIDA (estado 96) para regenerar
      const estadoActual = Number(preFactura.estadoId);
      if (estadoActual !== ESTADO_PREFACTURA.APROBADA && estadoActual !== ESTADO_PREFACTURA.EMITIDA) {
        throw new ValidationError(
          "Solo se pueden facturar PreFacturas APROBADAS o EMITIDAS",
        );
      }

      // Validar que sea GERENCIAL
      if (!preFactura.esGerencial) {
        throw new ValidationError(
          "Solo se pueden facturar como NEGRA las PreFacturas GERENCIALES",
        );
      }

      // Validar que fechaDocumento y fechaVencimiento existan
      if (!preFactura.fechaDocumento) {
        throw new ValidationError('La fecha de documento es obligatoria para facturar');
      }
      if (!preFactura.fechaVencimiento) {
        throw new ValidationError('La fecha de vencimiento es obligatoria para facturar');
      }

      // 2. Buscar estado PENDIENTE DE PAGO para CxC (ID 100)
      const estadoPendiente = await tx.estadoMultiFuncion.findFirst({
        where: {
          tipoProvieneDeId: Number(24), // Tipo Proviene: CUENTAS POR COBRAR
          descripcion: { contains: "PENDIENTE", mode: "insensitive" },
        },
      });

      if (!estadoPendiente) {
        throw new ValidationError(
          "No se encontró el estado PENDIENTE para CuentaPorCobrar",
        );
      }

      // ⭐ NOTA DE CRÉDITO: no genera CxC (ni se regenera si está aplicada); un documento con NC aplicada tampoco se regenera
      const esNotaCredito = esPreFacturaNotaCredito(preFactura);
      await validarRegeneracionConCanjeNC(tx, preFactura, esNotaCredito);
      if (esNotaCredito) {
        return await emitirNotaCreditoSinCxC(tx, preFactura, ESTADO_PREFACTURA.FACTURADA, false);
      }

      // ⭐ REGENERACIÓN: Eliminar CXC existente si ya fue generada
      if (estadoActual === ESTADO_PREFACTURA.EMITIDA) {
        await tx.cuentaPorCobrar.deleteMany({
          where: { preFacturaId: preFacturaId },
        });
      }

      // ⭐ NUEVO: Detectar si es Saldo Inicial (tipo SI-CXC o SI-CXP)
      const esSaldoInicial =
        preFactura.tipoDocumento?.codigo?.startsWith("SI-");

      // ⭐ CALCULAR MONTO NETO (restar pagos previos SI)
      const pagosPreviosSI = Number(preFactura.pagosPreviosSI) || 0;
      const subtotalNeto = Number(preFactura.subtotal) - pagosPreviosSI;
      const porcentajeIGV = Number(preFactura.porcentajeIgv) || 0;
      const igvNeto = preFactura.esExoneradoAlIGV
        ? 0
        : subtotalNeto * (porcentajeIGV / 100);
      const totalNeto = subtotalNeto + igvNeto;

      // Usar totalNeto en lugar de preFactura.total para Saldos Iniciales
      const montoFinal = esSaldoInicial ? totalNeto : Number(preFactura.total);

      // 3. ANALIZAR DETRACCIÓN, RETENCIÓN Y PERCEPCIÓN (REGLAS SUNAT)

      // 3.1 Analizar DETRACCIÓN (basado en productos y monto mínimo)
      let tieneDetraccion = false;
      let porcentajeDetraccion = null;
      let montoDetraccion = 0;

      // Verificar si alguna LÍNEA tiene detracción elegida (tipo y porcentaje de la línea; el producto solo la sugiere)
      for (const detalle of preFactura.detalles) {
        if (detalle.tipoDetraccionId && Number(detalle.porcentajeDetraccion) > 0) {
          tieneDetraccion = true;
          // Con varias líneas se toma el mayor porcentaje, igual que el cálculo de totales
          porcentajeDetraccion = Math.max(Number(porcentajeDetraccion || 0), Number(detalle.porcentajeDetraccion));
        }
      }

      // Calcular monto de detracción si aplica Y monto >= montoMinimoDetraccion
      const montoMinimoDetraccion =
        Number(preFactura.empresa.montoMinimoDetraccion) || 700; // Default S/ 700

      if (
        tieneDetraccion &&
        porcentajeDetraccion &&
        montoFinal >= montoMinimoDetraccion
      ) {
        montoDetraccion = montoFinal * (porcentajeDetraccion / 100);
      } else if (tieneDetraccion && montoFinal < montoMinimoDetraccion) {
        // Si el monto es menor al mínimo configurado, no aplica detracción
        tieneDetraccion = false;
        porcentajeDetraccion = null;
      }

      // 3.2 Analizar RETENCIÓN (basado en cliente) - SOLO SI NO HAY DETRACCIÓN
      // REGLA: Detracción + Retención = Solo Detracción (prioridad)
      let tieneRetencion = false;
      let montoRetencion = 0;

      if (!tieneDetraccion) {
        // Solo aplica retención si NO hay detracción
        if (preFactura.cliente.esAgenteRetencion) {
          tieneRetencion = true;
          const porcentajeRetencion = 3; // Retención estándar 3% del IGV
          // Calcular sobre el IGV (no sobre el total)
          const montoIGV = Number(preFactura.totalIGV) || 0;
          montoRetencion = montoIGV * (porcentajeRetencion / 100);
        }
      }

      // 3.3 Analizar PERCEPCIÓN (basado en cliente y empresa) - INDEPENDIENTE
      // REGLA: Percepción puede coexistir con Detracción o Retención
      let tienePercepcion = false;
      let porcentajePercepcion = null;
      let montoPercepcion = 0;

      // Si el cliente está sujeto a percepción y la empresa es agente de percepción
      if (
        preFactura.cliente.sujetoPercepcion &&
        preFactura.empresa.soyAgentePercepcion
      ) {
        tienePercepcion = true;
        porcentajePercepcion = 2; // Percepción estándar 2%
        montoPercepcion = montoFinal * (porcentajePercepcion / 100);
      }

      // 4. Crear o Actualizar CuentaPorCobrar NEGRA (Gerencial)
      // Verificar si ya existe CxC para esta PreFactura (regeneración)
      const cxcExistente = await tx.cuentaPorCobrar.findUnique({
        where: { preFacturaId: preFactura.id },
        include: { pagos: true },
      });

      // Calcular montos considerando pagos existentes
      let montoPagado = 0;
      let saldoPendiente = montoFinal;

      if (cxcExistente && cxcExistente.pagos && cxcExistente.pagos.length > 0) {
        // Recalcular monto pagado desde los pagos registrados
        montoPagado = cxcExistente.pagos.reduce(
          (sum, pago) => sum + Number(pago.montoPagado),
          0,
        );
        saldoPendiente = montoFinal - montoPagado;
      }

      // Preparar datos de la CxC
      const dataCxC = {
        // ORIGEN DEL DOCUMENTO
        preFacturaId: preFactura.id,
        empresaId: preFactura.empresaId,
        clienteId: preFactura.clienteId,

        // DOCUMENTO
        numeroPreFactura: `${preFactura.tipoDocumentoFinal?.codigo || ''} - ${preFactura.numeroDocumentoFinal || ''}`,
        fechaEmision: preFactura.fechaFacturacion || preFactura.fechaDocumento || new Date(),
        fechaVencimiento: preFactura.fechaVencimiento || new Date(),

        // MONTOS ALMACENADOS (recalculados si hay pagos)
        montoTotal: montoFinal,
        montoPagado: montoPagado,
        saldoPendiente: saldoPendiente,

        // DETRACCIÓN SPOT (SUNAT PERÚ) - TOTALES
        tieneDetraccion,
        montoDetraccionTotal: montoDetraccion,
        porcentajeDetraccion,

        // RETENCIÓN (SUNAT PERÚ) - TOTALES
        tieneRetencion,
        montoRetencionTotal: montoRetencion,
        porcentajeRetencion: tieneRetencion ? 3 : null,

        // PERCEPCIÓN (SUNAT PERÚ) - TOTALES
        tienePercepcion,
        montoPercepcionTotal: montoPercepcion,
        porcentajePercepcion,

        // FLAGS ESPECIALES
        esSaldoInicial: esSaldoInicial,
        esGerencial: true, // NEGRA (Gerencial/No SUNAT)
        comprobanteElectronicoId: null,

        // MONEDA Y TIPO DE VENTA
        monedaId: preFactura.monedaId,
        esContado: preFactura.esContado || false,
        estadoId: estadoPendiente.id,
        observaciones: esSaldoInicial
          ? `Saldo Inicial CxC Gerencial - ${preFactura.cliente.razonSocial}`
          : `CxC Negra generada desde PreFactura ${preFactura.codigo}`,

        // ✅ INTEGRACIÓN CONTABLE - HEREDADO DE PREFACTURA
        fechaContable: preFactura.fechaContable,
        periodoContableId: preFactura.periodoContableId,
        // AUDITORÍA
        creadoPor: preFactura.creadoPor,
        actualizadoPor: preFactura.actualizadoPor,
      };

      let cuentaPorCobrar;
      if (cxcExistente) {
        // REGENERAR: Actualizar CxC existente preservando pagos
        cuentaPorCobrar = await tx.cuentaPorCobrar.update({
          where: { id: cxcExistente.id },
          data: dataCxC,
        });
      } else {
        // CREAR: Nueva CxC
        cuentaPorCobrar = await tx.cuentaPorCobrar.create({
          data: dataCxC,
        });
      }

      // 5. Actualizar PreFactura a FACTURADA (estado 95)
      const dataUpdateNegra = {
        facturado: true,
        estadoId: ESTADO_PREFACTURA.FACTURADA,
      };

      // Solo asignar fechaFacturacion si NO existe (primera facturación)
      if (!preFactura.fechaFacturacion) {
        dataUpdateNegra.fechaFacturacion = preFactura.fechaDocumento;
      }

      await tx.preFactura.update({
        where: { id: preFactura.id },
        data: dataUpdateNegra,
      });

      return {
        preFactura,
        cuentaPorCobrar,
      };
    });
  } catch (err) {
    if (
      err instanceof NotFoundError ||
      err instanceof ValidationError ||
      err instanceof ConflictError
    )
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};
// ════════════════════════════════════════════════════════════
// NOTAS DE CRÉDITO: SIN CxC + CANJE (APLICACIÓN) AL DOCUMENTO AFECTO
// ════════════════════════════════════════════════════════════
// Una NC NO genera cuenta por cobrar ni documentos de detracción/retención/percepción.
// Se "aplica" al documento afecto como un pago con medio CANJE-NC (sin movimiento de caja):
// baja su saldo y se regeneran sus documentos de detracción/retención/percepción sobre el
// nuevo total. Solo una NC por documento y solo si el documento no tiene ningún pago.

const MEDIO_PAGO_CANJE_NC = 10; // MedioPago "CANJE-NC" (CANJE POR NC)
const redondear2NC = (valor) => Math.round(Number(valor) * 100) / 100;

// Una NC no genera CxC, así que puede quedarse en APROBADA: basta con que esté aprobada o emitida
const ESTADOS_NC_APLICABLES = [
  ESTADO_PREFACTURA.APROBADA,
  ESTADO_PREFACTURA.FACTURADA,
  ESTADO_PREFACTURA.EMITIDA,
  ESTADO_PREFACTURA.COMPROBANTE_ELECTRONICO_GENERADO,
  ESTADO_PREFACTURA.VALIDADO_SUNAT,
];
const NOMBRES_ESTADO_NC = {
  [ESTADO_PREFACTURA.PENDIENTE]: "PENDIENTE",
  [ESTADO_PREFACTURA.ANULADA]: "ANULADA",
  [ESTADO_PREFACTURA.PARTICIONADA]: "PARTICIONADA",
  [ESTADO_PREFACTURA.NO_VALIDADO_SUNAT]: "NO VALIDADA POR SUNAT",
};

/** Motivo por el que el estado de la NC no permite aplicarla (null si lo permite). */
const motivoEstadoNoAplicable = (estadoId) =>
  ESTADOS_NC_APLICABLES.includes(Number(estadoId))
    ? null
    : `La nota de crédito está ${NOMBRES_ESTADO_NC[Number(estadoId)] || `en estado ${Number(estadoId)}`}. Debe estar aprobada o emitida para poder aplicarse.`;

const esPreFacturaNotaCredito = (preFactura) =>
  Number(preFactura.tipoDocumentoFinalId || preFactura.tipoDocumentoId) === Number(TIPO_DOC_ID.NOTA_CREDITO);

/**
 * Una NC aplicada fija los montos del documento afecto: ni la NC ni su documento afecto se regeneran
 * mientras la aplicación exista (hay que revertirla primero).
 */
const validarRegeneracionConCanjeNC = async (tx, preFactura, esNotaCredito) => {
  if (esNotaCredito) {
    const aplicada = await tx.pagoCuentaPorCobrar.findUnique({
      where: { notaCreditoPreFacturaId: preFactura.id },
      select: { id: true },
    });
    if (aplicada) {
      throw new ValidationError(
        "La nota de crédito ya está aplicada a su documento afecto. Revierta la aplicación antes de regenerarla.",
      );
    }
    return;
  }
  const canje = await tx.pagoCuentaPorCobrar.findFirst({
    where: { cuentaPorCobrar: { preFacturaId: preFactura.id }, notaCreditoPreFacturaId: { not: null } },
    select: { id: true },
  });
  if (canje) {
    throw new ValidationError(
      "El documento tiene una nota de crédito aplicada. Revierta la aplicación antes de regenerarlo.",
    );
  }
};

/**
 * Emite/regenera una NC SIN cuenta por cobrar. Si la NC tenía una CxC de la lógica anterior
 * y no tiene pagos, se elimina (una sola verdad: la NC nunca tiene CxC).
 */
const emitirNotaCreditoSinCxC = async (tx, preFactura, estadoDestino, eliminarComprobante) => {
  const cxcExistente = await tx.cuentaPorCobrar.findUnique({
    where: { preFacturaId: preFactura.id },
    include: { _count: { select: { pagos: true } } },
  });
  if (cxcExistente) {
    if (cxcExistente._count.pagos > 0) {
      throw new ValidationError(
        "La nota de crédito tiene una cuenta por cobrar con pagos registrados. Revise y elimine esos pagos antes de regenerarla.",
      );
    }
    await tx.cuentaPorCobrar.delete({ where: { id: cxcExistente.id } });
  }

  if (eliminarComprobante) {
    await eliminarComprobantesDePreFactura(tx, preFactura.id);
  }

  const data = { facturado: true, estadoId: estadoDestino };
  if (!preFactura.fechaFacturacion) {
    data.fechaFacturacion = preFactura.fechaDocumento;
  }
  await tx.preFactura.update({ where: { id: preFactura.id }, data });

  return { preFactura, cuentaPorCobrar: null, comprobanteElectronico: null };
};

/** Una NC aplicada no se anula, elimina ni reactiva: primero hay que revertir su aplicación. */
const validarNotaCreditoNoAplicada = async (db, preFacturaId) => {
  const aplicada = await db.pagoCuentaPorCobrar.findUnique({
    where: { notaCreditoPreFacturaId: preFacturaId },
    select: { id: true },
  });
  if (aplicada) {
    throw new ValidationError(
      "La nota de crédito está aplicada a su documento afecto. Revierta la aplicación antes de anularla, eliminarla o reactivarla.",
    );
  }
  // Si la nota reingresó mercadería al almacén, ese ingreso se revierte antes: si no, el stock quedaría corregido por una nota que ya no existe.
  const ingreso = await db.movimientoAlmacen.findFirst({
    where: { pedidoVentaId: preFacturaId, conceptoMovAlmacen: { tipoMovimientoId: 2 } },
    select: { numeroDocumento: true },
  });
  if (ingreso) {
    throw new ValidationError(
      `La nota de crédito reingresó mercadería al almacén (${ingreso.numeroDocumento}). Revierta primero su movimiento de almacén en el panel "Almacén de la nota de crédito" antes de anularla, eliminarla o reactivarla.`,
    );
  }
};

/** Detracción, retención o percepción del documento ya pagadas: no se puede aplicar ni revertir la NC. */
const validarImpuestosSinPagos = async (tx, preFacturaId) => {
  const [detraccion, retencion, percepcion] = await Promise.all([
    tx.detraccion.findUnique({ where: { preFacturaId }, select: { importePagado: true } }),
    tx.retencion.findUnique({ where: { preFacturaId }, select: { importePagado: true } }),
    tx.percepcion.findUnique({ where: { preFacturaId }, select: { importePagado: true } }),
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
 * afecto con los impuestos recalculados. Usa las mismas funciones de la facturación normal.
 */
const regenerarImpuestosDocumentoAfecto = async (tx, afecto, impuestos, personalId) => {
  const base = {
    subtotal: Number(impuestos.subtotal || 0),
    totalIGV: Number(impuestos.totalIGV || 0),
    total: Number(impuestos.total || 0),
  };

  if (impuestos.aplicaDetraccion && Number(impuestos.montoDetraccion) > 0) {
    await crearDetraccionDesdePreFactura(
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
    await tx.detraccion.deleteMany({ where: { preFacturaId: afecto.id } });
  }

  if (impuestos.aplicaRetencion && Number(impuestos.montoRetencion) > 0) {
    await crearRetencionDesdePreFactura(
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
    await tx.retencion.deleteMany({ where: { preFacturaId: afecto.id } });
  }

  if (impuestos.aplicaPercepcion && Number(impuestos.montoPercepcion) > 0) {
    await crearPercepcionDesdePreFactura(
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
    await tx.percepcion.deleteMany({ where: { preFacturaId: afecto.id } });
  }
};

/** Datos de impuestos de la CxC a partir de los impuestos recalculados. */
const datosImpuestosCxC = (impuestos) => ({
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
  cliente: true,
  moneda: true,
  empresa: true,
  tipoDocumento: true,
  tipoDocumentoFinal: true,
  serieDoc: true,
  detalles: { include: { producto: { include: { unidadMedida: true } } } },
  cuentaPorCobrar: { include: { pagos: true } },
};

const obtenerPersonalId = async (tx, usuarioId) => {
  if (!usuarioId) return null;
  const usuario = await tx.usuario.findUnique({ where: { id: usuarioId }, select: { personalId: true } });
  return usuario?.personalId || null;
};

/**
 * Aplica una NC a su documento afecto (canje): crea el pago CANJE-NC, baja el saldo y regenera la
 * detracción/retención/percepción sobre el nuevo total.
 * @param {Number} notaCreditoId - ID de la PreFactura que es Nota de Crédito
 * @param {Number} usuarioId - Usuario que ejecuta
 */
const aplicarNotaCredito = async (notaCreditoId, usuarioId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const nc = await tx.preFactura.findUnique({
        where: { id: notaCreditoId },
        include: { pagoCanjeNC: true },
      });
      if (!nc) throw new NotFoundError("Nota de crédito no encontrada");
      if (!esPreFacturaNotaCredito(nc)) {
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

      const afecto = await tx.preFactura.findUnique({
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
      if (Number(afecto.clienteId) !== Number(nc.clienteId)) {
        throw new ValidationError("La nota de crédito y el documento afecto deben ser del mismo cliente");
      }
      if (Number(afecto.monedaId) !== Number(nc.monedaId)) {
        throw new ValidationError("La nota de crédito y el documento afecto deben estar en la misma moneda");
      }
      if (Boolean(afecto.esGerencial) !== Boolean(nc.esGerencial)) {
        throw new ValidationError("La nota de crédito y el documento afecto deben ser del mismo tipo (fiscal o gerencial)");
      }

      const cxc = afecto.cuentaPorCobrar;
      if (!cxc) {
        throw new ValidationError("El documento afecto no tiene cuenta por cobrar (debe estar emitido)");
      }
      if ([ESTADO_CUENTA_POR_COBRAR.ANULADO, ESTADO_CUENTA_POR_COBRAR.CANJEADO].includes(Number(cxc.estadoId))) {
        throw new ValidationError("La cuenta por cobrar del documento afecto está anulada o canjeada");
      }
      if ((cxc.pagos && cxc.pagos.length > 0) || Number(cxc.montoPagado) > 0) {
        throw new ValidationError(
          "El documento afecto ya tiene pagos registrados: solo se puede aplicar una nota de crédito a un documento sin ningún pago",
        );
      }

      const totalNC = redondear2NC(Math.abs(Number(nc.total)));
      const montoTotalCxC = redondear2NC(cxc.montoTotal);
      if (!(totalNC > 0)) {
        throw new ValidationError("La nota de crédito no tiene un total válido");
      }
      if (totalNC > montoTotalCxC) {
        throw new ValidationError(
          `La nota de crédito (${totalNC}) supera el total del documento afecto (${montoTotalCxC})`,
        );
      }

      await validarImpuestosSinPagos(tx, afecto.id);

      const medioPago = await tx.medioPago.findUnique({ where: { id: MEDIO_PAGO_CANJE_NC } });
      if (!medioPago) {
        throw new ValidationError("No se encontró el medio de pago CANJE-NC (id 10)");
      }

      const personalId = await obtenerPersonalId(tx, usuarioId);
      const fechaCanje = nc.fechaFacturacion || nc.fechaDocumento;
      const numeroNC = nc.numeroDocumentoFinal || nc.numeroDocumento || String(nc.id);
      const numeroAfecto = afecto.numeroDocumentoFinal || afecto.numeroDocumento || String(afecto.id);

      // 1. Pago CANJE-NC en la CxC del documento afecto (sin movimiento de caja)
      await tx.pagoCuentaPorCobrar.create({
        data: {
          cuentaPorCobrarId: cxc.id,
          empresaId: cxc.empresaId,
          fechaPago: fechaCanje,
          montoPagado: 0,
          monedaPagoId: cxc.monedaId,
          tipoCambio: Number(nc.tipoCambio || 1),
          montoAplicadoDeuda: totalNC,
          monedaDeudaId: cxc.monedaId,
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
          notaCreditoPreFacturaId: nc.id,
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
        datosImpuestos = datosImpuestosCxC(impuestos);
      }

      // 3. Saldo y estado de la CxC del documento afecto
      const saldoPendiente = redondear2NC(montoTotalCxC - totalNC);
      const estadoId = saldoPendiente <= 0 ? ESTADO_CUENTA_POR_COBRAR.PAGADO : ESTADO_CUENTA_POR_COBRAR.PAGO_PARCIAL;
      await tx.cuentaPorCobrar.update({
        where: { id: cxc.id },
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
    if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
    if (err.code && err.code.startsWith("P")) throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Revierte la aplicación de una NC: elimina el pago CANJE-NC, restituye el saldo de la CxC y
 * regenera la detracción/retención/percepción con el total original del documento afecto.
 * Solo si el documento afecto no tiene otros pagos.
 */
const revertirNotaCredito = async (notaCreditoId, usuarioId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const nc = await tx.preFactura.findUnique({
        where: { id: notaCreditoId },
        include: { pagoCanjeNC: { include: { cuentaPorCobrar: { include: { pagos: true } } } } },
      });
      if (!nc) throw new NotFoundError("Nota de crédito no encontrada");
      if (!nc.pagoCanjeNC) {
        throw new ValidationError("La nota de crédito no está aplicada");
      }

      const pago = nc.pagoCanjeNC;
      const cxc = pago.cuentaPorCobrar;
      if (cxc.pagos.length !== 1) {
        throw new ValidationError(
          "El documento afecto tiene otros pagos registrados: no se puede revertir la aplicación de la nota de crédito",
        );
      }

      await validarImpuestosSinPagos(tx, cxc.preFacturaId);

      const afecto = await tx.preFactura.findUnique({
        where: { id: cxc.preFacturaId },
        include: includeDocumentoAfectoNC,
      });
      if (!afecto) throw new NotFoundError("Documento afecto no encontrado");

      const personalId = await obtenerPersonalId(tx, usuarioId);

      // 1. Eliminar el pago CANJE-NC
      await tx.pagoCuentaPorCobrar.delete({ where: { id: pago.id } });

      // 2. Detracción / retención / percepción con el total original (los gerenciales no las generan)
      let datosImpuestos = {};
      if (!afecto.esGerencial) {
        const impuestos = await calcularTotalesEImpuestos(afecto.id, tx, 0);
        await regenerarImpuestosDocumentoAfecto(tx, afecto, impuestos, personalId);
        datosImpuestos = datosImpuestosCxC(impuestos);
      }

      // 3. Saldo y estado original de la CxC
      const saldoPendiente = redondear2NC(cxc.montoTotal);
      const vencida = cxc.fechaVencimiento && new Date(cxc.fechaVencimiento) < new Date();
      const estadoId = vencida ? ESTADO_CUENTA_POR_COBRAR.VENCIDO : ESTADO_CUENTA_POR_COBRAR.PENDIENTE;
      await tx.cuentaPorCobrar.update({
        where: { id: cxc.id },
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
    if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
    if (err.code && err.code.startsWith("P")) throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Estado de aplicación de una NC (para el botón del formulario): si está aplicada y sus datos.
 */
const obtenerEstadoAplicacionNotaCredito = async (notaCreditoId) => {
  const nc = await prisma.preFactura.findUnique({
    where: { id: notaCreditoId },
    include: { pagoCanjeNC: { select: { id: true, fechaPago: true, montoAplicadoDeuda: true, cuentaPorCobrarId: true } } },
  });
  if (!nc) throw new NotFoundError("Nota de crédito no encontrada");

  let documentoAfecto = null;
  if (nc.dcmtoAfectoNCNDId) {
    const afecto = await prisma.preFactura.findUnique({
      where: { id: nc.dcmtoAfectoNCNDId },
      select: {
        id: true,
        numeroDocumentoFinal: true,
        numeroDocumento: true,
        total: true,
        cuentaPorCobrar: { select: { saldoPendiente: true, montoTotal: true, montoPagado: true } },
      },
    });
    if (afecto) {
      documentoAfecto = {
        id: afecto.id,
        numero: afecto.numeroDocumentoFinal || afecto.numeroDocumento,
        total: Number(afecto.cuentaPorCobrar?.montoTotal ?? afecto.total),
        saldoPendiente: afecto.cuentaPorCobrar ? Number(afecto.cuentaPorCobrar.saldoPendiente) : null,
        tieneCuenta: Boolean(afecto.cuentaPorCobrar),
      };
    }
  }

  return {
    esNotaCredito: esPreFacturaNotaCredito(nc),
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
 * Anular una PreFactura
 * Si tiene movimiento de almacén asociado, lo elimina
 */
const anular = async (id) => {
  return await prisma.$transaction(async (tx) => {
    try {
      // 1. Obtener la PreFactura
      const preFactura = await tx.preFactura.findUnique({
        where: { id },
        include: { detalles: true },
      });

      if (!preFactura) throw new NotFoundError("PreFactura no encontrada");

      await validarNotaCreditoNoAplicada(tx, id);

      // Verificar si ya está anulada (estadoId 40 = ANULADO)
      if (Number(preFactura.estadoId) === 40) {
        throw new ValidationError("La PreFactura ya está anulada");
      }

      // 2. Si tiene movimientos de almacén (uno por almacén despachado), eliminarlos todos
      await eliminarMovimientosSalidaPreFactura(tx, preFactura);

      // 3. Actualizar PreFactura a estado ANULADO
      const anulada = await tx.preFactura.update({
        where: { id },
        data: {
          estadoId: Number(40), // ANULADO
          movSalidaAlmacenId: null,
          fechaActualizacion: new Date(),
        },
        include: {
          empresa: true,
          cliente: true,
          tipoDocumento: true,
          moneda: true,
          detalles: {
            include: {
              producto: true,
            },
          },
        },
      });

      return anulada;
    } catch (err) {
      if (
        err instanceof NotFoundError ||
        err instanceof ValidationError ||
        err instanceof ConflictError
      )
        throw err;
      if (err.code && err.code.startsWith("P"))
        throw new DatabaseError("Error de base de datos", err.message);
      throw err;
    }
  });
};


/**
 * Reactiva un documento de PreFactura (cambia estado a PENDIENTE)
 * 
 * PROCESO COMPLETO:
 * 1. Valida que se puede reactivar (sin CxC con pagos, sin comprobante, no particionada)
 * 2. Captura combinaciones afectadas (si tiene movimiento de almacén)
 * 3. Elimina kardex del movimiento
 * 4. Recalcula saldos de productos afectados
 * 5. Cambia estado a PENDIENTE
 * 
 * RESULTADO:
 * - Documento editable (estado PENDIENTE)
 * - Kardex eliminado
 * - Saldos correctos (como si el movimiento nunca existió)
 * - Usuario puede modificar cantidades, productos, etc.
 * - Al aprobar, se regenerará kardex con datos corregidos
 * 
 * RESTRICCIONES:
 * - NO se puede reactivar si tiene CuentaPorCobrar con pagos
 * - NO se puede reactivar si tiene ComprobanteElectronico
 * - NO se puede reactivar si está particionada
 * 
 * @param {Number} id - ID de la PreFactura
 * @param {Number} usuarioId - ID del usuario que reactiva
 * @returns {Object} - PreFactura reactivada con estadísticas
 */
const reactivarDocumentoPreFactura = async (id, usuarioId) => {
  try {
    // Obtener la PreFactura con todas las relaciones necesarias
    const preFactura = await prisma.preFactura.findUnique({
      where: { id },
      include: {
        detalles: true,
        cuentaPorCobrar: {
          include: {
            pagos: true,
          },
        },
        comprobantesElectronicos: true,
        movSalidaAlmacen: true,
      },
    });

    if (!preFactura) {
      throw new NotFoundError('PreFactura no encontrada');
    }

    await validarNotaCreditoNoAplicada(prisma, id);

    // ========================================
    // VALIDACIONES CRÍTICAS
    // ========================================

    // 1. Validar que el estado sea APROBADO, FACTURADO o EMITIDO
    const estadoActual = Number(preFactura.estadoId);
    if (estadoActual <= ESTADO_PREFACTURA.PENDIENTE) {
      throw new ValidationError(
        'Solo se pueden reactivar PreFacturas APROBADAS, FACTURADAS o EMITIDAS'
      );
    }

    // 2. Validar que NO esté anulada
    if (estadoActual === ESTADO_PREFACTURA.ANULADA) {
      throw new ValidationError(
        'No se puede reactivar una PreFactura ANULADA'
      );
    }

    // 3. Validar que NO esté particionada
    if (preFactura.esParticionada) {
      throw new ValidationError(
        'No se puede reactivar una PreFactura que fue particionada. ' +
        'La PreFactura original ya no es válida.'
      );
    }

    // 3. Validar que NO esté particionada
    if (preFactura.esParticionada) {
      throw new ValidationError(
        'No se puede reactivar una PreFactura que fue particionada. ' +
        'La PreFactura original ya no es válida.'
      );
    }

    // 4. Validar que NO tenga CuentaPorCobrar con pagos  // ⬅️ AHORA SERÁ #4 (antes era #5)
    if (preFactura.cuentaPorCobrar) {
      const cxc = preFactura.cuentaPorCobrar;

      if (cxc.pagos && cxc.pagos.length > 0) {
        throw new ValidationError(
          'No se puede reactivar una PreFactura que tiene Cuenta por Cobrar con pagos registrados. ' +
          `La CxC tiene ${cxc.pagos.length} pago(s) por un total de ${cxc.montoPagado}.`
        );
      }
    }

    // 5. Validar que NO tenga CuentaPorCobrar con pagos
    if (preFactura.cuentaPorCobrar) {
      const cxc = preFactura.cuentaPorCobrar;

      if (cxc.pagos && cxc.pagos.length > 0) {
        throw new ValidationError(
          'No se puede reactivar una PreFactura que tiene Cuenta por Cobrar con pagos registrados. ' +
          `La CxC tiene ${cxc.pagos.length} pago(s) por un total de ${cxc.montoPagado}.`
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

      // ========================================
      // PASO 1: SI TIENE MOVIMIENTO DE ALMACÉN - ELIMINARLO COMPLETAMENTE
      // ========================================
      let movimientosEliminados = [];
      let detallesMovimientoEliminados = 0;

      // 1.1 Buscar TODOS los movimientos relacionados con esta PreFactura
      const movimientos = await tx.movimientoAlmacen.findMany({
        where: { pedidoVentaId: preFactura.id },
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
      // PASO 2: ELIMINAR CUENTA POR COBRAR (si existe y sin pagos)
      // ========================================
      if (preFactura.cuentaPorCobrar) {
        await tx.cuentaPorCobrar.delete({
          where: { id: preFactura.cuentaPorCobrar.id },
        });
      }

      // ========================================
      // PASO 2B: ELIMINAR COMPROBANTE ELECTRÓNICO (si existe y no está en SUNAT)
      // ========================================
      let comprobantesEliminados = 0;
      if (preFactura.comprobantesElectronicos && preFactura.comprobantesElectronicos.length > 0) {
        comprobantesEliminados = preFactura.comprobantesElectronicos.length;
        await eliminarComprobantesDePreFactura(tx, id);
      }

      // ========================================
      // PASO 2C: ELIMINAR ASIENTOS CONTABLES
      // ========================================
      let asientosEliminados = 0;
      const asientosContables = await tx.asientoContable.findMany({
        where: {
          preFacturas: {
            some: {
              id: id
            }
          },
        },
      });

      if (asientosContables && asientosContables.length > 0) {
        asientosEliminados = asientosContables.length;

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
      }

      // ========================================
      // PASO 3: BUSCAR ESTADO PENDIENTE (45)
      // ========================================
      const estadoPendiente = await tx.estadoMultiFuncion.findFirst({
        where: {
          tipoProvieneDeId: TIPO_PROVIENE_PREFACTURA,
          id: ESTADO_PREFACTURA.PENDIENTE,
        },
      });

      if (!estadoPendiente) {
        throw new ValidationError(
          'No se encontró el estado PENDIENTE para PreFactura'
        );
      }

      // ========================================
      // PASO 4: CAMBIAR ESTADO A PENDIENTE
      // ========================================
      const preFacturaReactivada = await tx.preFactura.update({
        where: { id },
        data: {
          estadoId: estadoPendiente.id,
          movSalidaAlmacenId: null, // Limpiar referencia al movimiento
          facturado: false, // Marcar como no facturado
          // fechaFacturacion NO se limpia: es un dato del comprobante emitido, no del proceso.
          // Reactivar solo revierte estado, kardex, CxC y asientos (mismo criterio que Compras).
          fechaActualizacion: new Date(),
          actualizadoPor: usuarioId,
        },
        include: {
          empresa: true,
          cliente: true,
          tipoDocumento: true,
          moneda: true,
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
        preFactura: preFacturaReactivada,
        movimientosAlmacen: movimientosEliminados.length > 0 ? {
          eliminados: movimientosEliminados.length,
          movimientos: movimientosEliminados.map(m => ({
            id: Number(m.id),
            numeroDocumento: m.numeroDocumento,
            fechaDocumento: m.fechaDocumento,
          })),
          kardexEliminados,
          detallesEliminados: detallesMovimientoEliminados,
        } : {
          eliminados: 0,
        },
        saldos: {
          saldosDetActualizados,
          saldosGenActualizados,
          productosAfectados,
        },
        cuentaPorCobrar: preFactura.cuentaPorCobrar ? {
          eliminada: true,
          cxcId: Number(preFactura.cuentaPorCobrar.id),
          montoTotal: Number(preFactura.cuentaPorCobrar.montoTotal),
        } : {
          eliminada: false,
        },
        comprobantesElectronicos: {
          eliminados: comprobantesEliminados,
        },
        asientosContables: {
          eliminados: asientosEliminados,
          asientosIds: asientosContables?.map(a => Number(a.id)) || [],
        },
        mensaje: 'PreFactura reactivada exitosamente',
      };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith('P'))
      throw new DatabaseError('Error de base de datos al reactivar PreFactura', err.message);
    throw err;
  }
};


/**
 * Aprobar PreFactura
 * Cambia el estado de PENDIENTE a APROBADA
 * Registra fecha de aprobación
 */
const aprobar = async (id) => {
  return await prisma.$transaction(async (prisma) => {
    try {
      // Verificar que la PreFactura existe
      const preFactura = await prisma.preFactura.findUnique({
        where: { id },
        include: {
          detalles: true,
        },
      });

      if (!preFactura) {
        throw new NotFoundError("PreFactura no encontrada.");
      }

      // Verificar que tiene al menos un detalle
      if (!preFactura.detalles || preFactura.detalles.length === 0) {
        throw new ValidationError(
          "La PreFactura debe tener al menos un detalle para ser aprobada.",
        );
      }

      // Validar que fechaDocumento y fechaVencimiento existan
      if (!preFactura.fechaDocumento) {
        throw new ValidationError('La fecha de documento es obligatoria para aprobar la PreFactura');
      }
      if (!preFactura.fechaVencimiento) {
        throw new ValidationError('La fecha de vencimiento es obligatoria para aprobar la PreFactura');
      }

      // Verificar que el estado actual es PENDIENTE (tipoProvieneDeId = 9, estado <= 45)
      // Según tu filtro, estados > 45 son aprobados
      if (!preFactura.estadoId || Number(preFactura.estadoId) !== ESTADO_PREFACTURA.PENDIENTE) {
        throw new ValidationError(
          "La PreFactura solo puede ser aprobada si está en estado PENDIENTE.",
        );
      }
      // Buscar el estado APROBADO (tipoProvieneDeId = 9, y estado > 45)
      // Asumiendo que el primer estado > 45 es APROBADO
      // Buscar el estado APROBADO (id = 46)
      const estadoAprobado = await prisma.estadoMultiFuncion.findUnique({
        where: { id: ESTADO_PREFACTURA.APROBADA },
      });

      if (!estadoAprobado) {
        throw new ValidationError(
          "No se encontró el estado APROBADO para PreFacturas.",
        );
      }

      // Actualizar PreFactura a estado APROBADO
      const aprobada = await prisma.preFactura.update({
        where: { id },
        data: {
          estadoId: ESTADO_PREFACTURA.APROBADA,
          fechaAprobacion: new Date(),
          fechaActualizacion: new Date(),
        },
        include: {
          empresa: true,
          cliente: true,
          tipoDocumento: true,
          moneda: true,
          incoterm: true,
        },
      });

      return aprobada;
    } catch (err) {
      if (
        err instanceof NotFoundError ||
        err instanceof ValidationError ||
        err instanceof ConflictError
      )
        throw err;
      if (err.code && err.code.startsWith("P"))
        throw new DatabaseError("Error de base de datos", err.message);
      throw err;
    }
  });
};
/**
 * Formatea fecha a DD/MM/YYYY
 */
const formatearFechaAsiento = (fecha) => {
  if (!fecha) return '';
  const d = new Date(fecha);
  const dia = String(d.getDate()).padStart(2, '0');
  const mes = String(d.getMonth() + 1).padStart(2, '0');
  const anio = d.getFullYear();
  return `${dia}/${mes}/${anio}`;
};

/**
 * Genera glosa descriptiva para asiento de PreFactura
 */
const generarGlosaAsiento = (preFactura, tipoOperacion = 'Venta') => {
  const cliente = preFactura.cliente?.razonSocial || 'Cliente';
  const tipoDoc = preFactura.tipoDocumentoFinal?.codigo || preFactura.tipoDocumento?.codigo || '';
  const numeroDoc = preFactura.numeroDocumentoFinal || preFactura.numeroDocumento || '';
  const fecha = formatearFechaAsiento(preFactura.fechaFacturacion || preFactura.fechaDocumento);

  return `${tipoOperacion} según ${cliente} ${tipoDoc} ${numeroDoc} ${fecha}`;
};

/**
 * Convierte monto a soles si la PreFactura está en dólares
 */
const convertirMontoASoles = (monto, preFactura) => {
  const MONEDA_USD_ID = 2;
  if (Number(preFactura.monedaId) === MONEDA_USD_ID) {
    const montoConvertido = Number(monto) * Number(preFactura.tipoCambio);
    return Math.round(montoConvertido * 100) / 100;
  }
  return Math.round(Number(monto) * 100) / 100;
};

/**
 * Calcula totales del asiento en la moneda original del documento
 */
const calcularTotalesEnMonedaOriginal = (preFactura) => {
  // ⭐ Recalcular desde detalles en lugar de usar valores de BD
  const subtotalCalculado = preFactura.detalles?.reduce((sum, det) => {
    const montoDetalle = Math.round(Number(det.cantidad) * Number(det.precioUnitario) * 100) / 100;
    return Math.round((sum + montoDetalle) * 100) / 100;
  }, 0) || 0;

  const totalIGVCalculado = preFactura.exoneradoIgv || preFactura.esGerencial
    ? 0
    : Math.round(subtotalCalculado * 0.18 * 100) / 100;

  const total = Number(preFactura.total) || 0;

  const totalDebe = Math.round(total * 100) / 100;
  const totalHaber = Math.round((subtotalCalculado + totalIGVCalculado) * 100) / 100;

  return { totalDebe, totalHaber };
};
/**
 * Genera un borrador de asiento contable para una PreFactura
 * NO lo guarda en BD, solo retorna la estructura para edición
 * Patrón: Igual a MovimientoActivoFijo.generarBorradorAsiento
 * 
 * @param {Number} preFacturaId - ID de la PreFactura
 * @returns {Promise<Object>} - Borrador del asiento contable
 */
const generarBorradorAsiento = async (preFacturaId) => {
  try {
    const preFactura = await prisma.preFactura.findUnique({
      where: { id: preFacturaId },
      include: {
        empresa: true,
        cliente: true,
        moneda: true,
        periodoContable: true,
        tipoDocumento: true,
        tipoDocumentoFinal: true,
        detalles: {
          include: {
            producto: true,
          },
        },
        // Anticipos descontados en esta factura final (para reclasificar su IGV)
        anticiposAplicados: {
          include: { detalles: { include: { producto: true }, orderBy: { id: 'asc' }, take: 1 } },
        },
      },
    });

    if (!preFactura) {
      throw new NotFoundError("PreFactura no encontrada");
    }

    // El anticipo recibido del cliente NO tiene asiento de venta: su asiento nace al cobrarlo en Tesorería
    // (DEBE caja o banco / HABER 122101 Anticipos de clientes por el total cobrado).
    if (preFactura.esAnticipo) {
      throw new ValidationError(
        "Un anticipo no genera asiento de venta: su asiento se crea al cobrarlo en Tesorería (DEBE caja o banco / HABER 122101 Anticipos de clientes).",
      );
    }

    if (!preFactura.periodoContable) {
      throw new ValidationError(
        "La PreFactura no tiene un período contable asignado.",
      );
    }

    // Validar que el período esté ABIERTO
    if (Number(preFactura.periodoContable.estadoId) !== ESTADO_PERIODO_CONTABLE.ABIERTO) {
      throw new ValidationError(
        "El período contable debe estar ABIERTO para generar asientos.",
      );
    }

    // ⭐ Determinar cuenta CxC según moneda del documento
    const codigoCuentaCxC = Number(preFactura.monedaId) === 1 ? "121201" : "121202";

    const cuentaCxC = await prisma.planCuentasContable.findFirst({
      where: {
        codigoCuenta: codigoCuentaCxC,
        activo: true,
      },
    });

    const cuentaVentas = await prisma.planCuentasContable.findFirst({
      where: {
        codigoCuenta: { startsWith: "70" },
        activo: true,
      },
    });

    if (!cuentaCxC || !cuentaVentas) {
      throw new ValidationError(
        `No se encontraron las cuentas contables necesarias (${codigoCuentaCxC} Cuentas por Cobrar o 70 Ventas). ` +
        "Configure el plan de cuentas antes de generar el asiento.",
      );
    }

    // ⭐ DETECTAR SI ES SALDO INICIAL (código empieza con "SI")
    const esSaldoInicial = preFactura.tipoDocumento?.codigo?.startsWith("SI");

    // ⭐ DETECTAR SI ES NOTA DE CRÉDITO
    const esNotaCredito = Number(preFactura.tipoDocumentoFinalId || preFactura.tipoDocumentoId) === Number(TIPO_DOC_ID.NOTA_CREDITO);

    // ⭐ Si es Saldo Inicial, usar cuentas específicas según moneda
    let cuentaDebe = cuentaCxC; // Por defecto: 12.1 (CxC)
    let cuentaHaber = cuentaVentas; // Por defecto: 70 (Ventas)

    if (esSaldoInicial) {
      // Determinar cuenta de Saldos Iniciales según moneda
      const codigoCuentaSI = Number(preFactura.monedaId) === 1 ? "121201" : "121202";

      const cuentaSaldoInicial = await prisma.planCuentasContable.findFirst({
        where: {
          codigoCuenta: codigoCuentaSI,
          activo: true,
        },
      });

      if (!cuentaSaldoInicial) {
        throw new ValidationError(
          `No se encontró la cuenta ${codigoCuentaSI} (Saldos Iniciales CxC ${Number(preFactura.monedaId) === 1 ? 'PEN' : 'USD'}). ` +
          "Configure el plan de cuentas antes de generar el asiento para Saldos Iniciales.",
        );
      }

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

      cuentaDebe = cuentaSaldoInicial;
      cuentaHaber = cuentaUtilidades;
    }

    let subtotal = Number(preFactura.subtotal);
    let totalIGV = Number(preFactura.totalIGV);
    let total = Number(preFactura.total);

    // ⭐ Validar tipo de cambio para moneda extranjera
    if (Number(preFactura.monedaId) !== 1) {
      const tipoCambio = Number(preFactura.tipoCambio);
      if (!tipoCambio || tipoCambio === 0) {
        throw new ValidationError(
          "El tipo de cambio es requerido para documentos en moneda extranjera."
        );
      }
    }
    // Determinar tipo de libro según esGerencial
    const tipoLibro = preFactura.esGerencial ? "GERENCIAL" : "FISCAL";
    const { totalDebe: totalDebeOriginal, totalHaber: totalHaberOriginal } = calcularTotalesEnMonedaOriginal(preFactura);

    const borrador = {
      empresaId: preFactura.empresaId,
      periodoContableId: preFactura.periodoContableId,
      fechaAsiento: preFactura.fechaContable,
      glosa: generarGlosaAsiento(preFactura, esSaldoInicial ? 'Saldo Inicial CxC' : 'Venta'),
      tipoLibro: tipoLibro,
      origenAsiento: "AUTOMATICO",
      monedaId: preFactura.monedaId,
      tipoCambio: preFactura.tipoCambio,
      totalDebe: Number(totalDebeOriginal),
      totalHaber: Number(totalHaberOriginal),
      detalles: [],
    };

    const MONEDA_SOLES_ID = 1;
    // La línea negativa del anticipo descontado debe ir a su cuenta de anticipos (122101), no a la cuenta de ingresos que el producto
    // tenga en "Cuenta Ventas" (p. ej. 703211)
    const idsCuentasAnticipo = await obtenerIdsCuentasAnticipoCliente(prisma);
    // CASO 1: GERENCIAL (sin IGV)
    if (preFactura.esGerencial) {
      const detallesVentas = esSaldoInicial
        ? [{ planCuentaId: cuentaHaber.id, monto: total }]
        : preFactura.detalles.reduce((acc, det) => {
          const cuentaId = cuentaDeIngresoDelDetalle(det.producto, idsCuentasAnticipo) || cuentaHaber.id;
          const existing = acc.find(a => a.planCuentaId === cuentaId);
          const montoDetalle = Math.round(Number(det.cantidad) * Number(det.precioUnitario) * 100) / 100;
          if (existing) {
            existing.monto = Math.round((existing.monto + montoDetalle) * 100) / 100;
          } else {
            acc.push({ planCuentaId: cuentaId, monto: montoDetalle });
          }
          return acc;
        }, []);

      const glosaDescriptiva = generarGlosaAsiento(preFactura, esSaldoInicial ? 'Saldo Inicial CxC' : 'Venta');

      borrador.detalles = [
        {
          numeroLinea: 1,
          planCuentaId: cuentaDebe.id,
          glosa: glosaDescriptiva,
          debe: convertirMontoASoles(total, preFactura),
          haber: 0,
          monedaId: MONEDA_SOLES_ID,
          tipoCambio: preFactura.tipoCambio,
          debeMonedaExtranjera: Number(preFactura.monedaId) === 2 ? total : Math.round((total / Number(preFactura.tipoCambio)) * 100) / 100,
          haberMonedaExtranjera: 0,
          entidadComercialId: preFactura.clienteId,
          tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
          numeroDocumentoOrigen: preFactura.numeroDocumento,
          fechaDocumentoOrigen: preFactura.fechaDocumento,
        },
        ...detallesVentas.map((dv, idx) => ({
          numeroLinea: idx + 2,
          planCuentaId: dv.planCuentaId,
          glosa: glosaDescriptiva,
          debe: 0,
          haber: convertirMontoASoles(dv.monto, preFactura),
          monedaId: MONEDA_SOLES_ID,
          tipoCambio: preFactura.tipoCambio,
          debeMonedaExtranjera: 0,
          haberMonedaExtranjera: Number(preFactura.monedaId) === 2 ? Math.round(dv.monto * 100) / 100 : Math.round((dv.monto / Number(preFactura.tipoCambio)) * 100) / 100,
          entidadComercialId: preFactura.clienteId,
          tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
          numeroDocumentoOrigen: preFactura.numeroDocumento,
          fechaDocumentoOrigen: preFactura.fechaDocumento,
          centroCostoId: null,
        })),
      ];
    }
    // CASO 2: FISCAL EXONERADA (sin IGV)
    else if (preFactura.exoneradoIgv) {
      const detallesVentas = esSaldoInicial
        ? [{ planCuentaId: cuentaHaber.id, monto: total }]
        : preFactura.detalles.reduce((acc, det) => {
          const cuentaId = cuentaDeIngresoDelDetalle(det.producto, idsCuentasAnticipo) || cuentaHaber.id;
          const existing = acc.find(a => a.planCuentaId === cuentaId);
          const montoDetalle = Math.round(Number(det.cantidad) * Number(det.precioUnitario) * 100) / 100;
          if (existing) {
            existing.monto = Math.round((existing.monto + montoDetalle) * 100) / 100;
          } else {
            acc.push({ planCuentaId: cuentaId, monto: montoDetalle });
          }
          return acc;
        }, []);

      const glosaDescriptiva = generarGlosaAsiento(preFactura, esSaldoInicial ? 'Saldo Inicial CxC' : 'Venta exonerada');

      // ⭐ Si es NC: invertir DEBE y HABER
      if (esNotaCredito) {
        borrador.detalles = [
          ...detallesVentas.map((dv, idx) => ({
            numeroLinea: idx + 1,
            planCuentaId: dv.planCuentaId,
            glosa: glosaDescriptiva,
            debe: convertirMontoASoles(Math.abs(dv.monto), preFactura),
            haber: 0,
            monedaId: MONEDA_SOLES_ID,
            tipoCambio: preFactura.tipoCambio,
            debeMonedaExtranjera: Number(preFactura.monedaId) === 2 ? Math.abs(dv.monto) : Math.round((Math.abs(dv.monto) / Number(preFactura.tipoCambio)) * 100) / 100,
            haberMonedaExtranjera: 0,
            entidadComercialId: preFactura.clienteId,
            tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
            numeroDocumentoOrigen: preFactura.numeroDocumento,
            fechaDocumentoOrigen: preFactura.fechaDocumento,
            centroCostoId: null,
          })),
          {
            numeroLinea: detallesVentas.length + 1,
            planCuentaId: cuentaDebe.id,
            glosa: glosaDescriptiva,
            debe: 0,
            haber: convertirMontoASoles(Math.abs(total), preFactura),
            monedaId: MONEDA_SOLES_ID,
            tipoCambio: preFactura.tipoCambio,
            debeMonedaExtranjera: 0,
            haberMonedaExtranjera: Number(preFactura.monedaId) === 2 ? Math.abs(total) : Math.round((Math.abs(total) / Number(preFactura.tipoCambio)) * 100) / 100,
            entidadComercialId: preFactura.clienteId,
            tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
            numeroDocumentoOrigen: preFactura.numeroDocumento,
            fechaDocumentoOrigen: preFactura.fechaDocumento,
          },
        ];
      } else {
        borrador.detalles = [
          {
            numeroLinea: 1,
            planCuentaId: cuentaDebe.id,
            glosa: glosaDescriptiva,
            debe: convertirMontoASoles(total, preFactura),
            haber: 0,
            monedaId: MONEDA_SOLES_ID,
            tipoCambio: preFactura.tipoCambio,
            debeMonedaExtranjera: Number(preFactura.monedaId) === 2 ? total : Math.round((total / Number(preFactura.tipoCambio)) * 100) / 100,
            haberMonedaExtranjera: 0,
            entidadComercialId: preFactura.clienteId,
            tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
            numeroDocumentoOrigen: preFactura.numeroDocumento,
            fechaDocumentoOrigen: preFactura.fechaDocumento,
          },
          ...detallesVentas.map((dv, idx) => ({
            numeroLinea: idx + 2,
            planCuentaId: dv.planCuentaId,
            glosa: glosaDescriptiva,
            debe: 0,
            haber: convertirMontoASoles(dv.monto, preFactura),
            monedaId: MONEDA_SOLES_ID,
            tipoCambio: preFactura.tipoCambio,
            debeMonedaExtranjera: 0,
            haberMonedaExtranjera: Number(preFactura.monedaId) === 2 ? Math.round(dv.monto * 100) / 100 : Math.round((dv.monto / Number(preFactura.tipoCambio)) * 100) / 100,
            entidadComercialId: preFactura.clienteId,
            tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
            numeroDocumentoOrigen: preFactura.numeroDocumento,
            fechaDocumentoOrigen: preFactura.fechaDocumento,
            centroCostoId: null,
          })),
        ];
      }
    }
    // CASO 3: FISCAL CON IGV
    else {
      const cuentaIGV = await prisma.planCuentasContable.findFirst({
        where: {
          codigoCuenta: "401111",  // ⭐ CUENTA EXACTA IGV
          activo: true,
        },
      });

      if (!cuentaIGV) {
        throw new ValidationError(
          "No se encontró la cuenta de IGV (401111). Configure el plan de cuentas antes de generar el asiento.",
        );
      }

      const detallesVentas = esSaldoInicial
        ? [{ planCuentaId: cuentaHaber.id, monto: subtotal }]
        : preFactura.detalles.reduce((acc, det) => {
          const cuentaId = cuentaDeIngresoDelDetalle(det.producto, idsCuentasAnticipo) || cuentaHaber.id;
          const existing = acc.find(a => a.planCuentaId === cuentaId);
          const montoDetalle = Math.round(Number(det.cantidad) * Number(det.precioUnitario) * 100) / 100;
          if (existing) {
            existing.monto = Math.round((existing.monto + montoDetalle) * 100) / 100;
          } else {
            acc.push({ planCuentaId: cuentaId, monto: montoDetalle });
          }
          return acc;
        }, []);

      const glosaDescriptiva = generarGlosaAsiento(preFactura, esSaldoInicial ? 'Saldo Inicial CxC' : 'Venta');

      // ⭐ Si es NC: invertir DEBE y HABER
      if (esNotaCredito) {
        borrador.detalles = [
          ...detallesVentas.map((dv, idx) => ({
            numeroLinea: idx + 1,
            planCuentaId: dv.planCuentaId,
            glosa: glosaDescriptiva,
            debe: convertirMontoASoles(Math.abs(dv.monto), preFactura),
            haber: 0,
            monedaId: MONEDA_SOLES_ID,
            tipoCambio: preFactura.tipoCambio,
            debeMonedaExtranjera: Number(preFactura.monedaId) === 2 ? Math.abs(dv.monto) : Math.round((Math.abs(dv.monto) / Number(preFactura.tipoCambio)) * 100) / 100,
            haberMonedaExtranjera: 0,
            entidadComercialId: preFactura.clienteId,
            tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
            numeroDocumentoOrigen: preFactura.numeroDocumento,
            fechaDocumentoOrigen: preFactura.fechaDocumento,
            centroCostoId: null,
          })),
          {
            numeroLinea: detallesVentas.length + 1,
            planCuentaId: cuentaIGV.id,
            glosa: `IGV 18% ${glosaDescriptiva}`,
            debe: convertirMontoASoles(Math.abs(totalIGV), preFactura),
            haber: 0,
            monedaId: MONEDA_SOLES_ID,
            tipoCambio: preFactura.tipoCambio,
            debeMonedaExtranjera: Number(preFactura.monedaId) === 2 ? Math.abs(totalIGV) : Math.round((Math.abs(totalIGV) / Number(preFactura.tipoCambio)) * 100) / 100,
            haberMonedaExtranjera: 0,
            entidadComercialId: preFactura.clienteId,
            tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
            numeroDocumentoOrigen: preFactura.numeroDocumento,
            fechaDocumentoOrigen: preFactura.fechaDocumento,
          },
          {
            numeroLinea: detallesVentas.length + 2,
            planCuentaId: cuentaDebe.id,
            glosa: glosaDescriptiva,
            debe: 0,
            haber: convertirMontoASoles(Math.abs(total), preFactura),
            monedaId: MONEDA_SOLES_ID,
            tipoCambio: preFactura.tipoCambio,
            debeMonedaExtranjera: 0,
            haberMonedaExtranjera: Number(preFactura.monedaId) === 2 ? Math.abs(total) : Math.round((Math.abs(total) / Number(preFactura.tipoCambio)) * 100) / 100,
            entidadComercialId: preFactura.clienteId,
            tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
            numeroDocumentoOrigen: preFactura.numeroDocumento,
            fechaDocumentoOrigen: preFactura.fechaDocumento,
          },
        ];
      } else {
        borrador.detalles = [
          {
            numeroLinea: 1,
            planCuentaId: cuentaDebe.id,
            glosa: glosaDescriptiva,
            debe: convertirMontoASoles(total, preFactura),
            haber: 0,
            monedaId: MONEDA_SOLES_ID,
            tipoCambio: preFactura.tipoCambio,
            debeMonedaExtranjera: Number(preFactura.monedaId) === 2 ? total : Math.round((total / Number(preFactura.tipoCambio)) * 100) / 100,
            haberMonedaExtranjera: 0,
            entidadComercialId: preFactura.clienteId,
            tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
            numeroDocumentoOrigen: preFactura.numeroDocumento,
            fechaDocumentoOrigen: preFactura.fechaDocumento,
          },
          ...detallesVentas.map((dv, idx) => ({
            numeroLinea: idx + 2,
            planCuentaId: dv.planCuentaId,
            glosa: glosaDescriptiva,
            debe: 0,
            haber: convertirMontoASoles(dv.monto, preFactura),
            monedaId: MONEDA_SOLES_ID,
            tipoCambio: preFactura.tipoCambio,
            debeMonedaExtranjera: 0,
            haberMonedaExtranjera: Number(preFactura.monedaId) === 2 ? Math.round(dv.monto * 100) / 100 : Math.round((dv.monto / Number(preFactura.tipoCambio)) * 100) / 100,
            entidadComercialId: preFactura.clienteId,
            tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
            numeroDocumentoOrigen: preFactura.numeroDocumento,
            fechaDocumentoOrigen: preFactura.fechaDocumento,
            centroCostoId: null,
          })),
          {
            numeroLinea: detallesVentas.length + 2,
            planCuentaId: cuentaIGV.id,
            glosa: `IGV 18% ${glosaDescriptiva}`,
            debe: 0,
            haber: convertirMontoASoles(totalIGV, preFactura),
            monedaId: MONEDA_SOLES_ID,
            tipoCambio: preFactura.tipoCambio,
            debeMonedaExtranjera: 0,
            haberMonedaExtranjera: Number(preFactura.monedaId) === 2 ? Math.round(totalIGV * 100) / 100 : Math.round((totalIGV / Number(preFactura.tipoCambio)) * 100) / 100,
            entidadComercialId: preFactura.clienteId,
            tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
            numeroDocumentoOrigen: preFactura.numeroDocumento,
            fechaDocumentoOrigen: preFactura.fechaDocumento
          },
        ];
      }
    }
    // ANTICIPOS aplicados: la línea negativa (monto < 0 contra 122101) pasa al lado contrario y se reclasifica el IGV del anticipo
    // (el cobro llevó el TOTAL a 122101): DEBE 122101 / HABER 401111 por el IGV de cada anticipo descontado.
    for (const d of borrador.detalles) {
      if (Number(d.haber) < 0) {
        d.debe = Math.abs(Number(d.haber));
        d.debeMonedaExtranjera = Math.abs(Number(d.haberMonedaExtranjera || 0));
        d.haber = 0;
        d.haberMonedaExtranjera = 0;
      } else if (Number(d.debe) < 0) {
        d.haber = Math.abs(Number(d.debe));
        d.haberMonedaExtranjera = Math.abs(Number(d.debeMonedaExtranjera || 0));
        d.debe = 0;
        d.debeMonedaExtranjera = 0;
      }
    }
    if (!esNotaCredito && !preFactura.esGerencial && !preFactura.exoneradoIgv) {
      const cuentaIGVAnt = await prisma.planCuentasContable.findFirst({ where: { codigoCuenta: "401111", activo: true } });
      let siguienteLinea = borrador.detalles.length + 1;
      for (const anticipo of preFactura.anticiposAplicados || []) {
        const igvAnticipo = Number(anticipo.totalIGV || 0);
        if (!(igvAnticipo > 0)) continue;
        const cuentaAnticipoId = cuentaIGVAnt
          ? await resolverCuentaAnticipoCliente(prisma, anticipo.detalles?.[0]?.producto, Number(anticipo.monedaId) === 1)
          : null;
        if (!cuentaAnticipoId || !cuentaIGVAnt) {
          throw new ValidationError(
            `El anticipo ${anticipo.numeroDocumentoFinal || anticipo.numeroDocumento} no tiene cuenta de anticipos (122101) en su producto o falta la cuenta 401111: revise el producto y el plan de cuentas.`,
          );
        }
        const igvSoles = convertirMontoASoles(igvAnticipo, preFactura);
        const comun = {
          monedaId: MONEDA_SOLES_ID,
          tipoCambio: preFactura.tipoCambio,
          entidadComercialId: preFactura.clienteId,
          tipoDocumentoOrigenId: preFactura.tipoDocumentoId,
          numeroDocumentoOrigen: preFactura.numeroDocumento,
          fechaDocumentoOrigen: preFactura.fechaDocumento,
          glosa: `Reclasificación IGV anticipo ${anticipo.numeroDocumentoFinal || anticipo.numeroDocumento}`,
        };
        borrador.detalles.push({ ...comun, numeroLinea: siguienteLinea++, planCuentaId: cuentaAnticipoId, debe: igvSoles, haber: 0, debeMonedaExtranjera: igvAnticipo, haberMonedaExtranjera: 0 });
        borrador.detalles.push({ ...comun, numeroLinea: siguienteLinea++, planCuentaId: cuentaIGVAnt.id, debe: 0, haber: igvSoles, debeMonedaExtranjera: 0, haberMonedaExtranjera: igvAnticipo });
      }
      if ((preFactura.anticiposAplicados || []).length > 0) {
        const factor = Number(preFactura.monedaId) === 1 ? 1 : Number(preFactura.tipoCambio) || 1;
        borrador.totalDebe = Math.round((borrador.detalles.reduce((sum, d) => sum + Number(d.debe || 0), 0) / factor) * 100) / 100;
        borrador.totalHaber = Math.round((borrador.detalles.reduce((sum, d) => sum + Number(d.haber || 0), 0) / factor) * 100) / 100;
      }
    }

    // Validar que el borrador esté cuadrado (detalles en PEN)
    const totalDebePEN = borrador.detalles.reduce((sum, d) => sum + Number(d.debe || 0), 0);
    const totalHaberPEN = borrador.detalles.reduce((sum, d) => sum + Number(d.haber || 0), 0);
    const diferenciaCalculada = totalDebePEN - totalHaberPEN;

    if (Math.abs(diferenciaCalculada) > 0.01) {
      throw new ValidationError(
        `Error al generar borrador: asiento descuadrado. Diferencia: ${diferenciaCalculada.toFixed(2)}`
      );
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
 * Guarda el asiento contable editado por el usuario y lo vincula a la PreFactura
 * Patrón: Igual a MovimientoActivoFijo.guardarAsientoContable
 * 
 * @param {Number} preFacturaId - ID de la PreFactura
 * @param {Number} asientoData - Datos del asiento editado por el usuario
 * @param {Number} creadoPor - ID del usuario que crea el asiento
 * @returns {Promise<Object>} - Asiento contable creado
 */
const guardarAsientoContable = async (preFacturaId, asientoData, creadoPor) => {
  try {
    // ✅ DETECTAR SI ES EDICIÓN O CREACIÓN
    const esEdicion = asientoData.id !== undefined && asientoData.id !== null;

    // Buscar submódulo "PreFactura" dinámicamente
    const submodulo = await prisma.submoduloSistema.findFirst({
      where: {
        nombreModeloOrigen: "PreFactura",
        activo: true,
      },
    });

    if (!submodulo) {
      throw new ValidationError(
        'No se encontró el submódulo "PreFactura" en el sistema.',
      );
    }

    // Obtener PreFactura para conocer su moneda original
    const preFactura = await prisma.preFactura.findUnique({
      where: { id: preFacturaId },
      select: { monedaId: true, tipoCambio: true }
    });

    if (!preFactura) {
      throw new NotFoundError("PreFactura no encontrada");
    }

    // ⭐ USAR TOTALES DEL ASIENTO SI VIENEN DEFINIDOS (desde generarBorradorAsiento)
    // Si no vienen, calcular desde los detalles (compatibilidad con asientos antiguos)
    const totalDebePEN = asientoData.detalles.reduce(
      (sum, d) => sum + Number(d.debe),
      0,
    );
    const totalHaberPEN = asientoData.detalles.reduce(
      (sum, d) => sum + Number(d.haber),
      0,
    );

    // ⭐ SIEMPRE recalcular desde detalles para evitar descuadres
    const totalDebe = Number(asientoData.monedaId) === 1
      ? totalDebePEN
      : Math.round((totalDebePEN / Number(preFactura.tipoCambio)) * 100) / 100;

    const totalHaber = Number(asientoData.monedaId) === 1
      ? totalHaberPEN
      : Math.round((totalHaberPEN / Number(preFactura.tipoCambio)) * 100) / 100;

    const diferencia = totalDebe - totalHaber;

    // ⭐ Validar cuadratura en SOLES (detalles), NO en moneda original
    const diferenciaEnSoles = totalDebePEN - totalHaberPEN;

    // Validar que esté cuadrado en SOLES
    if (Math.abs(diferenciaEnSoles) > 0.02) {
      throw new ValidationError(
        `El asiento no está cuadrado. Diferencia en soles: ${diferenciaEnSoles.toFixed(2)}`
      );
    }

    // Buscar estado "PENDIENTE" para Asientos Contables
    const estadoPendiente = await prisma.estadoMultiFuncion.findFirst({
      where: { id: Number(ESTADO_ASIENTO_CONTABLE.PENDIENTE) },
    });

    if (!estadoPendiente) {
      throw new ValidationError(
        "No se encontró el estado 'PENDIENTE' para asientos contables.",
      );
    }

    return await prisma.$transaction(async (tx) => {
      let asiento;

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
          },
        });

        // Obtener PreFactura completa para heredar campos del documento final
        const preFacturaCompleta = await tx.preFactura.findUnique({
          where: { id: preFacturaId },
          select: {
            tipoDocumentoFinalId: true,
            numeroDocumentoFinal: true,
            fechaFacturacion: true,
            fechaVencimiento: true,
          }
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
                monedaId: detalle.monedaId || 1,
                tipoCambio: detalle.tipoCambio || asientoData.tipoCambio,
                debeMonedaExtranjera: detalle.debeMonedaExtranjera || null,
                haberMonedaExtranjera: detalle.haberMonedaExtranjera || null,
                centroCostoId: detalle.centroCostoId || null,
                entidadComercialId: detalle.entidadComercialId || null,
                tipoDocumentoOrigenId: preFacturaCompleta?.tipoDocumentoFinalId || null,
                numeroDocumentoOrigen: preFacturaCompleta?.numeroDocumentoFinal || null,
                fechaDocumentoOrigen: preFacturaCompleta?.fechaFacturacion || null,
                fechaVenceDocumentoOrigen: preFacturaCompleta?.fechaVencimiento || null,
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
                monedaId: detalle.monedaId || 1,
                tipoCambio: detalle.tipoCambio || asientoData.tipoCambio,
                debeMonedaExtranjera: detalle.debeMonedaExtranjera || null,
                haberMonedaExtranjera: detalle.haberMonedaExtranjera || null,
                centroCostoId: detalle.centroCostoId || null,
                entidadComercialId: detalle.entidadComercialId || null,
                tipoDocumentoOrigenId: preFacturaCompleta?.tipoDocumentoFinalId || null,
                numeroDocumentoOrigen: preFacturaCompleta?.numeroDocumentoFinal || null,
                fechaDocumentoOrigen: preFacturaCompleta?.fechaFacturacion || null,
                fechaVenceDocumentoOrigen: preFacturaCompleta?.fechaVencimiento || null,
                submoduloOrigenLineaId: submodulo.id,
                procesoOrigenLineaId: preFacturaId,
                creadoPor: creadoPor,
              },
            });
          }
        }

        // Si había más detalles antes, marcarlos como inactivos (NO eliminar)
        if (detallesExistentes.length > asientoData.detalles.length) {
          const idsAMantener = detallesExistentes
            .slice(0, asientoData.detalles.length)
            .map(d => d.id);

          // Aquí podrías agregar un campo 'activo' en el schema
          // Por ahora, los dejamos (no se eliminan)
        }
      } else {
        // ✅ CREAR: Nuevo asiento
        // Obtener último asiento del período para calcular correlativo
        const ultimoAsiento = await tx.asientoContable.findFirst({
          where: {
            empresaId: asientoData.empresaId,
            periodoContableId: asientoData.periodoContableId,
          },
          orderBy: { correlativo: "desc" },
        });

        const nuevoCorrelativo = ultimoAsiento ? ultimoAsiento.correlativo + 1 : 1;
        const numeroAsiento = `ASI-${new Date().getFullYear()}-${String(nuevoCorrelativo).padStart(5, "0")}`;

        // Obtener PreFactura completa para heredar campos
        const preFacturaCompleta = await tx.preFactura.findUnique({
          where: { id: preFacturaId },
          select: {
            esGerencial: true,
            tipoDocumentoFinalId: true,
            numeroDocumentoFinal: true,
            fechaFacturacion: true,
            fechaVencimiento: true,
            tipoDocumento: {
              select: { codigo: true }
            }
          }
        });
        const esSaldoInicial = preFacturaCompleta?.tipoDocumento?.codigo?.startsWith("SI") || false;
        const tipoLibroId = esSaldoInicial ? TIPO_LIBRO.DIARIO : TIPO_LIBRO.VENTAS;
        asiento = await tx.asientoContable.create({
          data: {
            empresaId: asientoData.empresaId,
            periodoContableId: asientoData.periodoContableId,
            numeroAsiento: numeroAsiento,
            correlativo: nuevoCorrelativo,
            fechaAsiento: asientoData.fechaAsiento,
            glosa: asientoData.glosa,
            tipoLibro: asientoData.tipoLibro,
            tipoLibroId: tipoLibroId,
            origenAsiento: "AUTOMATICO",
            submoduloOrigenId: submodulo.id,
            procesoOrigenId: preFacturaId,
            estadoId: estadoPendiente.id,
            totalDebe: totalDebe,
            totalHaber: totalHaber,
            diferencia: diferencia,
            estaCuadrado: Math.abs(diferencia) < 0.01,
            monedaId: asientoData.monedaId,
            tipoCambio: asientoData.tipoCambio,
            esGerencial: preFacturaCompleta.esGerencial || false,
            esSaldoInicial: esSaldoInicial,
            creadoPor: creadoPor,
            preFacturas: {
              connect: { id: preFacturaId }
            },
            detalles: {
              create: asientoData.detalles.map((detalle) => ({
                numeroLinea: detalle.numeroLinea,
                planCuentaId: detalle.planCuentaId,
                glosa: detalle.glosa,
                debe: detalle.debe,
                haber: detalle.haber,
                monedaId: detalle.monedaId || 1,
                tipoCambio: detalle.tipoCambio || asientoData.tipoCambio,
                debeMonedaExtranjera: detalle.debeMonedaExtranjera || null,
                haberMonedaExtranjera: detalle.haberMonedaExtranjera || null,
                centroCostoId: detalle.centroCostoId || null,
                entidadComercialId: detalle.entidadComercialId || null,
                tipoDocumentoOrigenId: preFacturaCompleta?.tipoDocumentoFinalId || null,
                numeroDocumentoOrigen: preFacturaCompleta?.numeroDocumentoFinal || null,
                fechaDocumentoOrigen: preFacturaCompleta?.fechaFacturacion || null,
                fechaVenceDocumentoOrigen: preFacturaCompleta?.fechaVencimiento || null,
                submoduloOrigenLineaId: submodulo.id,
                procesoOrigenLineaId: preFacturaId,
                creadoPor: creadoPor,
              })),
            },
          },
        });
      }
      // Retornar asiento con detalles y planCuenta incluidos
      return await tx.asientoContable.findUnique({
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
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError(
        `Error de base de datos: ${err.message}`,
        `Código Prisma: ${err.code}. Meta: ${JSON.stringify(err.meta)}`
      );
    }
    throw err;
  }
};

/**
 * Elimina un asiento contable específico
 * Patrón: Igual a MovimientoActivoFijo.eliminarAsientoContable
 * 
 * @param {Number} asientoId - ID del asiento a eliminar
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

    // Validar que NO esté aprobado (estadoId != 75)
    if (Number(asiento.estadoId) === ESTADO_ASIENTO_CONTABLE.APROBADO) {
      throw new ValidationError(
        "No se puede eliminar un asiento contable aprobado. Debe desaprobarlo primero.",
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
 * Genera el movimiento de almacén desde una PreFactura aprobada
 * Crea un MovimientoAlmacen de tipo EGRESO (Nota de Salida) en estado PENDIENTE
 * El usuario debe cerrar el movimiento y generar kardex manualmente
 */
const generarKardex = async (id, datosKardex, usuarioId, esRegeneracion = false) => {
  try {
    return await prisma.$transaction(async (tx) => {
      // ========================================
      // PASO 1: OBTENER Y VALIDAR PRE-FACTURA
      // ========================================
      const preFactura = await tx.preFactura.findUnique({
        where: { id: Number(id) },
        include: {
          empresa: true,
          serieDoc: true,
          tipoDocumentoFinal: true,  // ✅ AGREGAR ESTA LÍNEA
          detalles: {
            include: {
              producto: {
                include: {
                  unidadMedida: true,
                  unidadMedidaComercial: true,
                },
              },
            },
          },
          cliente: true,
        },
      });

      if (!preFactura) {
        throw new NotFoundError("Pre-factura no encontrada");
      }

      // Validar estados permitidos (todos excepto PENDIENTE=45 y ANULADA=47)
      const estadosPermitidos = [
        ESTADO_PREFACTURA.APROBADA,
        ESTADO_PREFACTURA.PARTICIONADA,
        ESTADO_PREFACTURA.FACTURADA,
        ESTADO_PREFACTURA.EMITIDA,
        ESTADO_PREFACTURA.COMPROBANTE_ELECTRONICO_GENERADO,
        ESTADO_PREFACTURA.VALIDADO_SUNAT,
        ESTADO_PREFACTURA.NO_VALIDADO_SUNAT,
      ];
      if (!estadosPermitidos.includes(Number(preFactura.estadoId))) {
        throw new ValidationError(
          "La pre-factura debe estar APROBADA para generar movimiento"
        );
      }

      // Verificar que no tenga movimiento ya generado (solo si NO es regeneración)
      if (!esRegeneracion && preFactura.movSalidaAlmacenId) {
        throw new ConflictError(
          "La pre-factura ya tiene un movimiento generado. Use regenerar-kardex para recrearlo."
        );
      }

      // Validar que tenga detalles
      if (!preFactura.detalles || preFactura.detalles.length === 0) {
        throw new ValidationError(
          "La pre-factura debe tener al menos un detalle para generar movimiento"
        );
      }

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

      // Validar que se haya enviado el tipo de documento desde el frontend
      if (!datosKardex.tipoDocumentoAlmacen) {
        throw new ValidationError(
          "Debe especificar el tipo de documento de almacén"
        );
      }

      // ========================================
      // PASO 4: OBTENER RESPONSABLE DE ALMACÉN
      // ========================================
      // Buscar responsable de almacén (sin tipoAprobadorId porque no existe en el modelo)
      const parametroAprobador = await tx.parametroAprobador.findFirst({
        where: {
          empresaId: preFactura.empresaId,
          cesado: false,
        },
        orderBy: {
          vigenteDesde: 'desc' // Obtener el más reciente
        }
      });

      if (!parametroAprobador || !parametroAprobador.personalRespId) {
        throw new ValidationError(
          "No se encontró responsable de almacén configurado en ParametroAprobador para esta empresa"
        );
      }

      // ========================================
      // PASO 5: OBTENER SERIE DE DOCUMENTO (MISMA SERIE QUE LA PRE-FACTURA)
      // ========================================
      if (!preFactura.serieDoc || !preFactura.serieDoc.serie) {
        throw new ValidationError(
          "La pre-factura no tiene serie configurada"
        );
      }

      // Buscar serie del movimiento de almacén con:
      // - tipoDocumentoId = 14 (Nota de Salida, desde kardexConfig)
      // - serie = "F001" (misma serie que la PreFactura)
      const serieMovAlmacen = await tx.serieDoc.findFirst({
        where: {
          empresaId: preFactura.empresaId,
          tipoDocumentoId: datosKardex.tipoDocumentoAlmacen, // ⭐ ID 14 (Nota de Salida)
          serie: preFactura.numSerieDoc, // ⭐ Serie de la PreFactura (ej: "F001")
          activo: true,
        },
      });

      if (!serieMovAlmacen) {
        throw new ValidationError(
          `No se encontró una serie activa para el tipo de documento ${datosKardex.tipoDocumentoAlmacen} (Nota de Salida) con la serie "${preFactura.numSerieDoc}". Debe crear una serie en SerieDoc con tipoDocumentoId=${datosKardex.tipoDocumentoAlmacen} y serie="${preFactura.numSerieDoc}"`
        );
      }

      // ========================================
      // PASO 6: PREPARAR CABECERA DEL MOVIMIENTO
      // ========================================
      const cabecera = {
        empresaId: preFactura.empresaId,
        almacenId: datosKardex.almacenId,
        tipoDocumentoId: datosKardex.tipoDocumentoAlmacen, // ⭐ ID 14 (Nota de Salida)
        conceptoMovAlmacenId: datosKardex.conceptoMovAlmacenId,
        serieDocId: serieMovAlmacen.id, // ⭐ ID de la serie encontrada
        fechaDocumento: datosKardex.fechaDocumento || new Date(),
        entidadComercialId: preFactura.clienteId,
        estadoDocAlmacenId: Number(30), // PENDIENTE
        esCustodia: false,
        personalRespAlmacen: parametroAprobador.personalRespId,
        pedidoVentaId: preFactura.id, // ⭐ CORREGIDO: era preFacturaId
        unidadNegocioId: preFactura.unidadNegocioId, // ⭐ HEREDADO de PreFactura
        dirOrigenId: datosKardex.dirOrigenId,
        dirDestinoId: datosKardex.dirDestinoId,
        observaciones: datosKardex.observaciones || `Salida por Pre-Factura ${preFactura.numeroDocumento}`,
      };

      // ========================================
      // PASO 7: PREPARAR DETALLES DEL MOVIMIENTO
      // ========================================
      const detalles = preFactura.detalles.map((det) => ({
        productoId: det.productoId,
        cantidad: det.cantidad,
        peso: det.peso || 0,
        lote: datosKardex.lote || "",
        fechaProduccion: datosKardex.fechaIngreso, // ⭐ Para ventas, usar fecha de ingreso como producción
        fechaVencimiento: datosKardex.fechaVencimiento || null,
        fechaIngreso: datosKardex.fechaIngreso,
        nroSerie: "",
        nroContenedor: "",
        estadoMercaderiaId: Number(datosKardex.estadoId),
        estadoCalidadId: Number(datosKardex.estadoCalidadId),
        entidadComercialId: preFactura.clienteId,
        esCustodia: false,
        empresaId: preFactura.empresaId,
        costoUnitario: det.precioUnitario || 0,
        // Descripción complementaria de la línea de venta: sale también en el voucher de almacén
        observaciones: String(det.observaciones || "").trim() || null,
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
      // PASO 9: ACTUALIZAR PRE-FACTURA
      // ========================================
      const preFacturaActualizada = await tx.preFactura.update({
        where: { id: Number(id) },
        data: {
          movSalidaAlmacenId: resultado.movimiento.id,
          fechaActualizacion: new Date(),
        },
        include: {
          empresa: true,
          tipoDocumento: true,
          cliente: true,
          detalles: {
            include: {
              producto: true,
            },
          },
        },
      });

      return {
        preFactura: preFacturaActualizada,
        movimientoId: resultado.movimiento.id, // ⭐ RETORNAR ID PARA REDIRECCIÓN
        movimiento: resultado.movimiento,
      };
    }, {
      timeout: 120000, // ⭐ 120 segundos de timeout (2 minutos)
      maxWait: 125000, // ⭐ 125 segundos de espera máxima
    });
  } catch (err) {
    if (
      err instanceof NotFoundError ||
      err instanceof ValidationError ||
      err instanceof ConflictError
    )
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};


// ========================================
// DESPACHO DE STOCK DE UNA PREFACTURA (asignación manual por el usuario)
// ========================================
const TIPO_DOCUMENTO_NOTA_SALIDA = 14;
const TIPO_CONCEPTO_VENTA = 2;
const TIPO_MOVIMIENTO_SALIDA = 3;
const ESTADO_MOVIMIENTO_ALMACEN_PENDIENTE = 30;
const TOLERANCIA_CANTIDAD = 0.0005;
const ESTADOS_PREFACTURA_DESPACHABLES = [
  ESTADO_PREFACTURA.FACTURADA,
  ESTADO_PREFACTURA.EMITIDA,
  ESTADO_PREFACTURA.COMPROBANTE_ELECTRONICO_GENERADO,
  ESTADO_PREFACTURA.VALIDADO_SUNAT,
  ESTADO_PREFACTURA.NO_VALIDADO_SUNAT,
];
const redondear3 = (valor) => Math.round(Number(valor) * 1000) / 1000;

/**
 * Elimina TODOS los movimientos de salida de una PreFactura (puede haber uno por almacén).
 * Cada eliminación revierte su kardex y recalcula los saldos.
 */
const eliminarMovimientosSalidaPreFactura = async (tx, preFactura) => {
  const ids = new Set();
  if (preFactura.movSalidaAlmacenId) ids.add(Number(preFactura.movSalidaAlmacenId));
  const ligados = await tx.movimientoAlmacen.findMany({
    where: { pedidoVentaId: preFactura.id },
    select: { id: true },
  });
  ligados.forEach((m) => ids.add(Number(m.id)));

  const total = { movimientos: 0, detalles: 0, kardex: 0, saldosDet: 0, saldosGen: 0 };
  if (ids.size === 0) return total;

  // La PreFactura deja de apuntar al movimiento antes de borrarlo
  await tx.preFactura.update({
    where: { id: preFactura.id },
    data: { movSalidaAlmacenId: null },
  });

  const { default: eliminarMovimientoAlmacenService } =
    await import("../Almacen/eliminarMovimientoAlmacen.service.js");

  for (const movimientoId of [...ids].sort((a, b) => b - a)) {
    const resultado = await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(
      movimientoId,
      tx,
    );
    total.movimientos += 1;
    total.detalles += Number(resultado?.resultados?.detallesEliminados || 0);
    total.kardex += Number(resultado?.resultados?.kardexEliminados || 0);
    total.saldosDet += Number(resultado?.resultados?.saldosDetRegenerados || 0);
    total.saldosGen += Number(resultado?.resultados?.saldosGenRegenerados || 0);
  }
  return total;
};

/**
 * Elimina el kardex de una venta: borra TODOS sus movimientos de salida (uno por almacén), revierte su kardex
 * y recalcula, desde cada movimiento en adelante, cantidades, costo promedio y saldos. Todo en una transacción.
 * Deja la PreFactura lista para asignar el stock y volver a generar.
 */
const eliminarKardexVenta = async (id) => {
  try {
    return await prisma.$transaction(
      async (tx) => {
        const preFactura = await tx.preFactura.findUnique({
          where: { id },
          select: { id: true, numeroDocumento: true, movSalidaAlmacenId: true },
        });
        if (!preFactura) throw new NotFoundError("PreFactura no encontrada");

        const total = await eliminarMovimientosSalidaPreFactura(tx, preFactura);
        if (total.movimientos === 0) {
          throw new ValidationError("La pre-factura no tiene movimientos de almacén generados.");
        }
        return {
          mensaje: `Se eliminaron ${total.movimientos} movimiento(s) de almacén con su kardex y se actualizaron los saldos`,
          resultados: total,
        };
      },
      { timeout: 120000, maxWait: 125000 },
    );
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Despacha el stock de una PreFactura emitida con lo que el usuario eligió en pantalla:
 * crea un movimiento de salida POR ALMACÉN, genera su kardex y actualiza los saldos, todo en una transacción.
 *
 * payload = {
 *   fechaDocumento?, observaciones?, dirOrigenId?, dirDestinoId?,
 *   conceptosPorAlmacen: { [almacenId]: conceptoMovAlmacenId },
 *   lineas: [{ detallePreFacturaId, saldoDetProductoClienteId, cantidad }]
 * }
 *
 * Reglas:
 *  - Cada línea de la PreFactura debe quedar cubierta exactamente (todo o nada).
 *  - Cada saldo elegido debe existir, ser de la empresa, propio (no custodia), del mismo producto y con
 *    stock suficiente (el motor de kardex NO protege contra salidas sin stock: lo recorta a 0 en silencio).
 *  - El concepto de cada movimiento debe ser de VENTA/SALIDA con kardex en origen y su almacén origen
 *    debe ser el almacén del saldo (el kardex toma el almacén del concepto).
 *  - Los detalles copian todas las dimensiones del saldo (lote, fechas, ubicación, estado, calidad y propietario).
 */
const despacharStock = async (id, payload, usuarioId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      // ----- PreFactura -----
      const preFactura = await tx.preFactura.findUnique({
        where: { id: Number(id) },
        include: {
          detalles: { include: { producto: { select: { id: true, descripcionArmada: true } } } },
        },
      });
      if (!preFactura) throw new NotFoundError("Pre-factura no encontrada");

      if (!ESTADOS_PREFACTURA_DESPACHABLES.includes(Number(preFactura.estadoId))) {
        throw new ValidationError(
          "El stock solo se puede despachar cuando la pre-factura está emitida",
        );
      }
      const tipoDoc = Number(preFactura.tipoDocumentoFinalId || preFactura.tipoDocumentoId);
      if (tipoDoc === Number(TIPO_DOC_ID.NOTA_CREDITO) || tipoDoc === Number(TIPO_DOC_ID.NOTA_DEBITO)) {
        throw new ValidationError("Las notas de crédito y débito no despachan stock desde aquí");
      }
      if (!preFactura.detalles || preFactura.detalles.length === 0) {
        throw new ValidationError("La pre-factura no tiene detalles para despachar");
      }

      const movimientosPrevios = await tx.movimientoAlmacen.count({ where: { pedidoVentaId: preFactura.id } });
      if (preFactura.movSalidaAlmacenId || movimientosPrevios > 0) {
        throw new ConflictError(
          "La pre-factura ya tiene movimientos de salida generados. Reactive el documento para volver a asignar el stock.",
        );
      }

      // ----- Payload -----
      const lineas = (payload?.lineas || []).map((l) => ({
        detalleId: Number(l.detallePreFacturaId),
        saldoId: Number(l.saldoDetProductoClienteId),
        cantidad: redondear3(l.cantidad),
      }));
      if (lineas.length === 0) throw new ValidationError("Debe asignar stock a las líneas de la pre-factura");
      if (lineas.some((l) => !l.detalleId || !l.saldoId || !(l.cantidad > 0))) {
        throw new ValidationError("Hay asignaciones con datos incompletos o cantidad no válida");
      }

      // ----- Cobertura exacta de cada línea -----
      const detallePorId = new Map(preFactura.detalles.map((d) => [Number(d.id), d]));
      const asignadoPorDetalle = new Map();
      lineas.forEach((l) => {
        if (!detallePorId.has(l.detalleId)) {
          throw new ValidationError(`La línea ${l.detalleId} no pertenece a esta pre-factura`);
        }
        asignadoPorDetalle.set(l.detalleId, (asignadoPorDetalle.get(l.detalleId) || 0) + l.cantidad);
      });
      preFactura.detalles.forEach((det) => {
        const asignado = redondear3(asignadoPorDetalle.get(Number(det.id)) || 0);
        const requerido = redondear3(det.cantidad);
        if (Math.abs(asignado - requerido) > TOLERANCIA_CANTIDAD) {
          throw new ValidationError(
            `"${det.producto?.descripcionArmada || `Línea ${det.id}`}": asignado ${asignado}, requerido ${requerido}`,
          );
        }
      });

      // ----- Saldos elegidos -----
      const saldos = await tx.saldosDetProductoCliente.findMany({
        where: { id: { in: [...new Set(lineas.map((l) => l.saldoId))] } },
      });
      const saldoPorId = new Map(saldos.map((s) => [Number(s.id), s]));
      const tomadoPorSaldo = new Map();
      lineas.forEach((l) => {
        const saldo = saldoPorId.get(l.saldoId);
        if (!saldo) throw new ValidationError(`El saldo ${l.saldoId} ya no existe`);
        if (Number(saldo.empresaId) !== Number(preFactura.empresaId)) {
          throw new ValidationError("Hay stock de otra empresa en la asignación");
        }
        if (saldo.esCustodia) {
          throw new ValidationError("No se puede vender mercadería en custodia desde este despacho");
        }
        if (Number(saldo.productoId) !== Number(detallePorId.get(l.detalleId).productoId)) {
          throw new ValidationError("Hay stock asignado a un producto distinto al de la línea");
        }
        tomadoPorSaldo.set(l.saldoId, (tomadoPorSaldo.get(l.saldoId) || 0) + l.cantidad);
      });
      tomadoPorSaldo.forEach((tomado, saldoId) => {
        const saldo = saldoPorId.get(saldoId);
        if (redondear3(tomado) - redondear3(saldo.saldoCantidad) > TOLERANCIA_CANTIDAD) {
          throw new ValidationError(
            `Stock insuficiente en el lote "${saldo.lote || "-"}" (almacén ${saldo.almacenId}): disponible ${redondear3(saldo.saldoCantidad)}, solicitado ${redondear3(tomado)}. Vuelva a asignar con el stock actual.`,
          );
        }
      });

      // ----- Peso proporcional por saldo (la última salida de un saldo agotado toma el peso restante) -----
      const restante = new Map(
        saldos.map((s) => [Number(s.id), { cantidad: Number(s.saldoCantidad), peso: Number(s.saldoPeso) }]),
      );
      lineas.forEach((l) => {
        const r = restante.get(l.saldoId);
        l.peso =
          r.cantidad > 0 && l.cantidad >= r.cantidad - TOLERANCIA_CANTIDAD
            ? redondear3(r.peso)
            : r.cantidad > 0
              ? redondear3((l.cantidad / r.cantidad) * r.peso)
              : 0;
        r.cantidad = Math.max(0, r.cantidad - l.cantidad);
        r.peso = Math.max(0, r.peso - l.peso);
      });

      // ----- Proporción comercial por producto (respaldo si la línea no trae cantidadVenta) -----
      // Igual que el formulario de movimiento: cantidadComercial = cantidad × factorAlmacén / factorComercial
      const productosLinea = await tx.producto.findMany({
        where: { id: { in: [...new Set(preFactura.detalles.map((d) => d.productoId))] } },
        select: {
          id: true,
          unidadMedida: { select: { factorConversion: true } },
          unidadMedidaComercial: { select: { factorConversion: true } },
        },
      });
      const razonComercialPorProducto = new Map(
        productosLinea.map((p) => {
          const factorAlmacen = Number(p.unidadMedida?.factorConversion);
          const factorComercial = Number(p.unidadMedidaComercial?.factorConversion);
          return [Number(p.id), factorAlmacen > 0 && factorComercial > 0 ? factorAlmacen / factorComercial : null];
        }),
      );

      // ----- Agrupar por almacén: un movimiento por almacén -----
      const grupos = new Map();
      lineas.forEach((l) => {
        const almacenId = Number(saldoPorId.get(l.saldoId).almacenId);
        if (!grupos.has(almacenId)) grupos.set(almacenId, { almacenId, lineas: [] });
        grupos.get(almacenId).lineas.push(l);
      });

      // ----- Datos comunes: serie y responsable de almacén -----
      const serieMovAlmacen = await tx.serieDoc.findFirst({
        where: {
          empresaId: preFactura.empresaId,
          tipoDocumentoId: TIPO_DOCUMENTO_NOTA_SALIDA,
          serie: preFactura.numSerieDoc,
          activo: true,
        },
      });
      if (!serieMovAlmacen) {
        throw new ValidationError(
          `No se encontró una serie activa de Nota de Salida (tipo ${TIPO_DOCUMENTO_NOTA_SALIDA}) con la serie "${preFactura.numSerieDoc}" para esta empresa`,
        );
      }

      const parametroAprobador =
        (await tx.parametroAprobador.findFirst({
          where: { empresaId: preFactura.empresaId, moduloSistemaId: Number(6), cesado: false },
          orderBy: { vigenteDesde: "desc" },
        })) ||
        (await tx.parametroAprobador.findFirst({
          where: { empresaId: preFactura.empresaId, cesado: false },
          orderBy: { vigenteDesde: "desc" },
        }));
      if (!parametroAprobador || !parametroAprobador.personalRespId) {
        throw new ValidationError(
          "No se encontró responsable de almacén configurado en ParametroAprobador para esta empresa",
        );
      }

      const conceptosPorAlmacen = payload?.conceptosPorAlmacen || {};
      const fechaDocumento = payload?.fechaDocumento ? new Date(payload.fechaDocumento) : new Date();

      // ----- Crear un movimiento (con kardex y saldos) por almacén -----
      const movimientosCreados = [];
      for (const grupo of grupos.values()) {
        const conceptoId = Number(conceptosPorAlmacen[grupo.almacenId]);
        if (!conceptoId) {
          throw new ValidationError(`Falta el concepto de movimiento del almacén ${grupo.almacenId}`);
        }
        const concepto = await tx.conceptoMovAlmacen.findUnique({ where: { id: conceptoId } });
        if (
          !concepto ||
          !concepto.activo ||
          Number(concepto.tipoConceptoId) !== TIPO_CONCEPTO_VENTA ||
          Number(concepto.tipoMovimientoId) !== TIPO_MOVIMIENTO_SALIDA ||
          !concepto.llevaKardexOrigen ||
          concepto.esCustodia ||
          Number(concepto.almacenOrigenId) !== grupo.almacenId
        ) {
          throw new ValidationError(
            `El concepto elegido no es una salida por venta válida para el almacén ${grupo.almacenId} (debe ser de tipo VENTA, SALIDA, con kardex y con ese almacén como origen)`,
          );
        }

        const cabecera = {
          empresaId: preFactura.empresaId,
          tipoDocumentoId: TIPO_DOCUMENTO_NOTA_SALIDA,
          conceptoMovAlmacenId: conceptoId,
          serieDocId: serieMovAlmacen.id,
          fechaDocumento,
          entidadComercialId: preFactura.clienteId,
          estadoDocAlmacenId: ESTADO_MOVIMIENTO_ALMACEN_PENDIENTE,
          esCustodia: false,
          personalRespAlmacen: parametroAprobador.personalRespId,
          pedidoVentaId: preFactura.id,
          unidadNegocioId: preFactura.unidadNegocioId,
          dirOrigenId: payload?.dirOrigenId ? Number(payload.dirOrigenId) : null,
          dirDestinoId: payload?.dirDestinoId ? Number(payload.dirDestinoId) : null,
          observaciones:
            payload?.observaciones || `Salida por Pre-Factura ${preFactura.numeroDocumento}`,
        };

        const detalles = grupo.lineas.map((l) => {
          const s = saldoPorId.get(l.saldoId);
          const lineaVenta = detallePorId.get(l.detalleId);
          // Unidad comercial: se mantiene la proporción vendida de la línea (cantidadVenta / cantidad en unidad almacén)
          const razonComercial =
            Number(lineaVenta.cantidadVenta) > 0 && Number(lineaVenta.cantidad) > 0
              ? Number(lineaVenta.cantidadVenta) / Number(lineaVenta.cantidad)
              : (razonComercialPorProducto.get(Number(lineaVenta.productoId)) ?? null);
          return {
            productoId: s.productoId,
            cantidad: l.cantidad,
            peso: l.peso,
            lote: s.lote || "",
            fechaProduccion: s.fechaProduccion,
            fechaVencimiento: s.fechaVencimiento,
            fechaIngreso: s.fechaIngreso,
            nroSerie: s.nroSerie || "",
            nroContenedor: s.numContenedor || "",
            estadoMercaderiaId: s.estadoId,
            estadoCalidadId: s.estadoCalidadId,
            // El saldo se identifica también por su propietario: se copia el del saldo, no el cliente de la venta
            entidadComercialId: s.clienteId,
            esCustodia: false,
            empresaId: s.empresaId,
            // El costo real (promedio móvil del producto) lo calcula el motor de kardex y luego se copia aquí;
            // nunca se usa el precio de venta como costo
            costoUnitario: 0,
            cantidadComercial: razonComercial ? Math.round(l.cantidad * razonComercial * 10000) / 10000 : null,
            costoComercial: null,
            // Descripción complementaria de la línea de venta: sale también en el voucher de almacén
            observaciones: String(lineaVenta.observaciones || "").trim() || null,
            ubicacionFisicaOrigenId: s.ubicacionFisicaId || null,
            permitirDimensionesNulas: true,
          };
        });

        const resultado = await crearMovimientoAlmacenService.crearMovimientoAlmacenCompleto(
          cabecera,
          detalles,
          usuarioId,
          tx,
        );
        // El kardex ya quedó valorizado a costo promedio móvil: el detalle del movimiento copia ese costo
        const detallesCreados = await tx.detalleMovimientoAlmacen.findMany({
          where: { movimientoAlmacenId: resultado.movimiento.id },
          select: { id: true, cantidad: true, cantidadComercial: true },
        });
        const detallePorKardex = new Map(detallesCreados.map((d) => [Number(d.id), d]));
        const filasKardex = await tx.kardexAlmacen.findMany({
          where: { movimientoAlmacenId: resultado.movimiento.id, esIngresoEgreso: false },
        });
        let valorTotal = 0;
        for (const fila of filasKardex) {
          const detalleMov = detallePorKardex.get(Number(fila.detalleMovimientoAlmacenId));
          if (!detalleMov) continue;
          const costoUnit = Math.round(Number(fila.egresoCantCostoUnit || 0) * 10000) / 10000;
          valorTotal += Number(fila.egresoCantCostoTotal || 0);
          const cantidadComercial = Number(detalleMov.cantidadComercial || 0);
          await tx.detalleMovimientoAlmacen.update({
            where: { id: detalleMov.id },
            data: {
              costoUnitario: costoUnit,
              costoComercial:
                cantidadComercial > 0
                  ? Math.round(((costoUnit * Number(detalleMov.cantidad)) / cantidadComercial) * 10000) / 10000
                  : null,
            },
          });
        }

        movimientosCreados.push({
          id: resultado.movimiento.id,
          numeroDocumento: resultado.movimiento.numeroDocumento,
          almacenId: grupo.almacenId,
          conceptoMovAlmacenId: conceptoId,
          cantidadDetalles: resultado.movimiento.cantidadDetalles,
          valorTotal: Math.round(valorTotal * 100) / 100,
        });
      }

      // ----- Verificación: cada saldo elegido debe haber bajado lo tomado -----
      // (el motor recorta a 0 y no avisa si una salida no coincide con ningún saldo)
      const saldosDespues = await tx.saldosDetProductoCliente.findMany({
        where: { id: { in: [...tomadoPorSaldo.keys()] } },
      });
      saldosDespues.forEach((despues) => {
        const antes = saldoPorId.get(Number(despues.id));
        const esperado = Math.max(0, redondear3(antes.saldoCantidad) - redondear3(tomadoPorSaldo.get(Number(despues.id))));
        if (redondear3(despues.saldoCantidad) - esperado > TOLERANCIA_CANTIDAD) {
          throw new ValidationError(
            `El saldo del lote "${antes.lote || "-"}" no bajó como se esperaba (esperado ${esperado}, quedó ${redondear3(despues.saldoCantidad)}). Se canceló el despacho.`,
          );
        }
      });

      const preFacturaActualizada = await tx.preFactura.update({
        where: { id: preFactura.id },
        data: {
          // Los movimientos se enlazan por MovimientoAlmacen.pedidoVentaId (pueden ser N, uno por almacén)
          fechaActualizacion: new Date(),
          actualizadoPor: usuarioId,
        },
        select: { id: true, estadoId: true },
      });

      return { preFactura: preFacturaActualizada, movimientos: movimientosCreados };
    }, {
      timeout: 120000,
      maxWait: 125000,
    });
  } catch (err) {
    if (
      err instanceof NotFoundError ||
      err instanceof ValidationError ||
      err instanceof ConflictError
    )
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Regenera el kardex de una pre-factura
 * Elimina el movimiento existente y crea uno nuevo
 */
const regenerarKardex = async (id, usuarioId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      // ========================================
      // 1. OBTENER Y VALIDAR PRE-FACTURA
      // ========================================
      const preFactura = await tx.preFactura.findUnique({
        where: { id },
        include: {
          movSalidaAlmacen: {
            include: {
              detalles: true,
              conceptoMovAlmacen: true,
            },
          },
          serieDoc: true,
          tipoDocumentoFinal: true,  // ✅ AGREGAR ESTA LÍNEA
          detalles: {
            include: {
              producto: true,
            },
          },
        },
      });

      if (!preFactura) {
        throw new NotFoundError("Pre-factura no encontrada");
      }

      // Validar estados permitidos
      const estadosPermitidos = [
        ESTADO_PREFACTURA.APROBADA,
        ESTADO_PREFACTURA.PARTICIONADA,
        ESTADO_PREFACTURA.FACTURADA,
        ESTADO_PREFACTURA.EMITIDA,
        ESTADO_PREFACTURA.COMPROBANTE_ELECTRONICO_GENERADO,
        ESTADO_PREFACTURA.VALIDADO_SUNAT,
        ESTADO_PREFACTURA.NO_VALIDADO_SUNAT,
      ];
      if (!estadosPermitidos.includes(Number(preFactura.estadoId))) {
        throw new ValidationError(
          "La pre-factura debe estar APROBADA para regenerar kardex"
        );
      }

      // Verificar que tenga movimiento generado
      if (!preFactura.movSalidaAlmacenId) {
        throw new ValidationError(
          "La pre-factura no tiene un kardex generado. Use generar-movimiento en su lugar."
        );
      }

      // ========================================
      // 2. OBTENER DATOS DEL MOVIMIENTO ANTERIOR
      // ========================================
      const movimientoAnterior = preFactura.movSalidaAlmacen;
      const concepto = movimientoAnterior.conceptoMovAlmacen;
      const primerDetalle = movimientoAnterior?.detalles?.[0];

      // ========================================
      // 3. CONSTRUIR CABECERA Y DETALLES ACTUALIZADOS
      // ========================================
      const cabecera = {
        empresaId: preFactura.empresaId,
        tipoDocumentoId: movimientoAnterior.tipoDocumentoId,
        conceptoMovAlmacenId: movimientoAnterior.conceptoMovAlmacenId,
        serieDocId: movimientoAnterior.serieDocId,
        fechaDocumento: preFactura.fechaDocumento,
        entidadComercialId: preFactura.clienteId,
        estadoDocAlmacenId: Number(30),
        esCustodia: false,
        personalRespAlmacen: movimientoAnterior.personalRespAlmacen,
        pedidoVentaId: preFactura.id,
        unidadNegocioId: preFactura.unidadNegocioId,
        dirOrigenId: movimientoAnterior.dirOrigenId,
        dirDestinoId: movimientoAnterior.dirDestinoId,
        observaciones: `Regeneración de kardex por ${preFactura.numeroDocumento}`,
      };

      const detalles = preFactura.detalles.map((det) => ({
        productoId: det.productoId,
        cantidad: det.cantidad,
        peso: det.peso || det.cantidad,
        lote: primerDetalle?.lote || null,
        fechaProduccion: primerDetalle?.fechaProduccion || preFactura.fechaDocumento,
        fechaVencimiento: primerDetalle?.fechaVencimiento || null,
        fechaIngreso: primerDetalle?.fechaIngreso || new Date(),
        nroSerie: "",
        nroContenedor: "",
        estadoMercaderiaId: primerDetalle?.estadoMercaderiaId || Number(6),
        estadoCalidadId: primerDetalle?.estadoCalidadId || Number(10),
        entidadComercialId: preFactura.clienteId,
        esCustodia: false,
        empresaId: preFactura.empresaId,
        costoUnitario: det.precioUnitario || 0,
        // Descripción complementaria de la línea de venta: sale también en el voucher de almacén
        observaciones: String(det.observaciones || "").trim() || null,
      }));

      // ========================================
      // 4. ACTUALIZAR MOVIMIENTO Y REGENERAR KARDEX
      // ========================================
      const { default: actualizarMovimientoService } = await import(
        "../Almacen/actualizarMovimientoAlmacen.service.js"
      );

      const resultado = await actualizarMovimientoService.actualizarMovimientoAlmacenCompleto(
        preFactura.movSalidaAlmacenId,
        cabecera,
        detalles,
        usuarioId,
        tx
      );

      return {
        preFactura: preFactura,
        movimientoId: resultado.movimiento.id,
        movimiento: resultado.movimiento,
        mensaje: "Kardex regenerado correctamente",
      };
    }, {
      timeout: 120000,
      maxWait: 125000,
    });
  } catch (err) {
    if (
      err instanceof NotFoundError ||
      err instanceof ValidationError ||
      err instanceof ConflictError
    )
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos al regenerar kardex", err.message);
    }
    throw err;
  }
};

/**
 * Actualiza masivamente el tipoOperacionSunatId de múltiples PreFacturas
 * @param {Array<BigInt>} ids - Array de IDs de PreFacturas a actualizar
 * @param {Number} tipoOperacionSunatId - ID del tipo de operación SUNAT
 * @param {Number} usuarioId - ID del usuario que realiza la actualización
 * @returns {Object} Resultado de la actualización masiva
 */
async function actualizarTipoOperacionSunatMasivo(ids, tipoOperacionSunatId, usuarioId) {
  if (!ids || ids.length === 0) {
    throw new ValidationError("Debe proporcionar al menos un ID de PreFactura");
  }

  if (!tipoOperacionSunatId) {
    throw new ValidationError("Debe proporcionar un tipo de operación SUNAT");
  }

  const resultado = await prisma.preFactura.updateMany({
    where: {
      id: {
        in: ids.map(id => Number(id))
      }
    },
    data: {
      tipoOperacionSunatId: Number(tipoOperacionSunatId),
      actualizadoPor: usuarioId ? Number(usuarioId) : null
    }
  });

  return {
    actualizados: Number(resultado.count),
    mensaje: `Se actualizaron ${resultado.count} registro(s) exitosamente`
  };
}

async function actualizarTipoAfectacionIGVMasivo(ids, tipoAfectacionIGVId, usuarioId) {
  if (!ids || ids.length === 0) {
    throw new ValidationError("Debe proporcionar al menos un ID de PreFactura");
  }

  if (!tipoAfectacionIGVId) {
    throw new ValidationError("Debe proporcionar un tipo de afectación IGV");
  }

  const resultado = await prisma.preFactura.updateMany({
    where: {
      id: {
        in: ids.map(id => Number(id))
      }
    },
    data: {
      tipoAfectacionIGVId: Number(tipoAfectacionIGVId),
      actualizadoPor: usuarioId ? Number(usuarioId) : null
    }
  });

  return {
    actualizados: Number(resultado.count),
    mensaje: `Se actualizaron ${resultado.count} registro(s) exitosamente`
  };
}

async function actualizarUnidadNegocioMasivo(ids, unidadNegocioId, usuarioId) {
  if (!ids || ids.length === 0) {
    throw new ValidationError("Debe proporcionar al menos un ID de PreFactura");
  }

  if (!unidadNegocioId) {
    throw new ValidationError("Debe proporcionar una unidad de negocio");
  }

  const resultado = await prisma.preFactura.updateMany({
    where: {
      id: {
        in: ids.map(id => Number(id))
      }
    },
    data: {
      unidadNegocioId: Number(unidadNegocioId),
      actualizadoPor: usuarioId ? Number(usuarioId) : null
    }
  });

  return {
    actualizados: Number(resultado.count),
    mensaje: `Se actualizaron ${resultado.count} registro(s) exitosamente`
  };
}

/**
 * Actualiza ÚNICAMENTE el tipo de cambio de una PreFactura.
 *
 * Creado para la Regeneración Masiva de Ventas (FASE 0): corregir el TC histórico con el
 * TC Venta SUNAT de la fechaFacturacion antes de regenerar CxC y asientos.
 * Réplica exacta de ordenCompra.service.actualizarTipoCambio (Compras).
 *
 * NO se usa el PUT genérico `actualizar()` porque con un payload parcial recalcula totales
 * e impuestos y ejecuta validarTipoCambio() con fechaDocumento (fecha incorrecta para SUNAT).
 *
 * Reglas:
 *   - No se modifica una PreFactura ANULADA.
 *   - No se modifica si su CxC ya tiene cobros registrados: cambiar el TC de una deuda
 *     con dinero movido descuadraría cobros vs. CxC (mismo criterio que reactivar/regenerar).
 */
async function actualizarTipoCambio(id, tipoCambio, usuarioId) {
  try {
    const tc = Number(tipoCambio);
    if (!tc || tc <= 0) {
      throw new ValidationError("El tipo de cambio debe ser un número mayor a cero");
    }

    const preFactura = await prisma.preFactura.findUnique({
      where: { id },
      include: { cuentaPorCobrar: true },
    });
    if (!preFactura) throw new NotFoundError("PreFactura no encontrada");

    if (Number(preFactura.estadoId) === ESTADO_PREFACTURA.ANULADA) {
      throw new ValidationError("No se puede modificar el tipo de cambio de una PreFactura anulada");
    }

    const montoPagado = Number(preFactura.cuentaPorCobrar?.montoPagado || 0);
    if (montoPagado > 0) {
      throw new ValidationError(
        `No se puede modificar el tipo de cambio: la CxC ya tiene cobros registrados (${montoPagado.toFixed(2)})`
      );
    }

    const actualizada = await prisma.preFactura.update({
      where: { id },
      data: {
        tipoCambio: tc,
        fechaActualizacion: new Date(),
        actualizadoPor: usuarioId,
      },
      select: { id: true, tipoCambio: true },
    });

    return {
      id: actualizada.id,
      tipoCambioAnterior: Number(preFactura.tipoCambio || 0),
      tipoCambioNuevo: Number(actualizada.tipoCambio),
    };
  } catch (err) {
    if (err instanceof ValidationError || err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
}

async function exportarRegistroVentasSUNAT(empresaId, periodoContableId, incluirSaldosIniciales = false) {
  try {
    // Obtener empresa y periodo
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

    // Obtener PreFacturas facturadas del periodo
    const preFacturas = await prisma.preFactura.findMany({
      where: {
        empresaId,
        periodoContableId,
        facturado: true,
        esGerencial: false,
        estadoId: { in: [95, 96, 97, 98] },
        ...filtroTipoDocumento
      },
      include: {
        cliente: {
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
        }
      },
      orderBy: [
        { fechaFacturacion: 'asc' },
        { numCorreDocFinal: 'asc' }
      ]
    });

    // Filtrar solo documentos oficiales SUNAT: Factura (01), Boleta (03), NC (07), ND (08)
    let documentosOficialesSunat = preFacturas.filter(pf => {
      const codigo = pf.tipoDocumentoFinal?.codigoSunat;
      return codigo === "01" || codigo === "03" || codigo === "07" || codigo === "08";
    });

    // Ordenar por fecha de emisión del comprobante (fechaFacturacion) ASC.
    // fechaDocumento es la fecha interna de la PreFactura; SUNAT exige la del comprobante emitido.
    documentosOficialesSunat = documentosOficialesSunat.sort((a, b) => {
      const fechaA = a.fechaFacturacion ? new Date(a.fechaFacturacion).getTime() : 0;
      const fechaB = b.fechaFacturacion ? new Date(b.fechaFacturacion).getTime() : 0;
      return fechaA - fechaB;
    });

    // Generar líneas del TXT
    const lineas = [];
    let correlativo = 1;

    for (const pf of documentosOficialesSunat) {
      // Fecha de emisión = fechaFacturacion (comprobante emitido), NO fechaDocumento (PreFactura interna).
      // Es lo que SUNAT exige en el campo 4 del formato 14.1.
      const fechaDoc = pf.fechaFacturacion ? new Date(pf.fechaFacturacion) : null;
      const fechaCont = pf.fechaContable ? new Date(pf.fechaContable) : null;
      
      if (!fechaDoc || !fechaCont) {
        continue;
      }
      
      const periodo = `${fechaCont.getFullYear()}${String(fechaCont.getMonth() + 1).padStart(2, '0')}00`;
      const correlativoStr = `M${String(correlativo).padStart(9, '0')}`;
      const fechaEmision = `${String(fechaDoc.getDate()).padStart(2, '0')}/${String(fechaDoc.getMonth() + 1).padStart(2, '0')}/${fechaDoc.getFullYear()}`;
      const fechaVenc = pf.fechaVencimiento ? (() => { const fv = new Date(pf.fechaVencimiento); return `${String(fv.getDate()).padStart(2, '0')}/${String(fv.getMonth() + 1).padStart(2, '0')}/${fv.getFullYear()}`; })() : "";
      const fechaContable = `${String(fechaCont.getDate()).padStart(2, '0')}/${String(fechaCont.getMonth() + 1).padStart(2, '0')}/${fechaCont.getFullYear()}`;

      const tipoDocCodigo = pf.tipoDocumentoFinal?.codigoSunat || "";
      const serie = pf.numSerieDocFinal || "";
      const numero = pf.numCorreDocFinal || "";
      const tipoDocCliente = pf.cliente?.tipoDocumento?.codSunat || "";
      const nroDocCliente = pf.cliente?.numeroDocumento || "";
      const razonSocialCliente = pf.cliente?.razonSocial || "";

      // ============================================================
      // CONVERSIÓN A SOLES PARA REPORTE SUNAT
      // Todos los montos deben reportarse en PEN según normativa SUNAT.
      // El TC efectivo se obtiene de la función centralizada:
      // - NC/ND: TC del documento afectado (fechaDcmtoAfectoNCND)
      // - FAC/BV: TC propio (tipoCambio)
      // ============================================================
      const { tc: tcEfectivo } = obtenerTipoCambioEfectivo(pf);
      
      // Convertir montos a soles usando el TC efectivo
      let subtotalPEN = Number(pf.subtotal || 0) * tcEfectivo;
      let totalDescuentosPEN = Number(pf.totalDescuentos || 0) * tcEfectivo;
      let totalIGVPEN = Number(pf.totalIGV || 0) * tcEfectivo;
      let totalPEN = Number(pf.total || 0) * tcEfectivo;
      
      // Si es Nota de Crédito (07), los montos deben ser negativos
      if (tipoDocCodigo === "07") {
        subtotalPEN = Math.abs(subtotalPEN) * -1;
        totalDescuentosPEN = Math.abs(totalDescuentosPEN) * -1;
        totalIGVPEN = Math.abs(totalIGVPEN) * -1;
        totalPEN = Math.abs(totalPEN) * -1;
      }
      
      // ═══════════════════════════════════════════════════════════════════════════
      // CLASIFICACIÓN TRIBUTARIA PARA REGISTRO DE VENTAS SUNAT (Formato 14.1)
      // ═══════════════════════════════════════════════════════════════════════════
      // Se utilizan DOS campos para clasificar correctamente las operaciones:
      // 1. tipoOperacionSunat: Define el tipo de operación (PRIORIDAD para Exportación)
      // 2. tipoAfectacionIGV: Define el tratamiento del IGV (catálogo 07 SUNAT)
      //
      // REGLAS DE CLASIFICACIÓN (según normativa SUNAT):
      // ┌──────────────────────────┬──────────────────────────────────────────────┐
      // │  Tipo Operación SUNAT    │  Columnas PLE 14.1                           │
      // ├──────────────────────────┼──────────────────────────────────────────────┤
      // │ 02XX (Exportación)       │  EXPORTACIÓN = monto                         │
      // │                          │  EXONERADO = 0.00 (no duplicar)              │
      // │                          │  BASE GRAVADA = 0.00                         │
      // ├──────────────────────────┼──────────────────────────────────────────────┤
      // │ 0101 (Venta Interna)     │  Según Tipo Afectación IGV:                  │
      // │   + Afectación 10-17     │    BASE GRAVADA = subtotal, IGV = calculado  │
      // │   + Afectación 20-21     │    EXONERADO = subtotal                      │
      // │   + Afectación 30-36     │    INAFECTO = subtotal                       │
      // └──────────────────────────┴──────────────────────────────────────────────┘
      //
      // IMPORTANTE: La columna EXPORTACIÓN se determina ÚNICAMENTE por el
      // Tipo de Operación SUNAT (02XX), independientemente del Tipo de Afectación IGV.
      // Esto evita duplicación entre EXPORTACIÓN y EXONERADO.
      // ═══════════════════════════════════════════════════════════════════════════

      const codigoAfectacionIGV = pf.tipoAfectacionIGV?.codigo || "";
      const codigoOperacionSunat = pf.tipoOperacionSunat?.codigo || "";

      // EXPORTACIÓN: Determinada por Tipo de Operación SUNAT (códigos 02XX)
      // Incluye: 0200 (Bienes), 0201-0208 (Servicios)
      const esExportacion = codigoOperacionSunat.startsWith("02");
      const valorExportacion = esExportacion ? totalPEN.toFixed(2) : "0.00";

      // BASE IMPONIBLE GRAVADA: Códigos 10-17 (operaciones gravadas con IGV)
      // Solo aplica para ventas internas (NO exportaciones)
      const esGravado = ["10", "11", "12", "13", "14", "15", "16", "17"].includes(codigoAfectacionIGV);
      const baseGravada = esGravado && !esExportacion ? subtotalPEN.toFixed(2) : "0.00";

      // EXONERADO: Códigos 20 (exonerado oneroso) o 21 (exonerado gratuito)
      // NUNCA debe incluir exportaciones (para evitar duplicación)
      const esExonerado = ["20", "21"].includes(codigoAfectacionIGV) && !esExportacion;
      const exonerado = esExonerado ? subtotalPEN.toFixed(2) : "0.00";

      // INAFECTO: Códigos 30-36 (operaciones inafectas)
      // Solo aplica para ventas internas (NO exportaciones)
      const esInafecto = ["30", "31", "32", "33", "34", "35", "36"].includes(codigoAfectacionIGV);
      const inafecto = esInafecto && !esExportacion ? subtotalPEN.toFixed(2) : "0.00";

      // Otros campos del reporte
      const descuentoBI = totalDescuentosPEN.toFixed(2);
      const igv = esGravado && !esExportacion ? totalIGVPEN.toFixed(2) : "0.00";  // IGV solo para gravados internos
      const total = totalPEN.toFixed(2);
      const moneda = pf.moneda?.codigoSunat || "PEN";  // Moneda original del documento
      const tipoCambio = tcEfectivo.toFixed(3);  // TC efectivo (NC/ND: del doc afectado; FAC/BV: propio)

      // Documento modificado (para NC/ND)
      const esNCND = ["07", "08"].includes(tipoDocCodigo);
      const fechaDocMod = esNCND && pf.fechaDcmtoAfectoNCND ? (() => { const fdm = new Date(pf.fechaDcmtoAfectoNCND); return `${String(fdm.getDate()).padStart(2, '0')}/${String(fdm.getMonth() + 1).padStart(2, '0')}/${fdm.getFullYear()}`; })() : "";
      const tipoDocMod = esNCND && pf.dcmtoAfectoNCND ? pf.dcmtoAfectoNCND.tipoDocumentoFinal?.codigoSunat || "" : "";
      const serieDocMod = esNCND && pf.dcmtoAfectoNCND ? pf.dcmtoAfectoNCND.numSerieDocFinal || "" : "";
      const nroDocMod = esNCND && pf.dcmtoAfectoNCND ? pf.dcmtoAfectoNCND.numCorreDocFinal || "" : "";

      const contratoId = pf.contratoServicioId || "";
      const indDetraccion = pf.aplicaDetraccion ? "1" : "";

      // Estado SUNAT
      const estadoId = Number(pf.estadoId);
      const estadoSunat = [95, 96, 97, 98].includes(estadoId) ? "1" : ([47, 99].includes(estadoId) ? "2" : "");

      // ═══════════════════════════════════════════════════════════════════════════
      // CONSTRUCCIÓN DE LÍNEA TXT - REGISTRO DE VENTAS SUNAT (Formato 14.1)
      // ═══════════════════════════════════════════════════════════════════════════
      // Estructura de 38 campos separados por pipe (|):
      // Campos 1-6:   Periodo, correlativo, fechas
      // Campos 7-14:  Tipo doc, serie, número, datos del cliente
      // Campos 15-27: MONTOS TRIBUTARIOS (todos en PEN):
      //   15: Valor Exportación (solo código afectación 40 + operación 02XX)
      //   16: Base Imponible Gravada (códigos 10-17)
      //   17: Descuento Base Imponible
      //   18: IGV (solo para operaciones gravadas)
      //   19: Descuento IGV
      //   20: Exonerado (códigos 20-21, NUNCA exportación)
      //   21: Inafecto (códigos 30-36)
      //   22: ISC
      //   23: Base Imponible Arroz Pilado
      //   24: IGV Arroz Pilado
      //   25: ICBPER
      //   26: Otros Tributos
      //   27: Total
      // Campos 28-29: Moneda, Tipo Cambio
      // Campos 30-33: Documento modificado (NC/ND)
      // Campos 34-38: Contrato, detracción, estado, campos libres
      // ═══════════════════════════════════════════════════════════════════════════
      const linea = [
        periodo, correlativoStr, correlativoStr, fechaEmision, fechaVenc, fechaContable,
        tipoDocCodigo, serie, "", numero, numero,
        tipoDocCliente, nroDocCliente, razonSocialCliente,
        valorExportacion,  // 15: Exportación (40 + 02XX)
        baseGravada,       // 16: Base Gravada (10-17)
        descuentoBI,       // 17: Descuento BI
        igv,               // 18: IGV
        "0.00",            // 19: Descuento IGV
        exonerado,         // 20: Exonerado (20-21, NO exportación)
        inafecto,          // 21: Inafecto (30-36)
        "0.00",            // 22: ISC
        "0.00",            // 23: Base Arroz Pilado
        "0.00",            // 24: IGV Arroz Pilado
        "0.00",            // 25: ICBPER
        "0.00",            // 26: Otros Tributos
        total,             // 27: Total
        moneda, tipoCambio,
        fechaDocMod, tipoDocMod, serieDocMod, nroDocMod,
        contratoId, "", indDetraccion, estadoSunat, "", ""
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

/**
 * Entrega el XML firmado o el CDR guardados del último comprobante electrónico de la venta (se guardan al emitir con Smart PSE).
 */
const obtenerArchivoComprobante = async (preFacturaId, tipo) => {
  const comprobante = await prisma.comprobanteElectronico.findFirst({
    where: { preFacturaId },
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  if (!comprobante) throw new NotFoundError('La venta no tiene comprobante electrónico generado.');
  return emisionComprobanteService.obtenerArchivo(Number(comprobante.id), String(tipo).toLowerCase());
};

// ════════════════════════════════════════════════════════════
// ANTICIPOS DE CLIENTES
// ════════════════════════════════════════════════════════════
// Un anticipo es una PreFactura marcada esAnticipo (producto "ANTICIPO DE CLIENTES", cuenta 122101) que se cobra por Tesorería
// (DEBE caja o banco / HABER 122101 por el total). La factura final por el total del comprobante descuenta cada anticipo con una
// línea NEGATIVA (base del anticipo, editable). Cada anticipo se aplica completo a UNA sola factura final; una final puede
// descontar varios. La línea negativa usa el mismo producto del anticipo y un precio unitario negativo.
const numeroVisiblePF = (pf) => pf.numeroDocumentoFinal || pf.numeroDocumento || String(pf.id);

/** Reglas de la factura final: sin CxC ni asientos (se generan DESPUÉS de aplicar o revertir anticipos). */
const validarFinalAnticiposSinDocumentos = (final) => {
  if (final.esAnticipo) throw new ValidationError("Un anticipo no puede descontar otros anticipos: use una factura final.");
  if (Number(final.estadoId) === ESTADO_PREFACTURA.ANULADA) throw new ValidationError("La venta está anulada.");
  if (esPreFacturaNotaCredito(final) || Number(final.tipoDocumentoFinalId || final.tipoDocumentoId) === Number(TIPO_DOC_ID.NOTA_DEBITO)) {
    throw new ValidationError("Una nota de crédito o de débito no puede descontar anticipos.");
  }
  if (final.cuentaPorCobrar) {
    throw new ValidationError(
      "La venta ya tiene cuenta por cobrar: elimínela antes de aplicar o revertir anticipos y vuélvala a generar después (su monto cambia).",
    );
  }
  if ((final.asientosContables || []).length > 0) {
    throw new ValidationError("La venta ya tiene asientos contables: elimínelos antes de aplicar o revertir anticipos.");
  }
  if ((final.comprobantesElectronicos || []).length > 0) {
    throw new ValidationError("La venta ya tiene comprobante electrónico: no se pueden cambiar los anticipos descontados.");
  }
};

const recalcularTotalesFinalAnticipos = async (tx, preFacturaId) => {
  const totales = await calcularTotalesEImpuestos(preFacturaId, tx);
  if (Number(totales.total) < 0) {
    throw new ValidationError(
      `Los anticipos superan el total de la venta (queda ${Number(totales.total).toFixed(2)}). Revise los importes.`,
    );
  }
  await tx.preFactura.update({ where: { id: preFacturaId }, data: totales });
  return totales;
};

const includeFinalAnticipos = {
  cuentaPorCobrar: { select: { id: true } },
  asientosContables: { select: { id: true } },
  comprobantesElectronicos: { select: { id: true } },
};

/**
 * Anticipos que se pueden descontar en una factura final: mismo cliente, empresa y moneda, ya cobrados y sin aplicar.
 * Devuelve también los ya aplicados a esta venta.
 */
const listarAnticiposDisponibles = async (preFacturaId) => {
  const final = await prisma.preFactura.findUnique({
    where: { id: preFacturaId },
    select: { id: true, empresaId: true, clienteId: true, monedaId: true },
  });
  if (!final) throw new NotFoundError("PreFactura no encontrada");

  const resumir = (a) => ({
    id: a.id,
    numero: numeroVisiblePF(a),
    fechaDocumento: a.fechaDocumento,
    subtotal: Number(a.subtotal || 0),
    totalIGV: Number(a.totalIGV || 0),
    total: Number(a.total || 0),
    simboloMoneda: a.moneda?.simbolo || "",
  });

  const [disponibles, aplicados] = await Promise.all([
    prisma.preFactura.findMany({
      where: {
        esAnticipo: true,
        preFacturaFinalAnticipoId: null,
        id: { not: final.id },
        empresaId: final.empresaId,
        clienteId: final.clienteId,
        monedaId: final.monedaId,
        estadoId: { not: ESTADO_PREFACTURA.ANULADA },
        cuentaPorCobrar: { is: { saldoPendiente: { lte: 0.005 } } },
      },
      include: { moneda: true },
      orderBy: [{ fechaDocumento: "asc" }, { id: "asc" }],
    }),
    prisma.preFactura.findMany({
      where: { preFacturaFinalAnticipoId: final.id },
      include: { moneda: true },
      orderBy: { id: "asc" },
    }),
  ]);
  return { disponibles: disponibles.map(resumir), aplicados: aplicados.map(resumir) };
};

/**
 * Descuenta anticipos en una factura final: crea una línea negativa por anticipo y recalcula los totales.
 */
const aplicarAnticipos = async (preFacturaFinalId, anticipoIds) => {
  try {
    const ids = [...new Set((anticipoIds || []).map(Number).filter(Boolean))];
    if (ids.length === 0) throw new ValidationError("Seleccione al menos un anticipo para aplicar.");

    return await prisma.$transaction(async (tx) => {
      const final = await tx.preFactura.findUnique({ where: { id: preFacturaFinalId }, include: includeFinalAnticipos });
      if (!final) throw new NotFoundError("PreFactura no encontrada");
      validarFinalAnticiposSinDocumentos(final);

      const anticipos = await tx.preFactura.findMany({
        where: { id: { in: ids } },
        include: { cuentaPorCobrar: true, detalles: { orderBy: { id: "asc" }, take: 1 } },
      });
      if (anticipos.length !== ids.length) throw new NotFoundError("Alguno de los anticipos seleccionados no existe.");

      for (const a of anticipos) {
        const n = numeroVisiblePF(a);
        if (!a.esAnticipo) throw new ValidationError(`El documento ${n} no está marcado como anticipo.`);
        if (Number(a.estadoId) === ESTADO_PREFACTURA.ANULADA) throw new ValidationError(`El anticipo ${n} está anulado.`);
        if (a.preFacturaFinalAnticipoId) throw new ValidationError(`El anticipo ${n} ya fue descontado en otra factura final.`);
        if (Number(a.empresaId) !== Number(final.empresaId)) throw new ValidationError(`El anticipo ${n} es de otra empresa.`);
        if (Number(a.clienteId) !== Number(final.clienteId)) throw new ValidationError(`El anticipo ${n} es de otro cliente.`);
        if (Number(a.monedaId) !== Number(final.monedaId)) throw new ValidationError(`El anticipo ${n} está en otra moneda.`);
        if (!a.cuentaPorCobrar || Number(a.cuentaPorCobrar.saldoPendiente) > 0.005) {
          throw new ValidationError(`El anticipo ${n} aún no está cobrado por Tesorería: cóbrelo antes de descontarlo.`);
        }
        if (!a.detalles[0]) throw new ValidationError(`El anticipo ${n} no tiene líneas.`);
        const base = redondear2NC(a.subtotal);
        if (!(base > 0)) throw new ValidationError(`El anticipo ${n} no tiene un importe válido.`);

        const linea = a.detalles[0];
        await tx.detallePreFactura.create({
          data: {
            preFacturaId: final.id,
            productoId: linea.productoId,
            cantidad: 1,
            precioUnitario: -base,
            tipoAfectacionIGVId: linea.tipoAfectacionIGVId,
          },
        });
        await tx.preFactura.update({ where: { id: a.id }, data: { preFacturaFinalAnticipoId: final.id } });
      }

      const totales = await recalcularTotalesFinalAnticipos(tx, final.id);
      return { preFacturaId: final.id, anticiposAplicados: ids.length, subtotal: totales.subtotal, totalIGV: totales.totalIGV, total: totales.total };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
    if (err.code && err.code.startsWith("P")) throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Revierte los anticipos descontados en una factura final: borra una línea negativa por anticipo (la del mismo producto),
 * libera los anticipos y recalcula los totales.
 */
const revertirAnticipos = async (preFacturaFinalId) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const final = await tx.preFactura.findUnique({
        where: { id: preFacturaFinalId },
        include: { ...includeFinalAnticipos, anticiposAplicados: { include: { detalles: { orderBy: { id: "asc" }, take: 1 } } } },
      });
      if (!final) throw new NotFoundError("PreFactura no encontrada");
      if (final.anticiposAplicados.length === 0) throw new ValidationError("La venta no tiene anticipos aplicados.");
      validarFinalAnticiposSinDocumentos(final);

      for (const a of final.anticiposAplicados) {
        const productoId = a.detalles[0]?.productoId;
        const lineaNegativa = productoId
          ? await tx.detallePreFactura.findFirst({
              where: { preFacturaId: final.id, productoId, precioUnitario: { lt: 0 } },
              orderBy: { id: "asc" },
            })
          : null;
        if (lineaNegativa) await tx.detallePreFactura.delete({ where: { id: lineaNegativa.id } });
        await tx.preFactura.update({ where: { id: a.id }, data: { preFacturaFinalAnticipoId: null } });
      }

      const totales = await recalcularTotalesFinalAnticipos(tx, final.id);
      return { preFacturaId: final.id, anticiposRevertidos: final.anticiposAplicados.length, total: totales.total };
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
    if (err.code && err.code.startsWith("P")) throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

export default {
  obtenerArchivoComprobante,
  listar,
  listarDetalleExportacion,
  obtenerPorId,
  obtenerTodos,
  obtenerPorCliente,
  obtenerPorCotizacion,
  crear,
  actualizar,
  eliminar,
  partirPreFactura,
  facturarPreFacturaNegra,
  facturarPreFacturaBlanca,
  generarComprobanteElectronico, // ⭐ NUEVO
  anular,
  aprobar,
  reactivarDocumentoPreFactura, // ⭐ NUEVO
  generarBorradorAsiento,
  guardarAsientoContable,
  eliminarAsientoContable,
  generarKardex,
  regenerarKardex,
  despacharStock,
  eliminarKardexVenta,
  actualizarTipoOperacionSunatMasivo,
  actualizarTipoAfectacionIGVMasivo,
  actualizarUnidadNegocioMasivo,
  actualizarTipoCambio,
  calcularTotalesEImpuestos, // ⭐ AGREGAR
  exportarRegistroVentasSUNAT, // ⭐ NUEVO
  aplicarNotaCredito,
  revertirNotaCredito,
  listarAnticiposDisponibles,
  aplicarAnticipos,
  revertirAnticipos,
  obtenerEstadoAplicacionNotaCredito,
};