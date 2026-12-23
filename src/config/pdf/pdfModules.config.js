/**
 * pdfModules.config.js - Configuración centralizada del sistema PDF V2
 * C:\Proyectos\megui\erp\erp-pesquera-backend\src\config\pdf\pdfModules.config.js
 * AGREGAR NUEVO MÓDULO: Copiar un elemento existente y ajustar valores
 * Tiempo: 30 segundos
 */

const PDF_MODULES_CONFIG = {
  "temporada-pesca": {
    uploadPath: "uploads/pdf-system/temporada-pesca",
    oldPaths: ["/uploads/resoluciones-temporada/"],
    apiEndpoint: "/api/pdf/temporada-pesca",
    maxFileSize: 10 * 1024 * 1024, // 10MB
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "TemporadaPesca",
      field: "urlResolucionPdf",
    },
  },

  "novedad-pesca-consumo": {
    uploadPath: "uploads/pdf-system/novedad-pesca-consumo",
    oldPaths: ["/uploads/resoluciones-novedad/"],
    apiEndpoint: "/api/pdf/novedad-pesca-consumo",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "NovedadPescaConsumo",
      field: "urlResolucionPdf",
    },
  },


  "faena-pesca-consumo": {
    uploadPath: "uploads/pdf-system/faena-pesca-consumo",
    oldPaths: [],
    apiEndpoint: "/api/pdf/faena-pesca-consumo",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "FaenaPescaConsumo",
      field: "urlInformeFaena",
    },
  },

  "tesoreria-prestamos-principal": {
    uploadPath: "uploads/pdf-system/tesoreria-prestamos-principal",
    oldPaths: [],
    apiEndpoint: "/api/pdf/tesoreria-prestamos-principal",
    maxFileSize: 20 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "PrestamoBancario",
      field: "urlDocumentoPDF",
    },
  },

  "tesoreria-prestamos-adicional": {
    uploadPath: "uploads/pdf-system/tesoreria-prestamos-adicional",
    oldPaths: [],
    apiEndpoint: "/api/pdf/tesoreria-prestamos-adicional",
    maxFileSize: 20 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "PrestamoBancario",
      field: "urlDocAdicionalPDF",
    },
  },

  "requerimiento-compra": {
    uploadPath: "uploads/pdf-system/requerimientos",
    oldPaths: ["/uploads/requerimientos-compra/"],
    apiEndpoint: "/api/pdf/requerimiento-compra",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "RequerimientoCompra",
      field: "urlReqCompraPdf",
    },
  },

  "orden-compra": {
    uploadPath: "uploads/pdf-system/ordenes-compra",
    oldPaths: ["/uploads/ordenes-compra/"],
    apiEndpoint: "/api/pdf/orden-compra",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "OrdenCompra",
      field: "urlOrdenCompraPdf",
    },
  },

  "orden-compra-comprobante-proveedor": {
    uploadPath: "uploads/pdf-system/orden-compra-comprobante-proveedor",
    oldPaths: [],
    apiEndpoint: "/api/pdf/orden-compra-comprobante-proveedor",
    maxFileSize: 20 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "OrdenCompra",
      field: "urlDocumentoRef",
    },
  },

  "cotizacion-ventas": {
    uploadPath: "uploads/pdf-system/cotizaciones-ventas",
    oldPaths: ["/uploads/cotizaciones-ventas/"],
    apiEndpoint: "/api/pdf/cotizacion-ventas",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "CotizacionVentas",
      field: "urlCotizacionPdf",
    },
  },

  "detalle-cala-especie": {
    uploadPath: "uploads/pdf-system/detalle-cala-especie",
    oldPaths: [],
    apiEndpoint: "/api/pdf/detalle-cala-especie",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetalleCalaEspecie",
      field: "urlDatosCala",
    },
  },
  "detalle-cala-pesca-consumo": {
    uploadPath: "uploads/pdf-system/detalle-cala-pesca-consumo",
    oldPaths: [],
    apiEndpoint: "/api/pdf/detalle-cala-pesca-consumo",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetCalaPescaConsumo",
      field: "urlDatosCala",
    },
  },
  "pre-factura": {
    uploadPath: "uploads/pdf-system/pre-facturas",
    oldPaths: ["/uploads/pre-facturas/"],
    apiEndpoint: "/api/pdf/pre-factura",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "PreFactura",
      field: "urlPreFacturaPdf",
    },
  },

  "movimiento-almacen": {
    uploadPath: "uploads/pdf-system/movimientos-almacen",
    oldPaths: ["/uploads/movimientos-almacen/"],
    apiEndpoint: "/api/pdf/movimiento-almacen",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "MovimientoAlmacen",
      field: "urlMovimientoAlmacenPdf",
    },
  },

  "documentacion-personal": {
    uploadPath: "uploads/pdf-system/documentacion-personal",
    oldPaths: ["/uploads/documentacion-personal/"],
    apiEndpoint: "/api/pdf/documentacion-personal",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DocumentacionPersonal",
      field: "urlDocumento",
    },
  },

  "documentacion-embarcacion": {
    uploadPath: "uploads/pdf-system/documentacion-embarcacion",
    oldPaths: ["/uploads/documentacion-embarcacion/"],
    apiEndpoint: "/api/pdf/documentacion-embarcacion",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetDocEmbarcacion",
      field: "urlDocEmbarcacion",
    },
  },

  "certificados-embarcacion": {
    uploadPath: "uploads/pdf-system/certificados-embarcacion",
    oldPaths: ["/uploads/certificados-embarcacion/"],
    apiEndpoint: "/api/pdf/certificados-embarcacion",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "Embarcacion",
      field: "urlFotoEmbarcacion",
    },
  },

  "fichas-tecnicas": {
    uploadPath: "uploads/pdf-system/fichas-tecnicas",
    oldPaths: ["/uploads/fichas-tecnicas/"],
    apiEndpoint: "/api/pdf/fichas-tecnicas",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "Producto",
      field: "urlFichaTecnica",
    },
  },

  producto: {
    uploadPath: "uploads/pdf-system/productos",
    oldPaths: ["/uploads/productos/"],
    apiEndpoint: "/api/pdf/producto",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "Producto",
      field: "urlFichaTecnica",
    },
  },

  "fichas-tecnicas-boliches": {
    uploadPath: "uploads/pdf-system/fichas-tecnicas-boliches",
    oldPaths: ["/uploads/fichas-tecnicas-boliches/"],
    apiEndpoint: "/api/pdf/fichas-tecnicas-boliches",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "BolicheRed",
      field: "urlBolicheRedPdf",
    },
  },

  "boliche-red": {
    uploadPath: "uploads/pdf-system/boliche-red",
    oldPaths: ["/uploads/boliche-red/"],
    apiEndpoint: "/api/pdf/boliche-red",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "BolicheRed",
      field: "urlBolicheRedPdf",
    },
  },

  "ot-mantenimiento-comprobante": {
    uploadPath: "uploads/pdf-system/ot-mantenimiento-comprobante",
    oldPaths: [],
    apiEndpoint: "/api/pdf/ot-mantenimiento-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendirOTMantenimiento",
      field: "urlComprobanteMovimiento",
    },
  },

  "ot-mantenimiento-operacion": {
    uploadPath: "uploads/pdf-system/ot-mantenimiento-operacion",
    oldPaths: [],
    apiEndpoint: "/api/pdf/ot-mantenimiento-operacion",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendirOTMantenimiento",
      field: "urlComprobanteOperacionMovCaja",
    },
  },

  "ot-mantenimiento-fotos-antes": {
    uploadPath: "uploads/pdf-system/ot-mantenimiento-fotos-antes",
    oldPaths: [],
    apiEndpoint: "/api/pdf/ot-mantenimiento-fotos-antes",
    maxFileSize: 20 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "OTMantenimiento",
      field: "urlFotosAntesPdf",
    },
  },

  "ot-mantenimiento-fotos-despues": {
    uploadPath: "uploads/pdf-system/ot-mantenimiento-fotos-despues",
    oldPaths: [],
    apiEndpoint: "/api/pdf/ot-mantenimiento-fotos-despues",
    maxFileSize: 20 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "OTMantenimiento",
      field: "urlFotosDespuesPdf",
    },
  },

  "ot-mantenimiento-documento": {
    uploadPath: "uploads/pdf-system/ot-mantenimiento-documento",
    oldPaths: [],
    apiEndpoint: "/api/pdf/ot-mantenimiento-documento",
    maxFileSize: 20 * 1024 * 1024,
    allowedTypes: ["application/pdf"],
    maxFiles: 1,
    database: {
      table: "OTMantenimiento",
      field: "urlOrdenTrabajoPdf",
    },
  },

  "ot-mantenimiento-presupuesto-contratista": {
    uploadPath: "uploads/pdf-system/ot-mantenimiento-presupuesto-contratista",
    oldPaths: [],
    apiEndpoint: "/api/pdf/ot-mantenimiento-presupuesto-contratista",
    maxFileSize: 20 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetContratistasOT",
      field: "urlDocumentoContratista",
    },
  },

  "datos-adicionales-oc": {
    uploadPath: "uploads/pdf-system/datos-adicionales-oc",
    oldPaths: ["/uploads/datos-adicionales-oc/"],
    apiEndpoint: "/api/pdf/datos-adicionales-oc",
    maxFileSize: 20 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 50,
    database: {
      table: "OrdenCompra",
      field: "urlDatosAdicionalesPdf",
    },
  },

  "acceso-instalacion": {
    uploadPath: "uploads/pdf-system/acceso-instalacion",
    oldPaths: ["/uploads/acceso-instalacion/"],
    apiEndpoint: "/api/pdf/acceso-instalacion",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "AccesoInstalacion",
      field: "urlDocumentoVisitante",
    },
  },

  "documento-requerido": {
    uploadPath: "uploads/pdf-system/documento-requerido",
    oldPaths: ["/uploads/documento-requerido/"],
    apiEndpoint: "/api/pdf/documento-requerido",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DocumentoRequerido",
      field: "urlDocPdf",
    },
  },

  "confirmaciones-acciones-previas": {
    uploadPath: "uploads/pdf-system/confirmaciones-acciones-previas",
    oldPaths: ["/uploads/confirmaciones-acciones-previas/"],
    apiEndpoint: "/api/pdf/confirmaciones-acciones-previas",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetAccionesPreviasFaena",
      field: "urlConfirmacionPdf",
    },
  },

  "confirmaciones-acciones-previas-consumo": {
    uploadPath: "uploads/pdf-system/confirmaciones-acciones-previas-consumo",
    oldPaths: ["/uploads/confirmaciones-acciones-previas-consumo/"],
    apiEndpoint: "/api/pdf/confirmaciones-acciones-previas-consumo",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetAccionesPreviasFaenaConsumo",
      field: "urlConfirmacionPdf",
    },
  },

  "det-movs-entrega-rendir-pesca-industrial-comprobante": {
    uploadPath:
      "uploads/pdf-system/det-movs-entrega-rendir-pesca-industrial-comprobante",
    oldPaths: [],
    apiEndpoint:
      "/api/pdf/det-movs-entrega-rendir-pesca-industrial-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendir",
      field: "urlComprobanteMovimiento",
    },
  },

  "det-movs-entrega-rendir-pesca-industrial-operacion": {
    uploadPath:
      "uploads/pdf-system/det-movs-entrega-rendir-pesca-industrial-operacion",
    oldPaths: [],
    apiEndpoint: "/api/pdf/det-movs-entrega-rendir-pesca-industrial-operacion",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendir",
      field: "urlComprobanteOperacionMovCaja",
    },
  },

  "liquidacion-entrega-rendir-pesca-industrial": {
    uploadPath:
      "uploads/pdf-system/liquidacion-entrega-rendir-pesca-industrial",
    oldPaths: [],
    apiEndpoint: "/api/pdf/liquidacion-entrega-rendir-pesca-industrial",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendir",
      field: "urlLiquidacionEntregaARendir",
    },
  },

  "det-movs-entrega-rendir-reqcompras-comprobante": {
    uploadPath:
      "uploads/pdf-system/det-movs-entrega-rendir-reqcompras-comprobante",
    oldPaths: [],
    apiEndpoint: "/api/pdf/det-movs-entrega-rendir-reqcompras-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendirCompras",
      field: "urlComprobanteMovimiento",
    },
  },

  "det-movs-entrega-rendir-reqcompras-operacion": {
    uploadPath:
      "uploads/pdf-system/det-movs-entrega-rendir-reqcompras-operacion",
    oldPaths: [],
    apiEndpoint: "/api/pdf/det-movs-entrega-rendir-reqcompras-operacion",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendirCompras",
      field: "urlComprobanteOperacionMovCaja",
    },
  },

  "det-movs-entrega-rendir-pesca-consumo-comprobante": {
    uploadPath:
      "uploads/pdf-system/det-movs-entrega-rendir-pesca-consumo-comprobante",
    oldPaths: [],
    apiEndpoint: "/api/pdf/det-movs-entrega-rendir-pesca-consumo-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntRendirPescaConsumo",
      field: "urlComprobanteMovimiento",
    },
  },
  "cotizacion-ventas-movimiento-comprobante": {
    uploadPath: "uploads/pdf-system/cotizacion-ventas-movimiento-comprobante",
    oldPaths: [],
    apiEndpoint: "/api/pdf/cotizacion-ventas-movimiento-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendirVentas",
      field: "urlComprobanteMovimiento",
    },
  },

  "cotizacion-ventas-movimiento-operacion": {
    uploadPath: "uploads/pdf-system/cotizacion-ventas-movimiento-operacion",
    oldPaths: [],
    apiEndpoint: "/api/pdf/cotizacion-ventas-movimiento-operacion",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendirVentas",
      field: "urlComprobanteOperacionMovCaja",
    },
  },

  "det-movs-entrega-rendir-pesca-consumo-operacion": {
    uploadPath:
      "uploads/pdf-system/det-movs-entrega-rendir-pesca-consumo-operacion",
    oldPaths: [],
    apiEndpoint: "/api/pdf/det-movs-entrega-rendir-pesca-consumo-operacion",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntRendirPescaConsumo",
      field: "urlComprobanteOperacionMovCaja",
    },
  },

  "det-movs-entrega-rendir-mov-almacen-comprobante": {
    uploadPath:
      "uploads/pdf-system/det-movs-entrega-rendir-mov-almacen-comprobante",
    oldPaths: [],
    apiEndpoint: "/api/pdf/det-movs-entrega-rendir-mov-almacen-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendirMovAlmacen",
      field: "urlComprobanteMovimiento",
    },
  },

  "det-movs-entrega-rendir-mov-almacen-operacion": {
    uploadPath:
      "uploads/pdf-system/det-movs-entrega-rendir-mov-almacen-operacion",
    oldPaths: [],
    apiEndpoint: "/api/pdf/det-movs-entrega-rendir-mov-almacen-operacion",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendirMovAlmacen",
      field: "urlComprobanteOperacionMovCaja",
    },
  },

  "faena-pesca-reporte-calas": {
    uploadPath: "uploads/pdf-system/faena-pesca-reporte-calas",
    oldPaths: [],
    apiEndpoint: "/pdf/faena-pesca-reporte-calas",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "FaenaPesca",
      field: "urlReporteFaenaCalas",
    },
  },

  "faena-pesca-declaracion-desembarque": {
    uploadPath: "uploads/pdf-system/faena-pesca-declaracion-desembarque",
    oldPaths: [],
    apiEndpoint: "/pdf/faena-pesca-declaracion-desembarque",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "FaenaPesca",
      field: "urlDeclaracionDesembarqueArmador",
    },
  },

  "movimiento-caja-comprobante": {
    uploadPath: "uploads/pdf-system/movimiento-caja-comprobante",
    oldPaths: [],
    apiEndpoint: "/api/pdf/movimiento-caja-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "MovimientoCaja",
      field: "urlComprobanteOperacionMovCaja", // ✅ COMPROBANTE DEL DOCUMENTO (Factura, etc.)
    },
  },

  // ❌ OBSOLETO - Usar "movimiento-caja-voucher-contable" en su lugar
  // "movimiento-caja-operacion": {
  //   uploadPath: "uploads/pdf-system/movimiento-caja-operacion",
  //   oldPaths: [],
  //   apiEndpoint: "/api/pdf/movimiento-caja-operacion",
  //   maxFileSize: 10 * 1024 * 1024,
  //   allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
  //   maxFiles: 20,
  //   database: {
  //     table: "MovimientoCaja",
  //     field: "urlDocumentoMovCaja",
  //   },
  // },

  "descarga-faena-pesca-comprobante-wincha": {
    uploadPath: "uploads/pdf-system/descarga-faena-pesca-comprobante-wincha",
    oldPaths: [],
    apiEndpoint: "/api/pdf/descarga-faena-pesca-comprobante-wincha",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DescargaFaenaPesca",
      field: "urlComprobanteWincha",
    },
  },

  "descarga-faena-consumo-comprobante-wincha": {
    uploadPath: "uploads/pdf-system/descarga-faena-consumo-comprobante-wincha",
    oldPaths: [],
    apiEndpoint: "/api/pdf/descarga-faena-consumo-comprobante-wincha",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DescargaFaenaConsumo",
      field: "urlComprobanteWincha",
    },
  },

  "contrato-servicio": {
    uploadPath: "uploads/pdf-system/contrato-servicio",
    oldPaths: [],
    apiEndpoint: "/api/pdf/contrato-servicio",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "ContratoServicio",
      field: "urlContratoPdf",
    },
  },

  "contrato-servicio-movimiento": {
    uploadPath: "uploads/pdf-system/contrato-servicio-movimiento",
    oldPaths: [],
    apiEndpoint: "/api/pdf/contrato-servicio-movimiento",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendirContratoServicios",
      field: "urlComprobanteMovimiento",
    },
  },

  // ❌ OBSOLETO - Usar "pago-cxc-voucher-consolidado" en su lugar
  // "pago-cuenta-por-cobrar": {
  //   uploadPath: "uploads/pdf-system/pago-cuenta-por-cobrar",
  //   oldPaths: [],
  //   apiEndpoint: "/api/pdf/pago-cuenta-por-cobrar",
  //   maxFileSize: 10 * 1024 * 1024,
  //   allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
  //   maxFiles: 20,
  //   database: {
  //     table: "PagoCuentaPorCobrar",
  //     field: "urlVoucherConsolidado",  // ❌ Campo no existe en schema
  //   },
  // },

  "pago-cxc-voucher-consolidado": {
    uploadPath: "uploads/pdf-system/pago-cxc-voucher-consolidado",
    oldPaths: [],
    apiEndpoint: "/api/pdf/pago-cxc-voucher-consolidado",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf"],
    maxFiles: 20,
    database: {
      table: "PagoCuentaPorCobrar",
      field: "urlVoucherOperacionConsolidado",
    },
  },

  "pago-cxc-comprobante-impuesto": {
    uploadPath: "uploads/pdf-system/pago-cxc-comprobante-impuesto",
    oldPaths: [],
    apiEndpoint: "/api/pdf/pago-cxc-comprobante-impuesto",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "PagoCuentaPorCobrar",
      field: "urlPagoImpuesto",
    },
  },

  // ════════════════════════════════════════════════════════════
  // PAGO CUENTA POR PAGAR (CxP)
  // ════════════════════════════════════════════════════════════

  "pago-cxp-voucher-consolidado": {
    uploadPath: "uploads/pdf-system/pago-cxp-voucher-consolidado",
    oldPaths: [],
    apiEndpoint: "/api/pdf/pago-cxp-voucher-consolidado",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf"],
    maxFiles: 20,
    database: {
      table: "PagoCuentaPorPagar",
      field: "urlVoucherOperacionConsolidado",
    },
  },

  "pago-cxp-comprobante-impuesto": {
    uploadPath: "uploads/pdf-system/pago-cxp-comprobante-impuesto",
    oldPaths: [],
    apiEndpoint: "/api/pdf/pago-cxp-comprobante-impuesto",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "PagoCuentaPorPagar",
      field: "urlPagoImpuesto",
    },
  },

  // ════════════════════════════════════════════════════════════
  // PAGO DE DEUDAS CON PERSONAL (pago múltiple especializado)
  // Una operación genera N PagoDeudaPersonal; el archivo se guarda en el primero
  // (entityId) y luego se copia a los demás con sincronizarAdjuntosOperacion.
  // ════════════════════════════════════════════════════════════

  "pago-deuda-personal-consolidado": {
    uploadPath: "uploads/pdf-system/pago-deuda-personal-consolidado",
    oldPaths: [],
    apiEndpoint: "/api/pdf/pago-deuda-personal-consolidado",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf"],
    maxFiles: 20,
    database: {
      table: "PagoDeudaPersonal",
      field: "urlVoucherOperacionConsolidado",
    },
  },

  // Comprobante emitido por la entidad recaudadora (p. ej. AFP) con el detalle a pagar
  "pago-deuda-personal-comprobante": {
    uploadPath: "uploads/pdf-system/pago-deuda-personal-comprobante",
    oldPaths: [],
    apiEndpoint: "/api/pdf/pago-deuda-personal-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "PagoDeudaPersonal",
      field: "urlComprobanteOperacion",
    },
  },

  // ════════════════════════════════════════════════════════════
  // PAGO DE DEUDAS TRIBUTARIAS (pago múltiple especializado)
  // Una operación genera N PagoDeudaTributaria; el archivo se guarda en el primero
  // (entityId) y luego se copia a los demás con sincronizarAdjuntosOperacion.
  // ════════════════════════════════════════════════════════════

  "pago-deuda-tributaria-consolidado": {
    uploadPath: "uploads/pdf-system/pago-deuda-tributaria-consolidado",
    oldPaths: [],
    apiEndpoint: "/api/pdf/pago-deuda-tributaria-consolidado",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf"],
    maxFiles: 20,
    database: {
      table: "PagoDeudaTributaria",
      field: "urlVoucherOperacionConsolidado",
    },
  },

  // Comprobante de retención que genera la empresa en SUNAT (E001-...): el PDF se guarda en una retención y se copia a las demás del mismo comprobante
  "retencion-comprobante": {
    uploadPath: "uploads/pdf-system/retencion-comprobante",
    oldPaths: [],
    apiEndpoint: "/api/pdf/retencion-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "Retencion",
      field: "urlComprobantePdf",
    },
  },

  // Comprobante emitido por la entidad recaudadora (p. ej. SUNAT, ESSALUD) con el detalle a pagar
  "pago-deuda-tributaria-comprobante": {
    uploadPath: "uploads/pdf-system/pago-deuda-tributaria-comprobante",
    oldPaths: [],
    apiEndpoint: "/api/pdf/pago-deuda-tributaria-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "PagoDeudaTributaria",
      field: "urlComprobanteOperacion",
    },
  },

  // ════════════════════════════════════════════════════════════
  // PAGO DE CUOTAS DE PRÉSTAMO (operación especializada de Caja)
  // Una operación genera N PagoCuotaPrestamo; el archivo se guarda en el primero
  // (entityId) y luego se copia a los demás con sincronizarAdjuntosOperacion.
  // ════════════════════════════════════════════════════════════

  "pago-cuota-prestamo-consolidado": {
    uploadPath: "uploads/pdf-system/pago-cuota-prestamo-consolidado",
    oldPaths: [],
    apiEndpoint: "/api/pdf/pago-cuota-prestamo-consolidado",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf"],
    maxFiles: 20,
    database: {
      table: "PagoCuotaPrestamo",
      field: "urlVoucherOperacionConsolidado",
    },
  },

  // Comprobante emitido por el banco o la entidad financiera con el detalle de lo pagado
  "pago-cuota-prestamo-comprobante": {
    uploadPath: "uploads/pdf-system/pago-cuota-prestamo-comprobante",
    oldPaths: [],
    apiEndpoint: "/api/pdf/pago-cuota-prestamo-comprobante",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "PagoCuotaPrestamo",
      field: "urlComprobanteOperacion",
    },
  },

  // ❌ DUPLICADO - Usar "movimiento-caja-operacion" en su lugar
  // "movimiento-caja": {
  //   uploadPath: "uploads/pdf-system/movimiento-caja",
  //   oldPaths: [],
  //   apiEndpoint: "/api/pdf/movimiento-caja",
  //   maxFileSize: 10 * 1024 * 1024,
  //   allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
  //   maxFiles: 20,
  //   database: {
  //     table: "MovimientoCaja",
  //     field: "urlDocumentoMovCaja",
  //   },
  // },

  // ❌ DUPLICADO - Usar "movimiento-caja-operacion" en su lugar
  // "voucher-contable-movimiento": {
  //   uploadPath: "uploads/pdf-system/voucher-contable-movimiento",
  //   oldPaths: [],
  //   apiEndpoint: "/api/pdf/voucher-contable-movimiento",
  //   maxFileSize: 10 * 1024 * 1024,
  //   allowedTypes: ["application/pdf"],
  //   maxFiles: 20,
  //   database: {
  //     table: "MovimientoCaja",
  //     field: "urlDocumentoMovCaja",
  //   },
  // },

  "movimiento-caja-voucher-individual": {
    uploadPath: "uploads/pdf-system/movimiento-caja-voucher-individual",
    oldPaths: [],
    apiEndpoint: "/api/pdf/movimiento-caja-voucher-individual",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf"],
    maxFiles: 20,
    database: {
      table: "MovimientoCaja",
      field: "urlOperacionIndividualOperacionCaja",
    },
  },

  // ✅ Voucher contable de MovimientoCaja (generado automáticamente con asientos)
  "movimiento-caja-voucher-contable": {
    uploadPath: "uploads/pdf-system/movimiento-caja-voucher-contable",
    oldPaths: ["uploads/pdf-system/voucher-contable"],  // ✅ Ruta antigua para compatibilidad
    apiEndpoint: "/api/pdf/movimiento-caja-voucher-contable",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf"],
    maxFiles: 1,
    database: {
      table: "MovimientoCaja",
      field: "urlDocumentoMovCaja",  // ✅ Campo correcto
    },
  },

  // ✅ Comprobante de operación de la asignación (DetMovsEntregaRendir).
  // Ruta ÚNICA compartida por el voucher que genera la Entrega de Fondos (Tesorería) y por
  // PdfComprobanteOperacionDetMovCard (Rendición de Gastos), para que ambos vean el mismo archivo.
  "det-movs-entrega-rendir-operacion": {
    uploadPath: "uploads/pdf-system/det-movs-entrega-rendir-operacion",
    oldPaths: [],
    apiEndpoint: "/api/pdf/det-movs-entrega-rendir-operacion",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 20,
    database: {
      table: "DetMovsEntregaRendir",
      field: "urlComprobanteOperacionMovCaja",
    },
  },

  // Liquidación de pesca consumo de una embarcación (PDF generado y guardado con la liquidación)
  "liquidacion-pesca-consumo": {
    uploadPath: "uploads/pdf-system/liquidacion-pesca-consumo",
    oldPaths: [],
    apiEndpoint: "/api/pdf/liquidacion-pesca-consumo",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf"],
    maxFiles: 1,
    database: {
      table: "LiquidacionPescaConsumo",
      field: "urlLiquidacionPdf",
    },
  },

  // Solicitud de préstamo al personal firmada por el trabajador (con huella): se adjunta el escaneo
  "prestamo-personal-solicitud": {
    uploadPath: "uploads/pdf-system/prestamo-personal-solicitud",
    oldPaths: [],
    apiEndpoint: "/api/pdf/prestamo-personal-solicitud",
    maxFileSize: 10 * 1024 * 1024,
    allowedTypes: ["application/pdf", "image/jpeg", "image/png"],
    maxFiles: 5,
    database: {
      table: "PrestamoPersonal",
      field: "urlSolicitudFirmadaPdf",
    },
  },
};

export function getModuleConfig(moduleName) {
  const config = PDF_MODULES_CONFIG[moduleName];
  if (!config) {
    throw new Error(
      `Módulo PDF '${moduleName}' no configurado en pdfModules.config.js`,
    );
  }
  return config;
}

export function getAllModules() {
  return Object.keys(PDF_MODULES_CONFIG);
}

export default PDF_MODULES_CONFIG;
