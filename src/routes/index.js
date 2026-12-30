import express from 'express';
import movimientoCajaRoutes from './FlujoCaja/movimientoCaja.routes.js';
import cuentaCorrienteRoutes from './FlujoCaja/cuentaCorriente.routes.js';
import saldoCuentaCorrienteRoutes from './FlujoCaja/saldoCuentaCorriente.routes.js';
import reporteMovimientoFondosRoutes from './FlujoCaja/reporteMovimientoFondos.routes.js';
import reemplazoProductoRoutes from './Maestros/reemplazoProducto.routes.js';
import estadoCuentaProveedoresMantenimientoRoutes from './Mantenimiento/estadoCuentaProveedoresMantenimiento.routes.js';
import configuracionCuentaContableRoutes from './FlujoCaja/configuracionCuentaContable.routes.js';
import asientoContableInterfazRoutes from './FlujoCaja/asientoContableInterfaz.routes.js';
import bancoRoutes from './FlujoCaja/banco.routes.js';
import tipoCuentaCorrienteRoutes from './FlujoCaja/tipoCuentaCorriente.routes.js';
import planCuentasContableRoutes from './Contabilidad/planCuentasContable.routes.js';
import periodoContableRoutes from './Contabilidad/periodoContable.routes.js';
import asientoContableRoutes from './Contabilidad/asientoContable.routes.js';
import diarioContableRoutes from './Contabilidad/diarioContable.routes.js';
import configuracionCuentaContableContabilidadRoutes from './Contabilidad/configuracionCuentaContable.routes.js';
import enumsContabilidadRoutes from './Contabilidad/enumsContabilidad.routes.js';
import documentosOrigenRoutes from './Contabilidad/documentosOrigen.routes.js';
import tipoAfectacionIGVRoutes from './FacturacionElectronica/tipoAfectacionIGV.routes.js';
import tipoOperacionSunatRoutes from './FacturacionElectronica/tipoOperacionSunat.routes.js';
import comprobanteElectronicoRoutes from './FacturacionElectronica/comprobanteElectronico.routes.js';
import resumenSunatRoutes from './FacturacionElectronica/resumenSunat.routes.js';
import cuentaPorCobrarRoutes from './CuentasPorCobrarPagar/cuentaPorCobrar.routes.js';
import cuentaPorPagarRoutes from './CuentasPorCobrarPagar/cuentaPorPagar.routes.js';
import tipoDetraccionRoutes from './Tesoreria/tipoDetraccion.routes.js';
import pagoRoutes from './CuentasPorCobrarPagar/pago.routes.js';
import flujoCajaRoutes from './Tesoreria/flujoCaja.routes.js';
import conciliacionBancariaRoutes from './Tesoreria/conciliacionBancaria.routes.js';
import prestamoBancarioRoutes from './Tesoreria/prestamoBancario.routes.js';
import atenderAsignacionRoutes from "./Tesoreria/atenderAsignacion.routes.js";
import inversionFinancieraRoutes from './Tesoreria/inversionFinanciera.routes.js';
import pendientesRoutes from './Tesoreria/pendientes.routes.js';
import letraCambioRoutes from './LetrasCambio/letraCambio.routes.js';
import mayorContableRoutes from './Contabilidad/mayorContable.routes.js';
import libroCajaBancosRoutes from './Contabilidad/libroCajaBancos.routes.js';
import balanceComprobacionRoutes from './Contabilidad/balanceComprobacion.routes.js';
import presupuestoRoutes from './Presupuestos/presupuesto.routes.js';
import usuarioRoutes from './Usuarios/usuario.routes.js';
import authRoutes from './Usuarios/auth.routes.js'; // Rutas de autenticación de usuarios
import personalRoutes from './Usuarios/personal.routes.js';
import cargosPersonalRoutes from './Usuarios/cargosPersonal.routes.js';
import tipoLibroContableSunatRoutes from './Contabilidad/tipoLibroContableSunat.routes.js';
import tipoContratoRoutes from './Usuarios/tipoContrato.routes.js'; // CRUD profesional de TipoContrato
import tipoComisionPensionRoutes from './Usuarios/tipoComisionPension.routes.js'; // Catálogo de tipos de comisión de pensiones
import accesosUsuarioRoutes from './Usuarios/accesosUsuario.routes.js';
import moduloSistemaRoutes from './Usuarios/moduloSistema.routes.js';
import submoduloSistemaRoutes from './Usuarios/submoduloSistema.routes.js';
import documentacionPersonalRoutes from './AccesoInstalaciones/documentacion.personal.routes.js';
import ubigeoRoutes from './Usuarios/ubigeo.routes.js';
import paisRoutes from './Usuarios/pais.routes.js';
import departamentoRoutes from './Usuarios/departamento.routes.js';
import provinciaRoutes from './Usuarios/provincia.routes.js';
import entidadComercialRoutes from './Maestros/entidadComercial.routes.js';
import contactoEntidadRoutes from './Maestros/contactoEntidad.routes.js';
import tipoEntidadRoutes from './Maestros/tipoEntidad.routes.js';
import formaPagoRoutes from './Maestros/formaPago.routes.js';
import agrupacionEntidadRoutes from './Maestros/agrupacionEntidad.routes.js';
import direccionEntidadRoutes from './Maestros/direccionEntidad.routes.js';
import precioEntidadRoutes from './Maestros/precioEntidad.routes.js';
import vehiculoEntidadRoutes from './Maestros/vehiculoEntidad.routes.js';
import tipoVehiculoRoutes from './Maestros/tipoVehiculo.routes.js';
import lineaCreditoEntidadRoutes from './Maestros/lineaCreditoEntidad.routes.js';
import ctaCteEntidadRoutes from './Maestros/ctaCteEntidad.routes.js';
import monedaRoutes from './Maestros/moneda.routes.js';
import familiaProductoRoutes from './Maestros/familiaProducto.routes.js';
import subfamiliaProductoRoutes from './Maestros/subfamiliaProducto.routes.js';
import unidadMedidaRoutes from './Maestros/unidadMedida.routes.js';
import tipoMaterialRoutes from './Maestros/tipoMaterial.routes.js';
import colorRoutes from './Maestros/color.routes.js';
import marcaRoutes from './Maestros/marca.routes.js';
import tipoAlmacenamientoRoutes from './Maestros/tipoAlmacenamiento.routes.js';
import empresaRoutes from './Maestros/empresa.routes.js';
import empresaLogoRoutes from './Maestros/empresa.logo.routes.js';
import katanaTripulacionRoutes from './Maestros/katanaTripulacion.routes.js';
import personalFotoRoutes from './Usuarios/personal.foto.routes.js'; // Rutas de manejo de foto de personal
import personalFirmaRoutes from './Usuarios/personal.firma.routes.js'; // Rutas de manejo de firma de personal
import productoFotoRoutes from './Maestros/producto.foto.routes.js'; // Rutas de manejo de foto de producto
import productoFichaTecnicaRoutes from './Maestros/producto.ficha-tecnica.routes.js';
import fichaTecnicaBolicheRoutes from './Maestros/ficha-tecnica-boliches.routes.js';
import certificadosEmbarcacionRoutes from './Maestros/certificados-embarcacion.routes.js';
import embarcacionFotoRoutes from './Maestros/embarcacion.foto.routes.js';
import empresaAdjuntosRoutes from './Maestros/empresa.adjunto.routes.js';
import sedesEmpresaRoutes from './Maestros/sedesEmpresa.routes.js';
import areaFisicaSedeRoutes from './Maestros/areaFisicaSede.routes.js';
import especieRoutes from './Maestros/especie.routes.js';
import activoRoutes from './Maestros/activo.routes.js';
import tipoActivoRoutes from './Maestros/tipoActivo.routes.js';
import detallePermisoActivoRoutes from './Maestros/detallePermisoActivo.routes.js';
import permisoAutorizacionRoutes from './Maestros/permisoAutorizacion.routes.js';
import estadoMultiFuncionRoutes from './Maestros/estadoMultiFuncion.routes.js';
import tipoProvieneDeRoutes from './Maestros/tipoProvieneDe.routes.js';
import tiposDocIdentidadRoutes from './Maestros/tiposDocIdentidad.routes.js';
import centroCostoRoutes from './Maestros/centroCosto.routes.js';
import categoriaCCostoRoutes from './Maestros/categoriaCCosto.routes.js';
import empresaCentroCostoRoutes from './Maestros/empresaCentroCosto.routes.js';
import parametroAprobadorRoutes from './Maestros/parametroAprobador.routes.js';
import consultaExternaRoutes from './Maestros/consultaExterna.routes.js';
import accesoInstalacionRoutes from '../routes/AccesoInstalaciones/accesoInstalacion.routes.js';
import tipoEquipoRoutes from '../routes/AccesoInstalaciones/tipoEquipo.routes.js';
import accesoInstalacionDetalleRoutes from '../routes/AccesoInstalaciones/accesoInstalacionDetalle.routes.js';
import tipoMovimientoAccesoRoutes from '../routes/AccesoInstalaciones/tipoMovimientoAcceso.routes.js';
import tipoAccesoInstalacionRoutes from '../routes/AccesoInstalaciones/tipoAccesoInstalacion.routes.js';
import tipoPersonaRoutes from '../routes/AccesoInstalaciones/tipoPersona.routes.js';
import motivoAccesoRoutes from '../routes/AccesoInstalaciones/motivoAcceso.routes.js';
import movimientoActivoFijoRoutes from '../routes/ActivosFijos/movimientoActivoFijo.routes.js';
import tipoMovimientoActivoFijoRoutes from '../routes/ActivosFijos/tipoMovimientoActivoFijo.routes.js';
import documentosVisitanteRoutes from '../routes/AccesoInstalaciones/documentos.visitante.routes.js';
import confirmacionesAccionesPreviasRoutes from '../routes/Pesca/confirmaciones.acciones.previas.routes.js';
import confirmacionesAccionesPreviasConsumoRoutes from '../routes/Pesca/confirmaciones.acciones.previas.consumo.routes.js';
import movimientoAlmacenRoutes from '../routes/Almacen/movimientoAlmacen.routes.js';
import detalleMovimientoAlmacenRoutes from '../routes/Almacen/detalleMovimientoAlmacen.routes.js';
import tipoDocumentoRoutes from '../routes/Almacen/tipoDocumento.routes.js';
import conceptoMovAlmacenRoutes from '../routes/Almacen/conceptoMovAlmacen.routes.js';
import tipoConceptoRoutes from '../routes/Almacen/tipoConcepto.routes.js';
import tipoMovimientoAlmacenRoutes from '../routes/Almacen/tipoMovimientoAlmacen.routes.js';
import tipoAlmacenRoutes from '../routes/Almacen/tipoAlmacen.routes.js';
import serieDocRoutes from '../routes/Almacen/serieDoc.routes.js';
import kardexAlmacenRoutes from '../routes/Almacen/kardexAlmacen.routes.js';
import saldosProductoClienteRoutes from '../routes/Almacen/saldosProductoCliente.routes.js';
import saldosDetProductoClienteRoutes from '../routes/Almacen/saldosDetProductoCliente.routes.js';
import generarKardexRoutes from '../routes/Almacen/generarKardex.routes.js';
import ubicacionFisicaRoutes from '../routes/Almacen/ubicacionFisica.routes.js';
import entregaARendirMovAlmacenRoutes from '../routes/Almacen/entregaARendirMovAlmacen.routes.js';
import detMovsEntregaRendirMovAlmacenRoutes from '../routes/Almacen/detMovsEntregaRendirMovAlmacen.routes.js';
import detMovsEntregaRendirMovAlmacenPdfRoutes from '../routes/Almacen/detMovsEntregaRendirMovAlmacenPdf.routes.js';
import entregaARendirMovAlmacenImpresionRoutes from '../routes/Almacen/entregaARendirMovAlmacenImpresion.routes.js';
import entregaARendirOTMantenimientoRoutes from '../routes/Mantenimiento/entregaARendirOTMantenimiento.routes.js';
import detMovsEntregaRendirOTMantenimientoRoutes from '../routes/Mantenimiento/detMovsEntregaRendirOTMantenimiento.routes.js';
import detMovsEntregaRendirOTMantenimientoPdfRoutes from '../routes/Mantenimiento/detMovsEntregaRendirOTMantenimientoPdf.routes.js';
import tipoMantenimientoRoutes from '../routes/Mantenimiento/tipoMantenimiento.routes.js';
import otMantenimientoRoutes from '../routes/Mantenimiento/otMantenimiento.routes.js';
import motivoOriginoOTRoutes from '../routes/Mantenimiento/motivoOriginoOT.routes.js';
import detPermisoGestionadoOTRoutes from '../routes/Mantenimiento/detPermisoGestionadoOT.routes.js';
import detContratistasOTRoutes from '../routes/Mantenimiento/detContratistasOT.routes.js';
import detRepuestosContratistaOTRoutes from '../routes/Mantenimiento/detRepuestosContratistaOT.routes.js';
import otMantenimientoPdfRoutes from '../routes/Mantenimiento/otMantenimientoPdf.routes.js';
import requerimientoCompraRoutes from '../routes/Compras/requerimientoCompra.routes.js';
import detalleReqCompraRoutes from '../routes/Compras/detalleReqCompra.routes.js';
import ordenCompraRoutes from '../routes/Compras/ordenCompra.routes.js';
import sireComprasRoutes from './SIRE/sireCompras.routes.js';
import ventasRoutes from './Ventas/ventas.routes.js';
import detalleOrdenCompraRoutes from '../routes/Compras/detalleOrdenCompra.routes.js';
import detDatosAdicionalesOrdenCompraRoutes from '../routes/Compras/detDatosAdicionalesOrdenCompra.routes.js';
import entregaARendirPComprasRoutes from '../routes/Compras/entregaARendirPCompras.routes.js';
import detMovsEntregaRendirPComprasRoutes from '../routes/Compras/detMovsEntregaRendirPCompras.routes.js';
import cotizacionVentasRoutes from '../routes/Ventas/cotizacionVentas.routes.js';
import detCotizacionVentasRoutes from '../routes/Ventas/detCotizacionVentas.routes.js';
import contratoServicioRoutes from '../routes/ContratoServicio/contratoServicio.routes.js';
import detServicioContratoRoutes from '../routes/ContratoServicio/detServicioContrato.routes.js';
import contratoServicioPdfRoutes from '../routes/ContratoServicio/contratoServicioPdf.routes.js';
import detMovsEntregaRendirContratoPdfRoutes from '../routes/ContratoServicio/detMovsEntregaRendirContratoPdf.routes.js';
import entregaARendirContratoServiciosRoutes from '../routes/ContratoServicio/entregaARendirContratoServicios.routes.js';
import detMovsEntregaRendirContratoServiciosRoutes from '../routes/ContratoServicio/detMovsEntregaRendirContratoServicios.routes.js';
import tipoProductoRoutes from '../routes/Ventas/tipoProducto.routes.js';
import tipoEstadoProductoRoutes from '../routes/Ventas/tipoEstadoProducto.routes.js';
import destinoProductoRoutes from '../routes/Ventas/destinoProducto.routes.js';
import formaTransaccionRoutes from '../routes/Ventas/formaTransaccion.routes.js';
import modoDespachoRecepcionRoutes from '../routes/Ventas/modoDespachoRecepcion.routes.js';
import docRequeridaComprasVentasRoutes from '../routes/Ventas/docRequeridaComprasVentas.routes.js';
import detDocsReqCotizaVentasRoutes from '../routes/Ventas/detDocsReqCotizaVentas.routes.js';
import entregaARendirPVentasRoutes from '../routes/Ventas/entregaARendirPVentas.routes.js';
import detMovsEntregaRendirPVentasRoutes from '../routes/Ventas/detMovsEntregaRendirPVentas.routes.js';
import preFacturaRoutes from '../routes/Ventas/preFactura.routes.js';
import motivoNotaCreditoDebitoRoutes from '../routes/Ventas/motivoNotaCreditoDebito.routes.js';
import incotermRoutes from '../routes/Ventas/incoterm.routes.js';
import tipoContenedorRoutes from '../routes/Ventas/tipoContenedor.routes.js';
import detallePreFacturaRoutes from '../routes/Ventas/detallePreFactura.routes.js';
import docRequeridaVentasRoutes from '../routes/Ventas/docRequeridaVentas.routes.js';
import requisitoDocPorPaisRoutes from '../routes/Ventas/requisitoDocPorPais.routes.js';
import costoExportacionPorIncotermRoutes from '../routes/Ventas/costoExportacionPorIncoterm.routes.js';
import costosExportacionCotizacionRoutes from '../routes/Ventas/costosExportacionCotizacion.routes.js';
import temporadaPescaRoutes from '../routes/Pesca/temporadaPesca.routes.js';
import temporadaPescaResolucionRoutes from '../routes/Pesca/temporadaPesca.resolucion.routes.js';
import novedadPescaConsumoResolucionRoutes from '../routes/Pesca/novedadPescaConsumo.resolucion.routes.js';
import embarcacionRoutes from '../routes/Pesca/embarcacion.routes.js';
import tipoEmbarcacionRoutes from '../routes/Pesca/tipoEmbarcacion.routes.js';
import documentoPescaRoutes from '../routes/Pesca/documentoPesca.routes.js';
import documentacionEmbarcacionRoutes from '../routes/Pesca/documentacionEmbarcacion.routes.js';
import detalleDocEmbarcacionRoutes from '../routes/Pesca/detalleDocEmbarcacion.routes.js';
import bolicheRedRoutes from '../routes/Pesca/bolicheRed.routes.js';
import faenaPescaRoutes from '../routes/Pesca/faenaPesca.routes.js';
import calaRoutes from '../routes/Pesca/cala.routes.js';
import detalleCalaEspecieRoutes from '../routes/Pesca/detalleCalaEspecie.routes.js';
import calaProduceRoutes from '../routes/Pesca/calaProduce.routes.js';
import detalleCalaEspecieProduceRoutes from '../routes/Pesca/detalleCalaEspecieProduce.routes.js';
import detalleDocTripulantesRoutes from '../routes/Pesca/detalleDocTripulantes.routes.js';
import tripulanteFaenaRoutes from '../routes/Pesca/tripulanteFaena.routes.js';
import descargaFaenaPescaRoutes from '../routes/Pesca/descargaFaenaPesca.routes.js';
import detalleDescargaFaenaRoutes from '../routes/Pesca/detalleDescargaFaena.routes.js';
import accionesPreviasFaenaRoutes from '../routes/Pesca/accionesPreviasFaena.routes.js';
import detAccionesPreviasFaenaRoutes from '../routes/Pesca/detAccionesPreviasFaena.routes.js';
import puertoPescaRoutes from '../routes/Pesca/puertoPesca.routes.js';
import geolocalizacionRoutes from '../routes/Pesca/geolocalizacion.routes.js';
import novedadPescaConsumoRoutes from '../routes/Pesca/novedadPescaConsumo.routes.js';
import liquidacionPescaConsumoRoutes from '../routes/Pesca/liquidacionPescaConsumo.routes.js';
import faenaPescaConsumoRoutes from '../routes/Pesca/faenaPescaConsumo.routes.js';
import detAccionesPreviasFaenaConsumoRoutes from '../routes/Pesca/detAccionesPreviasFaenaConsumo.routes.js';
import detDocTripulantesFaenaConsumoRoutes from '../routes/Pesca/detDocTripulantesFaenaConsumo.routes.js';
import tripulanteFaenaConsumoRoutes from '../routes/Pesca/tripulanteFaenaConsumo.routes.js';
import detDocEmbarcacionPescaConsumoRoutes from '../routes/Pesca/detDocEmbarcacionPescaConsumo.routes.js';
import entregaARendirPescaConsumoRoutes from '../routes/Pesca/entregaARendirPescaConsumo.routes.js';
import detMovsEntRendirPescaConsumoRoutes from '../routes/Pesca/detMovsEntRendirPescaConsumo.routes.js';
import entregaARendirPVentasImpresionRoutes from '../routes/Ventas/entregaARendirPVentasImpresion.routes.js';
import entregaARendirPComprasImpresionRoutes from '../routes/Compras/entregaARendirPComprasImpresion.routes.js';
import entregaARendirPescaConsumoImpresionRoutes from '../routes/Pesca/entregaARendirPescaConsumoImpresion.routes.js';
import calaFaenaConsumoRoutes from '../routes/Pesca/calaFaenaConsumo.routes.js';
import detCalaPescaConsumoRoutes from '../routes/Pesca/detCalaPescaConsumo.routes.js';
import calaFaenaConsumoProduceRoutes from '../routes/Pesca/calaFaenaConsumoProduce.routes.js';
import detCalaFaenaConsumoProduceRoutes from '../routes/Pesca/detCalaFaenaConsumoProduce.routes.js';
import descargaFaenaConsumoRoutes from '../routes/Pesca/descargaFaenaConsumo.routes.js';
import detDescargaFaenaConsumoRoutes from '../routes/Pesca/detDescargaFaenaConsumo.routes.js';
import detMovsEntregaRendirRoutes from '../routes/Pesca/detMovsEntregaRendir.routes.js';
import tipoMovEntregaRendirRoutes from '../routes/Pesca/tipoMovEntregaRendir.routes.js';
import recalcularToneladasRoutes from '../routes/Pesca/recalcularToneladas.routes.js';
import testRecalculoRoutes from '../routes/Pesca/testRecalculo.routes.js';
import detCuotaPescaRoutes from '../routes/Pesca/detCuotaPesca.routes.js';
import detGastosPlanificadosRoutes from '../routes/Pesca/detGastosPlanificados.routes.js';
import comisionFidelizacionRoutes from '../routes/Pesca/comisionFidelizacion.routes.js';
import empresaReporteRoutes from '../routes/Maestros/empresa.reporte.routes.js';
import productoRoutes from '../routes/Maestros/producto.routes.js';
import centrosAlmacenRoutes from './Almacen/centrosAlmacen.routes.js';
import almacenRoutes from './Almacen/almacen.routes.js';
import { autenticarJWT } from '../middlewares/authMiddleware.js';
import * as usuarioController from '../controllers/Usuarios/usuario.controller.js'
import documentoDinamicoRoutes from './Common/documentoDinamico.routes.js';

import cotizacionProveedorRoutes from './Compras/cotizacionProveedor.routes.js';
import requerimientoCompraImpresionRoutes from '../routes/Compras/requerimientoCompraImpresion.routes.js';
import ordenCompraImpresionRoutes from '../routes/Compras/ordenCompraImpresion.routes.js';
import movimientoAlmacenImpresionRoutes from '../routes/Almacen/movimientoAlmacenImpresion.routes.js';
import cotizacionVentasImpresionRoutes from '../routes/Ventas/cotizacionVentasImpresion.routes.js';
import videoconferenciaRoutes from '../routes/Videoconferencia/videoconferencia.routes.js';
import participanteReunionRoutes from '../routes/Videoconferencia/participanteReunion.routes.js';
import grabacionReunionRoutes from '../routes/Videoconferencia/grabacionReunion.routes.js';
import notificacionRoutes from './Notificacion/notificacion.routes.js';
import pdfRoutes from './pdf.routes.js';
import enumsTesoreriaRoutes from './Tesoreria/enumsTesoreria.routes.js';
import cuotaPrestamoRoutes from './Tesoreria/cuotaPrestamo.routes.js';
import operacionPrestamoRoutes from './Tesoreria/operacionPrestamo.routes.js';
import pagoCuotaPrestamoRoutes from './Tesoreria/pagoCuotaPrestamo.routes.js';
import lineaCreditoRoutes from './Tesoreria/lineaCredito.routes.js';
import garantiaPrestamoRoutes from './Tesoreria/garantiaPrestamo.routes.js';
import movimientoInversionRoutes from './Tesoreria/movimientoInversion.routes.js';
import tipoPrestamoRoutes from './Tesoreria/tipoPrestamo.routes.js';
import sublineaCreditoRoutes from './Tesoreria/sublineaCredito.routes.js';
import migracionAsientosPrestamosRoutes from './Tesoreria/migracionAsientosPrestamos.routes.js';

import flujoCajaProyectadoRoutes from './Tesoreria/flujoCajaProyectado.routes.js';
import ubicacionLetraRoutes from './Tesoreria/ubicacionLetra.routes.js';
import letraCambioTesoreriaRoutes from './Tesoreria/letraCambio.routes.js';
import pagoLetraCambioRoutes from './Tesoreria/pagoLetraCambio.routes.js';
import endosoLetraCambioRoutes from './Tesoreria/endosoLetraCambio.routes.js';
import tipoRetencionPercepcionRoutes from './Tesoreria/tipoRetencionPercepcion.routes.js';
import presupuestoAnualRoutes from './Tesoreria/presupuestoAnual.routes.js';
import ejecucionPresupuestalRoutes from './Tesoreria/ejecucionPresupuestal.routes.js';

import tarifaCostoExportacionRutaRoutes from './Ventas/tarifaCostoExportacionRuta.routes.js';
import medioPagoRoutes from '../routes/Maestros/medioPago.routes.js';
import unidadNegocioRoutes from './Usuarios/unidadNegocio.routes.js';
import detComisionFidelizacionEntidadRoutes from './Maestros/detComisionFidelizacionEntidad.routes.js';
import categoriaTipoMovEntregaRendirRoutes from './Pesca/categoriaTipoMovEntregaRendir.routes.js';
import detPlataformaRecepcionPescaRoutes from './Pesca/detPlataformaRecepcionPesca.routes.js';
import motivoSinFaenaRoutes from './Maestros/motivoSinFaena.routes.js';
import detalleDiaSinFaenaRoutes from './Pesca/detalleDiaSinFaena.routes.js';
import saldosCuentasRoutes from './Tesoreria/saldosCuentas.routes.js';
import registrarMovimientoPagoRoutes from './Tesoreria/registrarMovimientoPago.routes.js';
// ========================================
// 🆕 IMPORTS - DEUDAS PERSONAL Y TRIBUTARIAS
// ========================================
import tipoDeudaPersonalRoutes from './Tesoreria/tipoDeudaPersonal.routes.js';
import categoriaTipoDeudaPersonalRoutes from './Tesoreria/categoriaTipoDeudaPersonal.routes.js';
// ========================================
// 🆕 IMPORTS - RECURSOS HUMANOS Y PLANILLAS (FASE 1)
// ========================================
import regimenLaboralRoutes from './RecursosHumanos/regimenLaboral.routes.js';
import entidadPensionRoutes from './RecursosHumanos/entidadPension.routes.js';
import tarifaEntidadPensionRoutes from './RecursosHumanos/tarifaEntidadPension.routes.js';
import parametroLegalRoutes from './RecursosHumanos/parametroLegal.routes.js';
import contratoPersonalRoutes from './RecursosHumanos/contratoPersonal.routes.js';
import vacacionesRoutes from './RecursosHumanos/vacaciones.routes.js';
import conceptoPlanillaRoutes from './RecursosHumanos/conceptoPlanilla.routes.js';
import planillaRoutes from './RecursosHumanos/planilla.routes.js';
import cierrePlanillaRoutes from './RecursosHumanos/cierrePlanilla.routes.js';
import prestamoPersonalRoutes from './RecursosHumanos/prestamoPersonal.routes.js';
import aprobacionGerenteRoutes from './Usuarios/aprobacionGerente.routes.js';
import guiaRemisionElectronicaRoutes from './FacturacionElectronica/guiaRemisionElectronica.routes.js';
import conductorEntidadRoutes from './Almacen/conductorEntidad.routes.js';
import asistenciaRoutes from './RecursosHumanos/asistencia.routes.js';
import plame4taRoutes from './RecursosHumanos/plame4ta.routes.js';
import deudaConPersonalRoutes from './Tesoreria/deudaConPersonal.routes.js';
import pagoDeudaPersonalRoutes from './Tesoreria/pagoDeudaPersonal.routes.js';
import tipoDeudaTributariaRoutes from './Tesoreria/tipoDeudaTributaria.routes.js';
import categoriaTipoDeudaTributariaRoutes from './Tesoreria/categoriaTipoDeudaTributaria.routes.js';
import deudaTributariaRoutes from './Tesoreria/deudaTributaria.routes.js';
import pagoDeudaTributariaRoutes from './Tesoreria/pagoDeudaTributaria.routes.js';
import pagoEspecializadoCxCRoutes from './CuentasPorCobrarPagar/pagoEspecializadoCuentaPorCobrar.routes.js';
import pagoEspecializadoCxPRoutes from './CuentasPorCobrarPagar/pagoEspecializadoCuentaPorPagar.routes.js';
import tareasAutomaticasRoutes from './Tesoreria/tareasAutomaticas.routes.js';
import detraccionRoutes from './Tesoreria/detraccion.routes.js';
import retencionRoutes from './Tesoreria/retencion.routes.js';
import declaracionRetencionRoutes from './Tesoreria/declaracionRetencion.routes.js';
import percepcionRoutes from './Tesoreria/percepcion.routes.js';
import transferenciaInternaRoutes from './Tesoreria/transferenciaInterna.routes.js';
import reversionOperacionCajaRoutes from './Tesoreria/reversionOperacionCaja.routes.js';
import prestamoRelacionadoRoutes from './Tesoreria/prestamoRelacionado.routes.js';
import letraCambioOperacionRoutes from './Tesoreria/letraCambioOperacion.routes.js';
import prestamoEntidadRoutes from './Tesoreria/prestamoEntidad.routes.js';
import gastoBancarioRoutes from './Tesoreria/gastoBancario.routes.js';
import cesionFactoringRoutes from './Tesoreria/cesionFactoring.routes.js';
import liquidacionImpuestoRoutes from './Contabilidad/liquidacionImpuesto.routes.js';
import cierreEjercicioRoutes from './Contabilidad/cierreEjercicio.routes.js';
import parteProduccionRoutes from './Produccion/parteProduccion.routes.js';


const router = express.Router();

// Rutas públicas de autenticación
router.use('/auth', authRoutes);

// Ruta para manejo de logos de empresa (upload y serving)
router.use('/empresas-logo', empresaLogoRoutes);
// Ruta para manejo de fotos de personal (upload y serving)
router.use('/personal-foto', personalFotoRoutes); // Permite subir y servir fotos de personal
router.use('/personal-firma', personalFirmaRoutes); // Permite subir y servir firmas de personal
// Ruta para manejo de fotos de producto (upload y serving)
router.use('/producto-foto', productoFotoRoutes); // Permite subir y servir fotos de producto
// Ruta para manejo de fotos de embarcación (upload y serving)
router.use('/embarcacion-foto', embarcacionFotoRoutes); // Permite subir y servir fotos de embarcación
router.use('/producto-ficha-tecnica', productoFichaTecnicaRoutes);
router.use('/ficha-tecnica-boliches', fichaTecnicaBolicheRoutes);
router.use('/certificados-embarcacion', certificadosEmbarcacionRoutes);
// Ruta para manejo de adjuntos PDF de empresa (upload y serving)
router.use('/empresas-adjuntos', empresaAdjuntosRoutes);
// Ruta para manejo de resoluciones PDF de temporada de pesca (upload y serving)
router.use('/temporada-pesca-resolucion', temporadaPescaResolucionRoutes);
// Ruta para manejo de resoluciones PDF de novedad de pesca consumo (upload y serving)
router.use('/novedad-pesca-consumo-resolucion', novedadPescaConsumoResolucionRoutes);
// Ruta para manejo de reportes generados por empresa (upload y serving)
router.use('/empresas-reportes', empresaReporteRoutes);

// Rutas públicas para usuarios (antes del middleware global)
router.get('/usuarios/count', usuarioController.contarUsuarios);
router.post('/usuarios/superusuario', usuarioController.crearSuperusuario);

// Middleware global de autenticación (protege todas las rutas siguientes)
router.use(autenticarJWT);

// Rutas CRUD para Usuario
router.use('/usuarios', usuarioRoutes);
// Rutas para Personal
router.use('/personal', personalRoutes);
router.use('/unidades-negocio', unidadNegocioRoutes);

// Rutas para CargosPersonal
router.use('/cargos-personal', cargosPersonalRoutes);
// Rutas para AccesosUsuario
router.use('/accesos-usuario', accesosUsuarioRoutes);
// Rutas para ModuloSistema
router.use('/modulos-sistema', moduloSistemaRoutes);
// Rutas para SubmoduloSistema
router.use('/submodulos-sistema', submoduloSistemaRoutes);
// Rutas para DocumentacionPersonal
router.use('/documentacion-personal', documentacionPersonalRoutes);
// Rutas para Ubigeo
router.use('/ubigeo', ubigeoRoutes);
// Rutas para Pais
router.use('/paises', paisRoutes);
// Rutas para Departamento
router.use('/departamentos', departamentoRoutes);
// Rutas para Provincia
router.use('/provincias', provinciaRoutes);
// Rutas para EntidadComercial
router.use('/entidades-comerciales', entidadComercialRoutes);
router.use('/pesca/det-plataforma-recepcion-pesca', detPlataformaRecepcionPescaRoutes);
// Rutas para ContactoEntidad
router.use('/contactos-entidad', contactoEntidadRoutes);
// Rutas para TipoEntidad
router.use('/tipos-entidad', tipoEntidadRoutes);
// Rutas para FormaPago
router.use('/formas-pago', formaPagoRoutes);
// Rutas para AgrupacionEntidad
router.use('/agrupaciones-entidad', agrupacionEntidadRoutes);
// Rutas para DireccionEntidad
router.use('/direcciones-entidad', direccionEntidadRoutes);
// Rutas para PrecioEntidad
router.use('/precios-entidad', precioEntidadRoutes);
// Rutas para VehiculoEntidad
router.use('/vehiculos-entidad', vehiculoEntidadRoutes);
// Rutas para DetComisionFidelizacionEntidad
router.use('/det-comision-fidelizacion-entidad', detComisionFidelizacionEntidadRoutes);
// Rutas para TipoVehiculo
router.use('/tipos-vehiculo', tipoVehiculoRoutes);
// Rutas para LineaCreditoEntidad
router.use('/lineas-credito-entidad', lineaCreditoEntidadRoutes);
// Rutas para CtaCteEntidad
router.use('/ctas-cte-entidad', ctaCteEntidadRoutes);
// Rutas para Moneda
router.use('/monedas', monedaRoutes);
// Rutas para Producto
router.use('/productos', productoRoutes);
// Rutas para FamiliaProducto
router.use('/familias-producto', familiaProductoRoutes);
// Rutas para SubfamiliaProducto
router.use('/subfamilias-producto', subfamiliaProductoRoutes);
// Rutas para UnidadMedida
router.use('/unidades-medida', unidadMedidaRoutes);
// Rutas para TipoMaterial
router.use('/tipos-material', tipoMaterialRoutes);
// Rutas para Color
router.use('/colores', colorRoutes);
// Rutas para Marca
router.use('/marcas', marcaRoutes);
// Rutas para TipoAlmacenamiento
router.use('/tipos-almacenamiento', tipoAlmacenamientoRoutes);
// Rutas para Empresa
router.use('/empresas', empresaRoutes);
// Rutas para KatanaTripulacion
router.use('/katanas-tripulacion', katanaTripulacionRoutes);
// Rutas para SedesEmpresa
router.use('/sedes-empresa', sedesEmpresaRoutes);
// Rutas para AreaFisicaSede
router.use('/areas-fisicas-sede', areaFisicaSedeRoutes);
// Rutas para Especie
router.use('/especies', especieRoutes);
// Rutas para Activo
router.use('/activos', activoRoutes);
// Rutas para TipoActivo
router.use('/tipos-activo', tipoActivoRoutes);
// Rutas para DetallePermisoActivo
router.use('/detalles-permiso-activo', detallePermisoActivoRoutes);
// Rutas para PermisoAutorizacion
router.use('/permisos-autorizacion', permisoAutorizacionRoutes);

// Rutas para EstadoMultiFuncion
router.use('/estados-multi-funcion', estadoMultiFuncionRoutes);
// Rutas para TipoProvieneDe
router.use('/tipos-proviene-de', tipoProvieneDeRoutes);
// Rutas para TiposDocIdentidad
router.use('/tipos-doc-identidad', tiposDocIdentidadRoutes);
// Rutas para CentroCosto
router.use('/centros-costo', centroCostoRoutes);
// Rutas para CategoriaCCosto
router.use('/categorias-ccosto', categoriaCCostoRoutes);
// Rutas para EmpresaCentroCosto
router.use('/empresas-centro-costo', empresaCentroCostoRoutes);
// Rutas para ParametroAprobador
router.use('/parametros-aprobador', parametroAprobadorRoutes);
// Rutas para Consultas Externas (RENIEC y SUNAT)
router.use('/consultas-externas', consultaExternaRoutes);
// Rutas para DetalleDiaSinFaena
router.use('/detalle-dias-sin-faena', detalleDiaSinFaenaRoutes);
// Rutas para AccesoInstalacion
router.use('/accesos-instalacion', accesoInstalacionRoutes);
// Rutas para TipoEquipo
router.use('/tipos-equipo', tipoEquipoRoutes);
// Rutas para AccesoInstalacionDetalle
router.use('/accesos-instalacion-detalle', accesoInstalacionDetalleRoutes);
// Rutas para TipoMovimientoAcceso
router.use('/tipos-movimiento-acceso', tipoMovimientoAccesoRoutes);
// Rutas para TipoAccesoInstalacion
router.use('/tipos-acceso-instalacion', tipoAccesoInstalacionRoutes);
// Rutas para TipoPersona
router.use('/tipos-persona', tipoPersonaRoutes);
// Rutas para MotivoAcceso
router.use('/motivos-acceso', motivoAccesoRoutes);
// Rutas para MovimientoActivoFijo
router.use('/movimientos-activo-fijo', movimientoActivoFijoRoutes);
// Rutas para TipoMovimientoActivoFijo
router.use('/tipos-movimiento-activo-fijo', tipoMovimientoActivoFijoRoutes);
// Rutas para DocumentosVisitante (upload y serving de PDFs de documentos)
router.use('/documentos-visitantes', documentosVisitanteRoutes);
// Rutas para ConfirmacionesAccionesPrevias (upload y serving de PDFs de confirmaciones)
router.use('/confirmaciones-acciones-previas', confirmacionesAccionesPreviasRoutes);
// Rutas para ConfirmacionesAccionesPreviasConsumo (upload y serving de PDFs de confirmaciones)
router.use('/confirmaciones-acciones-previas-consumo', confirmacionesAccionesPreviasConsumoRoutes);
// Rutas para MovimientoAlmacen
router.use('/movimientos-almacen', movimientoAlmacenRoutes);
// Rutas para MovimientoAlmacen - Impresión (upload y serving de PDFs)
router.use('/movimiento-almacen', movimientoAlmacenImpresionRoutes);
// Rutas para DetalleMovimientoAlmacen
router.use('/detalles-movimiento-almacen', detalleMovimientoAlmacenRoutes);
// Rutas para TipoDocumento
router.use('/tipos-documento', tipoDocumentoRoutes);
// Rutas para ConceptoMovAlmacen
router.use('/conceptos-mov-almacen', conceptoMovAlmacenRoutes);
// Rutas para TipoConcepto
router.use('/tipos-concepto', tipoConceptoRoutes);
router.use('/centros-almacen', centrosAlmacenRoutes);
router.use('/almacenes', almacenRoutes);
// Rutas para TipoMovimientoAlmacen
router.use('/tipos-movimiento-almacen', tipoMovimientoAlmacenRoutes);
// Rutas para TipoAlmacen
router.use('/tipos-almacen', tipoAlmacenRoutes);
// Rutas para SerieDoc
router.use('/series-doc', serieDocRoutes);
// Rutas para KardexAlmacen
router.use('/kardex-almacen', kardexAlmacenRoutes);
// Rutas para SaldosProductoCliente
router.use('/saldos-producto-cliente', saldosProductoClienteRoutes);
// Rutas para SaldosDetProductoCliente
router.use('/saldos-det-producto-cliente', saldosDetProductoClienteRoutes);
// Rutas para Generar Kardex
router.use('/generar-kardex', generarKardexRoutes);
// Rutas para UbicacionFisica
router.use('/ubicaciones-fisicas', ubicacionFisicaRoutes);
// Rutas para EntregaARendirMovAlmacen
router.use("/tesoreria/atender-asignacion", atenderAsignacionRoutes);
router.use('/entregas-rendir-mov-almacen', entregaARendirMovAlmacenImpresionRoutes);
router.use('/entregas-rendir-mov-almacen', entregaARendirMovAlmacenRoutes);
// Rutas para DetMovsEntregaRendirMovAlmacen
router.use('/det-movs-entrega-rendir-mov-almacen', detMovsEntregaRendirMovAlmacenRoutes);
router.use('/det-movs-entrega-rendir-mov-almacen-pdf', detMovsEntregaRendirMovAlmacenPdfRoutes);
// Rutas para OTMantenimiento
router.use('/ot-mantenimiento', otMantenimientoRoutes);
// Rutas para EntregaARendirOTMantenimiento
router.use('/entregas-rendir-ot-mantenimiento', entregaARendirOTMantenimientoRoutes);
// Rutas para DetMovsEntregaRendirOTMantenimiento
router.use('/det-movs-entrega-rendir-ot-mantenimiento', detMovsEntregaRendirOTMantenimientoRoutes);
router.use('/det-movs-entrega-rendir-ot-mantenimiento-pdf', detMovsEntregaRendirOTMantenimientoPdfRoutes);
// Rutas para TipoMantenimiento
router.use('/tipos-mantenimiento', tipoMantenimientoRoutes);
// Rutas para MotivoSinFaena
router.use('/motivos-sin-faena', motivoSinFaenaRoutes);
// Rutas para MotivoOriginoOT
router.use('/motivos-origen-ot', motivoOriginoOTRoutes);
// Rutas para DetPermisoGestionadoOT
router.use('/permisos-gestionados-ot', detPermisoGestionadoOTRoutes);
// Rutas para DetContratistasOT
router.use('/contratistas-ot', detContratistasOTRoutes);
// Rutas para DetRepuestosContratistaOT
router.use('/repuestos-contratista-ot', detRepuestosContratistaOTRoutes);
// Rutas para PDFs de OT Mantenimiento (upload y serving)
router.use('/ot-mantenimiento', otMantenimientoPdfRoutes);
// Rutas para RequerimientoCompra
router.use('/requerimientos-compra', requerimientoCompraRoutes);
// Rutas para DetalleReqCompra
router.use('/detalles-req-compra', detalleReqCompraRoutes);
// Rutas para RequerimientoCompra - Impresión (upload y serving de PDFs)
router.use('/requerimiento-compra', requerimientoCompraImpresionRoutes);
// Rutas para OrdenCompra - Impresión (upload y serving de PDFs)
router.use('/orden-compra', ordenCompraImpresionRoutes);
// Rutas para CotizacionProveedor
router.use('/cotizaciones-proveedor', cotizacionProveedorRoutes);
router.use('/tesoreria/saldos-cuentas', saldosCuentasRoutes);
router.use('/tesoreria/registrar-pago', registrarMovimientoPagoRoutes);

// Rutas para OrdenCompra
router.use('/ordenes-compra', ordenCompraRoutes);
// Rutas para SIRE Compras (SUNAT)
router.use('/sire/compras', sireComprasRoutes);
// Rutas para Ventas (Descargar PDFs SUNAT)
router.use('/ventas', ventasRoutes);
// Rutas para DetalleOrdenCompra
router.use('/detalles-orden-compra', detalleOrdenCompraRoutes);
// Rutas para DetDatosAdicionalesOrdenCompra
router.use('/det-datos-adicionales-orden-compra', detDatosAdicionalesOrdenCompraRoutes);
// Rutas para EntregaARendirPCompras
router.use('/entrega-a-rendir-p-compras', entregaARendirPComprasRoutes);
router.use('/entregas-rendir-compras', entregaARendirPComprasImpresionRoutes);
// Rutas para DetMovsEntregaRendirPCompras
router.use('/det-movs-entrega-rendir-p-compras', detMovsEntregaRendirPComprasRoutes);
// Rutas para CotizacionVentas
router.use('/cotizaciones-ventas', cotizacionVentasRoutes);
// Rutas para CotizacionVentas - Impresión (upload y serving de PDFs)
router.use('/cotizacion-ventas', cotizacionVentasImpresionRoutes);
// Rutas para DetCotizacionVentas
router.use('/detalles-cotizacion-ventas', detCotizacionVentasRoutes);

// Rutas para TarifaCostoExportacionRuta
router.use('/tarifas-costo-exportacion-ruta', tarifaCostoExportacionRutaRoutes);

// Rutas para ContratoServicio
router.use('/contratos-servicio', contratoServicioRoutes);
// Rutas para DetServicioContrato
router.use('/detalles-servicio-contrato', detServicioContratoRoutes);
// Rutas para PDFs de ContratoServicio (upload y serving)
router.use('/contrato-servicio-pdf', contratoServicioPdfRoutes);
// Rutas para PDFs de DetMovsEntregaRendirContratoServicios (upload y serving)
router.use('/detmovs-entrega-rendir-contrato-pdf', detMovsEntregaRendirContratoPdfRoutes);
// Rutas para EntregaARendirContratoServicios
router.use('/entregas-rendir-contrato-servicios', entregaARendirContratoServiciosRoutes);
// Rutas para DetMovsEntregaRendirContratoServicios
router.use('/det-movs-entrega-rendir-contrato-servicios', detMovsEntregaRendirContratoServiciosRoutes);
router.use('/det-movs-entrega-rendir-contrato-pdf', detMovsEntregaRendirContratoPdfRoutes);
router.use('/categorias-tipo-mov-entrega-rendir', categoriaTipoMovEntregaRendirRoutes);
// Rutas para TipoProducto
router.use('/tipos-producto', tipoProductoRoutes);
// Rutas para TipoEstadoProducto
router.use('/tipos-estado-producto', tipoEstadoProductoRoutes);
// Rutas para DestinoProducto
router.use('/destinos-producto', destinoProductoRoutes);
// Rutas para FormaTransaccion
router.use('/formas-transaccion', formaTransaccionRoutes);
// Rutas para ModoDespachoRecepcion
router.use('/modo-despacho-recepcion', modoDespachoRecepcionRoutes);
// Rutas para DocRequeridaComprasVentas
router.use('/docs-requeridas-compras-ventas', docRequeridaComprasVentasRoutes);
// Rutas para detDocsReqCotizaVentas
router.use('/det-docs-req-cotiza-ventas', detDocsReqCotizaVentasRoutes);
// Rutas para EntregaARendirPVentas
router.use('/entrega-a-rendir-p-ventas', entregaARendirPVentasRoutes);
router.use('/entregas-rendir-ventas', entregaARendirPVentasImpresionRoutes);
router.use('/pagos-especializados-cxc', pagoEspecializadoCxCRoutes);
router.use('/pagos-especializados-cxp', pagoEspecializadoCxPRoutes);

// Rutas para DetMovsEntregaRendirPVentas
router.use('/det-movs-entrega-rendir-p-ventas', detMovsEntregaRendirPVentasRoutes);
// Rutas para PreFactura
router.use('/pre-facturas', preFacturaRoutes);
// Rutas para MotivoNotaCreditoDebito
router.use('/motivos-nc-nd', motivoNotaCreditoDebitoRoutes);
// Rutas para Incoterm
router.use('/incoterms', incotermRoutes);
// Rutas para TipoContenedor
router.use('/tipos-contenedor', tipoContenedorRoutes);
// Rutas para DetallePreFactura
router.use('/detalles-pre-factura', detallePreFacturaRoutes);
// Rutas para DocRequeridaVentas
router.use('/docs-requeridas-ventas', docRequeridaVentasRoutes);
// Rutas para RequisitoDocPorPais
router.use('/requisitos-doc-por-pais', requisitoDocPorPaisRoutes);
// Rutas para CostoExportacionPorIncoterm
router.use('/costos-exportacion-por-incoterm', costoExportacionPorIncotermRoutes);
// Rutas para CostosExportacionCotizacion
router.use('/costos-exportacion-cotizacion', costosExportacionCotizacionRoutes);
// Rutas para TemporadaPesca
router.use('/pesca/temporadas-pesca', temporadaPescaRoutes);
// Rutas para TemporadaPescaResolucion
router.use('/pesca/temporada-pesca-resolucion', temporadaPescaResolucionRoutes);
// Rutas para NovedadPescaConsumoResolucion
router.use('/pesca/novedad-pesca-consumo-resolucion', novedadPescaConsumoResolucionRoutes);
// Rutas para Embarcacion
router.use('/pesca/embarcaciones', embarcacionRoutes);
// Rutas para TipoEmbarcacion
router.use('/pesca/tipos-embarcacion', tipoEmbarcacionRoutes);
// Rutas para DocumentoPesca
router.use('/pesca/documentos-pesca', documentoPescaRoutes);
// Rutas para DocumentacionEmbarcacion
router.use('/pesca/documentaciones-embarcacion', documentacionEmbarcacionRoutes);
// Rutas para DetalleDocEmbarcacion
router.use('/pesca/detalles-doc-embarcacion', detalleDocEmbarcacionRoutes);
// Rutas para BolicheRed
router.use('/pesca/boliches-red', bolicheRedRoutes);
router.use('/pesca/ficha-tecnica-boliches', fichaTecnicaBolicheRoutes);
// Rutas para FaenaPesca
router.use('/pesca/faenas-pesca', faenaPescaRoutes);
// Rutas para Cala
router.use('/pesca/calas', calaRoutes);
// Rutas para DetalleCalaEspecie
router.use('/pesca/detalles-cala-especie', detalleCalaEspecieRoutes);
// Rutas para CalaProduce
router.use('/pesca/calas-produce', calaProduceRoutes);
// Rutas para DetalleCalaEspecieProduce
router.use('/pesca/detalles-cala-especie-produce', detalleCalaEspecieProduceRoutes);
// Rutas para DetalleDocTripulantes
router.use('/pesca/detalles-doc-tripulantes', detalleDocTripulantesRoutes);
// Rutas para TripulanteFaena
router.use('/pesca/tripulantes-faena', tripulanteFaenaRoutes);
// Rutas para DescargaFaenaPesca
router.use('/pesca/descargas-faena', descargaFaenaPescaRoutes);
// Rutas para DetalleDescargaFaena
router.use('/pesca/detalles-descarga-faena', detalleDescargaFaenaRoutes);
// Rutas para AccionesPreviasFaena
router.use('/pesca/acciones-previas-faena', accionesPreviasFaenaRoutes);
// Rutas para DetAccionesPreviasFaena
router.use('/pesca/detalles-acciones-previas-faena', detAccionesPreviasFaenaRoutes);
// Rutas para PuertoPesca
router.use('/pesca/puertos-pesca', puertoPescaRoutes);
// Rutas para Geolocalización
router.use('/pesca/geolocalizacion', geolocalizacionRoutes);
// Rutas para NovedadPescaConsumo
router.use('/pesca/novedades-pesca-consumo', novedadPescaConsumoRoutes);
router.use('/pesca/liquidaciones-pesca-consumo', liquidacionPescaConsumoRoutes);
// Rutas para FaenaPescaConsumo
router.use('/pesca/faenas-pesca-consumo', faenaPescaConsumoRoutes);
// Rutas para DetAccionesPreviasFaenaConsumo
router.use('/pesca/det-acciones-previas-faena-consumo', detAccionesPreviasFaenaConsumoRoutes);
// Rutas para DetDocTripulantesFaenaConsumo
router.use('/pesca/det-doc-tripulantes-faena-consumo', detDocTripulantesFaenaConsumoRoutes);
// Rutas para TripulanteFaenaConsumo
router.use('/pesca/tripulantes-faena-consumo', tripulanteFaenaConsumoRoutes);
// Rutas para DetDocEmbarcacionPescaConsumo
router.use('/pesca/det-doc-embarcacion-pesca-consumo', detDocEmbarcacionPescaConsumoRoutes);
// Rutas para EntregaARendirPescaConsumo
router.use('/pesca/entregas-a-rendir-pesca-consumo', entregaARendirPescaConsumoRoutes);
router.use('/entregas-rendir-consumo', entregaARendirPescaConsumoImpresionRoutes);
// Rutas para DetMovsEntRendirPescaConsumo
router.use('/pesca/movs-entregarendir-pesca-consumo', detMovsEntRendirPescaConsumoRoutes);
// Rutas para CalaFaenaConsumo
router.use('/pesca/calas-faena-consumo', calaFaenaConsumoRoutes);
// Rutas para DetCalaPescaConsumo
router.use('/pesca/det-cala-pesca-consumo', detCalaPescaConsumoRoutes);
// Rutas para CalaFaenaConsumoProduce
router.use('/pesca/calas-faena-consumo-produce', calaFaenaConsumoProduceRoutes);
// Rutas para DetCalaFaenaConsumoProduce
router.use('/pesca/det-cala-faena-consumo-produce', detCalaFaenaConsumoProduceRoutes);
// Rutas para DescargaFaenaConsumo
router.use('/pesca/descargas-faena-consumo', descargaFaenaConsumoRoutes);
// Rutas para DetDescargaFaenaConsumo
router.use('/pesca/det-descarga-faena-consumo', detDescargaFaenaConsumoRoutes);
// Rutas para DetMovsEntregaRendir
router.use('/det-movs-entrega-rendir', detMovsEntregaRendirRoutes);
// Rutas para TipoMovEntregaRendir
router.use('/tipos-mov-entrega-rendir', tipoMovEntregaRendirRoutes);
router.use('/recalcular-toneladas', recalcularToneladasRoutes);
router.use('/test-recalculo', testRecalculoRoutes);

// Rutas para DetCuotaPesca
router.use('/pesca/detalles-cuota-pesca', detCuotaPescaRoutes);
// Rutas para ComisionFidelizacion
router.use('/pesca/comisiones-fidelizacion', comisionFidelizacionRoutes);
// Rutas para DetGastosPlanificados
router.use('/gastos-planificados', detGastosPlanificadosRoutes);
router.use('/movimientos-caja', movimientoCajaRoutes);
router.use('/cuentas-corrientes', cuentaCorrienteRoutes);
router.use('/saldos-cuenta-corriente', saldoCuentaCorrienteRoutes);
router.use('/reporte-movimiento-fondos', reporteMovimientoFondosRoutes);
router.use('/reemplazo-producto', reemplazoProductoRoutes);
router.use('/reporte-estado-cuenta-proveedores-mantenimiento', estadoCuentaProveedoresMantenimientoRoutes);
router.use('/configuraciones-cuenta-contable', configuracionCuentaContableRoutes);
router.use('/asientos-contables-interfaz', asientoContableInterfazRoutes);
// Rutas para TipoContrato (contratos laborales)
router.use('/tipos-contrato', tipoContratoRoutes);
router.use('/tipos-comision-pension', tipoComisionPensionRoutes);
router.use('/bancos', bancoRoutes);
router.use('/medio-pago', medioPagoRoutes);
router.use('/tipos-cuenta-corriente', tipoCuentaCorrienteRoutes);
// Rutas para Contabilidad - Plan de Cuentas Contable
router.use('/contabilidad/plan-cuentas-contable', planCuentasContableRoutes);
router.use('/contabilidad/periodo-contable', periodoContableRoutes);
router.use('/contabilidad/asiento-contable', asientoContableRoutes);
router.use('/contabilidad/configuracion-cuenta-contable', configuracionCuentaContableContabilidadRoutes);
router.use('/contabilidad/documentos-origen', documentosOrigenRoutes);
router.use('/contabilidad/enums', enumsContabilidadRoutes);
router.use('/contabilidad/mayor-contable', mayorContableRoutes);
router.use('/contabilidad/libro-caja-bancos', libroCajaBancosRoutes);
router.use('/contabilidad/balance-comprobacion', balanceComprobacionRoutes);
router.use('/contabilidad/diario-contable', diarioContableRoutes);
router.use('/contabilidad/tipo-libro-contable-sunat', tipoLibroContableSunatRoutes);
// Rutas para Facturación Electrónica
router.use('/facturacion-electronica/tipo-operacion-sunat', tipoOperacionSunatRoutes);
router.use('/facturacion-electronica/tipo-afectacion-igv', tipoAfectacionIGVRoutes);
router.use('/facturacion-electronica/comprobante-electronico', comprobanteElectronicoRoutes);
router.use('/facturacion-electronica/resumen-sunat', resumenSunatRoutes);
// Rutas para Cuentas Por Cobrar/Pagar
router.use('/cuentas-por-cobrar-pagar/cuenta-por-cobrar', cuentaPorCobrarRoutes);
router.use('/cuentas-por-cobrar-pagar/cuenta-por-pagar', cuentaPorPagarRoutes);
// Ruta para consulta consolidada de pagos (combina PagoCuentaPorCobrar y PagoCuentaPorPagar)
router.use('/cuentas-por-cobrar-pagar/pago', pagoRoutes);
// Rutas para Tesorería
router.use('/tesoreria/pendientes', pendientesRoutes);
router.use('/tesoreria/flujo-caja', flujoCajaRoutes);
router.use('/tesoreria/conciliacion-bancaria', conciliacionBancariaRoutes);
router.use('/tesoreria/prestamos-bancarios', prestamoBancarioRoutes);
router.use('/tesoreria/cuotas-prestamo', cuotaPrestamoRoutes);
router.use('/tesoreria/operaciones-prestamo', operacionPrestamoRoutes);
router.use('/tesoreria/cesiones-factoring', cesionFactoringRoutes);
router.use('/contabilidad/liquidacion-impuestos', liquidacionImpuestoRoutes);
router.use('/contabilidad/cierre-ejercicio', cierreEjercicioRoutes);
router.use('/produccion/partes-produccion', parteProduccionRoutes);
router.use('/tesoreria/pagos-cuota-prestamo', pagoCuotaPrestamoRoutes);
router.use('/tesoreria/tareas-automaticas', tareasAutomaticasRoutes);
router.use('/tesoreria/garantias-prestamo', garantiaPrestamoRoutes);
router.use('/tesoreria/lineas-credito', lineaCreditoRoutes);
router.use('/tesoreria/sublineas-credito', sublineaCreditoRoutes);
router.use('/tesoreria/tipos-prestamo', tipoPrestamoRoutes);
router.use('/tesoreria/inversiones-financieras', inversionFinancieraRoutes);
router.use('/tesoreria/movimientos-inversion', movimientoInversionRoutes);
router.use('/tesoreria/enums', enumsTesoreriaRoutes);

router.use('/tesoreria/flujo-caja-proyectado', flujoCajaProyectadoRoutes);
router.use('/tesoreria/ubicaciones-letra', ubicacionLetraRoutes);
router.use('/tesoreria/letras-cambio', letraCambioTesoreriaRoutes);
// ========================================
// 🆕 RUTAS - DEUDAS CON PERSONAL
// ========================================
router.use('/tesoreria/tipos-deuda-personal', tipoDeudaPersonalRoutes);
router.use('/tesoreria/deudas-con-personal', deudaConPersonalRoutes);
router.use('/tesoreria/pagos-deuda-personal', pagoDeudaPersonalRoutes);
router.use('/tesoreria/categorias-tipo-deuda-personal', categoriaTipoDeudaPersonalRoutes);
// ========================================
// 🆕 RUTAS - RECURSOS HUMANOS Y PLANILLAS (FASE 1)
// ========================================
router.use('/recursos-humanos/regimenes-laborales', regimenLaboralRoutes);
router.use('/recursos-humanos/entidades-pension', entidadPensionRoutes);
router.use('/recursos-humanos/tarifas-entidad-pension', tarifaEntidadPensionRoutes);
router.use('/recursos-humanos/parametros-legales', parametroLegalRoutes);
router.use('/recursos-humanos/contratos-personal', contratoPersonalRoutes);
router.use('/recursos-humanos/vacaciones', vacacionesRoutes);
router.use('/recursos-humanos/conceptos-planilla', conceptoPlanillaRoutes);
router.use('/recursos-humanos/planillas', planillaRoutes);
router.use('/recursos-humanos/cierre-planilla', cierrePlanillaRoutes);
router.use('/recursos-humanos/prestamos-personal', prestamoPersonalRoutes);
router.use('/aprobaciones', aprobacionGerenteRoutes);
router.use('/guias-remision', guiaRemisionElectronicaRoutes);
router.use('/conductores-entidad', conductorEntidadRoutes);
router.use('/recursos-humanos/asistencia', asistenciaRoutes);
router.use('/recursos-humanos/plame-4ta', plame4taRoutes);
router.use('/tesoreria/tipo-detraccion', tipoDetraccionRoutes);

// ========================================
// 🆕 RUTAS - DEUDAS TRIBUTARIAS
// ========================================
router.use('/tesoreria/categorias-tipo-deuda-tributaria', categoriaTipoDeudaTributariaRoutes);
router.use('/tesoreria/tipos-deuda-tributaria', tipoDeudaTributariaRoutes);
router.use('/tesoreria/deudas-tributarias', deudaTributariaRoutes);
router.use('/tesoreria/detracciones', detraccionRoutes);
router.use('/tesoreria/retenciones', retencionRoutes);
router.use('/tesoreria/declaraciones-retencion', declaracionRetencionRoutes);
router.use('/tesoreria/percepciones', percepcionRoutes);
router.use('/tesoreria/transferencias', transferenciaInternaRoutes);
router.use('/tesoreria/operaciones', reversionOperacionCajaRoutes);
router.use('/tesoreria/prestamos-relacionados', prestamoRelacionadoRoutes);
router.use('/tesoreria/prestamos-entidad', prestamoEntidadRoutes);
router.use('/tesoreria/gastos-bancarios', gastoBancarioRoutes);
router.use('/tesoreria/letras-operaciones', letraCambioOperacionRoutes);
router.use('/tesoreria/pagos-deuda-tributaria', pagoDeudaTributariaRoutes);
router.use('/tesoreria/pagos-letra-cambio', pagoLetraCambioRoutes);
router.use('/tesoreria/endosos-letra-cambio', endosoLetraCambioRoutes);
router.use('/tesoreria/tipos-retencion-percepcion', tipoRetencionPercepcionRoutes);
router.use('/tesoreria/presupuestos-anuales', presupuestoAnualRoutes);
router.use('/tesoreria/ejecuciones-presupuestales', ejecucionPresupuestalRoutes);
router.use('/tesoreria/migracion-asientos-prestamos', migracionAsientosPrestamosRoutes);
// Rutas para DocumentoDinamico (obtener documentos por modelo)
router.use('/documentos', documentoDinamicoRoutes);

// Rutas para Letras de Cambio
router.use('/letras-cambio', letraCambioRoutes);
// Rutas para Presupuestos
router.use('/presupuestos', presupuestoRoutes);

// Rutas para Videoconferencias (Jitsi Meet)
router.use('/videoconferencias', videoconferenciaRoutes);
// Rutas para ParticipanteReunion
router.use('/participantes-reunion', participanteReunionRoutes);
// Rutas para GrabacionReunion
router.use('/grabaciones-reunion', grabacionReunionRoutes);
// Rutas para Notificaciones
router.use('/notificaciones', notificacionRoutes);

// Rutas para Sistema PDF V2 (Unificado)
router.use('/pdf', pdfRoutes);

export default router;
