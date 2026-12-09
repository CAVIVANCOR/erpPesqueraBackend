import fs from 'fs';
import path from 'path';
import prisma from '../../config/prismaClient.js';
import { NotFoundError, ValidationError, ConflictError } from '../../utils/errors.js';
import smartpseService from './smartpse.service.js';
import { construirXmlGuia, validarGuia, MODALIDAD_TRANSPORTE } from './ubl/ublGuiaRemision.builder.js';

/**
 * Guía de remisión electrónica REMITENTE (09) de un movimiento de almacén, emitida por Smart PSE hacia la API de guías de SUNAT.
 *
 * La guía ES el movimiento de almacén (venta o traslado interno): sus datos salen del propio movimiento (destinatario, puntos de
 * partida y llegada, transportista, vehículo, conductor y bienes) y el resultado de SUNAT se guarda en él (numGuiaSunat, estado, ticket,
 * mensaje y archivos). Flujo:
 *  1. Validar TODO antes de consumir correlativo y crédito (ver validarGuia).
 *  2. Asignar el correlativo de la serie electrónica de guías (tipo de documento 09) con bloqueo de fila.
 *  3. Enviar a Smart PSE: la guía NO queda aceptada al enviarla; SUNAT devuelve un ticket que se consulta hasta obtener el CDR.
 *  4. Una guía rechazada o con error de conexión conserva su número: se corrige y se reenvía con el MISMO número.
 */

export const DIRECTORIO_GUIAS = path.join(process.cwd(), 'uploads', 'guias-remision');

// Catálogo 20 de SUNAT: motivo de traslado (descripción que se imprime en la guía)
const MOTIVOS_TRASLADO = {
  '01': 'Venta',
  '02': 'Compra',
  '03': 'Venta con entrega a terceros',
  '04': 'Traslado entre establecimientos de la misma empresa',
  '05': 'Consignación',
  '06': 'Devolución',
  '07': 'Recojo de bienes transformados',
  '08': 'Importación',
  '09': 'Exportación',
  '13': 'Otros',
  '14': 'Venta sujeta a confirmación del comprador',
  '17': 'Traslado de bienes para transformación',
  '18': 'Traslado emisor itinerante CP',
  '19': 'Traslado a zona primaria',
};

// Código SUNAT (catálogo 03) de la unidad de medida según su símbolo en el ERP; cualquier otro se informa como NIU (unidad)
const UNIDAD_SUNAT_POR_SIMBOLO = { KG: 'KGM', KGS: 'KGM', TN: 'TNE', TM: 'TNE', TON: 'TNE', L: 'LTR', LT: 'LTR', LTS: 'LTR', M: 'MTR', MT: 'MTR', CJ: 'BX', CAJA: 'BX' };

const ESTADO = { PENDIENTE: 'PENDIENTE', ACEPTADA: 'ACEPTADA', RECHAZADA: 'RECHAZADA' };

const dormir = (ms) => new Promise((resolver) => setTimeout(resolver, ms));

const cargarMovimiento = async (id) => {
  const movimiento = await prisma.movimientoAlmacen.findUnique({
    where: { id: BigInt(id) },
    include: {
      empresa: true,
      entidadComercial: true,
      conceptoMovAlmacen: true,
      detalles: { orderBy: { id: 'asc' }, include: { producto: { include: { unidadMedida: true } } } },
    },
  });
  if (!movimiento) throw new NotFoundError('Movimiento de almacén no encontrado.');
  return movimiento;
};

/** Credenciales OAuth2 del RUC: las de guías de la empresa; si no las cargó, se usan las de la API SUNAT que ya tenga (usuario SOL, clave SOL, Client ID y Secret). */
const credencialesDe = (empresa) => ({
  solUsuario: empresa.greSolUsuario || empresa.sunatUsuarioSol,
  solClave: empresa.greSolClave || empresa.sunatClaveSol,
  clientId: empresa.greClientId || empresa.sunatClientId,
  clientSecret: empresa.greClientSecret || empresa.sunatClientSecret,
});

const tipoDocumentoIdentidad = (numero) => {
  const limpio = String(numero || '').trim();
  return limpio.length === 11 ? '6' : limpio.length === 8 ? '1' : '4';
};

const puntoDeDireccion = async (direccionId, etiqueta) => {
  if (!direccionId) return null;
  const direccion = await prisma.direccionEntidad.findUnique({ where: { id: direccionId }, include: { ubigeo: true } });
  if (!direccion) throw new ValidationError(`La dirección de ${etiqueta} del movimiento ya no existe.`);
  return {
    ubigeo: direccion.ubigeo?.codigo,
    ubigeoDescripcion: direccion.ubigeo?.nombreDistrito || null,
    direccion: String(direccion.direccionArmada || direccion.direccion || '').trim(),
  };
};

/**
 * Arma los datos de la guía (`GuiaRemisionDatos` del generador de XML) desde el movimiento de almacén. No consume nada: se usa para
 * validar, enviar y para el PDF.
 */
const armarDatos = async (movimiento, { serie, correlativo }) => {
  const [partida, llegada, transportista, vehiculo, conductor] = await Promise.all([
    puntoDeDireccion(movimiento.dirOrigenId, 'origen (punto de partida)'),
    puntoDeDireccion(movimiento.dirDestinoId, 'destino (punto de llegada)'),
    movimiento.transportistaId ? prisma.entidadComercial.findUnique({ where: { id: movimiento.transportistaId } }) : null,
    movimiento.vehiculoId ? prisma.vehiculoEntidad.findUnique({ where: { id: movimiento.vehiculoId } }) : null,
    movimiento.conductorId ? prisma.conductorEntidad.findUnique({ where: { id: movimiento.conductorId } }) : null,
  ]);

  // Documento relacionado: la factura de la venta, si ya está emitida
  let documentoRelacionado = null;
  if (movimiento.pedidoVentaId) {
    const venta = await prisma.preFactura.findUnique({ where: { id: movimiento.pedidoVentaId }, select: { numeroDocumentoFinal: true } });
    if (venta?.numeroDocumentoFinal && /^[A-Z0-9]{4}-\d{1,8}$/.test(venta.numeroDocumentoFinal)) {
      documentoRelacionado = { tipo: venta.numeroDocumentoFinal.startsWith('B') ? '03' : '01', numero: venta.numeroDocumentoFinal };
    }
  }

  const pesos = movimiento.detalles.map((d) => Number(d.peso ?? 0));
  const hoy = new Date();
  const fechaDocumento = new Date(movimiento.fechaDocumento);
  const codigoMotivo = movimiento.conceptoMovAlmacen?.codigoMotivoTrasladoSunat || null;
  const esPublico = Boolean(transportista);

  return {
    empresa: movimiento.empresa,
    serie,
    correlativo,
    fechaEmision: hoy,
    // SUNAT exige que el traslado inicie en la fecha de emisión o después
    fechaInicioTraslado: fechaDocumento > hoy ? fechaDocumento : hoy,
    codigoMotivoTraslado: codigoMotivo,
    descripcionMotivoTraslado: MOTIVOS_TRASLADO[codigoMotivo] || null,
    codigoModalidadTransporte: esPublico ? MODALIDAD_TRANSPORTE.PUBLICO : MODALIDAD_TRANSPORTE.PRIVADO,
    destinatario: movimiento.entidadComercial
      ? { tipoDocumento: tipoDocumentoIdentidad(movimiento.entidadComercial.numeroDocumento), numeroDocumento: movimiento.entidadComercial.numeroDocumento, razonSocial: movimiento.entidadComercial.razonSocial }
      : null,
    partida,
    llegada,
    pesoBrutoTotal: pesos.reduce((suma, p) => suma + p, 0),
    unidadPeso: 'KGM',
    // Con transportista, la guía registra su vehículo y su conductor (el transportista no emite guía propia)
    indicadores: { registrarVehiculosConductores: esPublico && Boolean(vehiculo || conductor) },
    transportista: transportista
      ? { tipoDocumento: tipoDocumentoIdentidad(transportista.numeroDocumento), numeroDocumento: transportista.numeroDocumento, razonSocial: transportista.razonSocial, registroMtc: transportista.registroMtc }
      : null,
    vehiculos: vehiculo ? [{ placa: vehiculo.placa, tuce: vehiculo.tuceCertificado, principal: true }] : [],
    conductores: conductor
      ? [{ tipoDocumento: conductor.codigoTipoDocumento, numeroDocumento: conductor.numeroDocumento, nombres: conductor.nombres, apellidos: conductor.apellidos, licencia: conductor.numeroLicencia, principal: true }]
      : [],
    detalles: movimiento.detalles.map((d, i) => ({
      numero: i + 1,
      codigo: d.producto?.id != null ? String(d.producto.id) : null,
      descripcion: d.producto?.descripcionArmada || d.producto?.descripcionBase,
      unidad: UNIDAD_SUNAT_POR_SIMBOLO[String(d.producto?.unidadMedida?.simbolo || '').toUpperCase()] || 'NIU',
      cantidad: Number(d.cantidad),
    })),
    documentoRelacionado,
    observaciones: movimiento.observaciones || null,
  };
};

/** Problemas que impiden emitir (la lista completa, para corregir todo de una vez). */
const problemasDe = (datos, movimiento) => {
  const problemas = [];
  if (!datos.destinatario) problemas.push('El movimiento no tiene destinatario (entidad comercial).');
  if (!datos.partida) problemas.push('El movimiento no tiene dirección de origen (punto de partida).');
  if (!datos.llegada) problemas.push('El movimiento no tiene dirección de destino (punto de llegada).');
  if (!datos.codigoMotivoTraslado) problemas.push(`El concepto de almacén "${movimiento.conceptoMovAlmacen?.descripcion || ''}" no tiene motivo de traslado SUNAT. Configúrelo en el mantenimiento de conceptos de almacén.`);
  if (movimiento.detalles.some((d) => d.peso == null || Number(d.peso) <= 0)) problemas.push('Todos los bienes del movimiento deben tener su peso (kg): hay líneas sin peso.');
  if (datos.destinatario && datos.partida && datos.llegada) problemas.push(...validarGuia(datos).filter((p) => !p.startsWith('El peso bruto total')));
  else problemas.push(...validarGuia({ ...datos, destinatario: datos.destinatario || {}, partida: datos.partida || {}, llegada: datos.llegada || {} }).filter((p) => !/destinatario|punto de (partida|llegada)|peso bruto/i.test(p)));
  return [...new Set(problemas)];
};

/** Serie electrónica activa de guías (tipo de documento SUNAT 09) de la empresa. */
const buscarSerieGuia = async (empresaId) => {
  const tipo = await prisma.tipoDocumento.findFirst({ where: { codigoSunat: '09' } });
  const serie = tipo
    ? await prisma.serieDoc.findFirst({ where: { empresaId, tipoDocumentoId: tipo.id, esElectronica: true, activo: true }, orderBy: { id: 'asc' } })
    : null;
  if (!serie) {
    throw new ValidationError('La empresa no tiene una serie electrónica activa para guías de remisión (tipo de documento SUNAT 09, serie que empiece con T, por ejemplo T001). Créela en Almacén > Series de documento.');
  }
  return serie;
};

/** Asigna el correlativo con bloqueo de fila. Si el movimiento ya tiene número de guía (reenvío), no consume otro. */
const asignarNumeracion = async (movimiento, serieDoc) => {
  if (movimiento.numGuiaSunat) {
    const [serie, correlativo] = movimiento.numGuiaSunat.split('-');
    return { serie, correlativo: Number(correlativo) };
  }
  return prisma.$transaction(async (tx) => {
    const [fila] = await tx.$queryRaw`SELECT id, serie, correlativo FROM "SerieDoc" WHERE id = ${serieDoc.id} FOR UPDATE`;
    const correlativo = Number(fila.correlativo) + 1;
    const serie = String(fila.serie).toUpperCase();
    await tx.serieDoc.update({ where: { id: serieDoc.id }, data: { correlativo } });
    await tx.movimientoAlmacen.update({ where: { id: movimiento.id }, data: { numGuiaSunat: `${serie}-${String(correlativo).padStart(8, '0')}`, fechaGuiaSunat: new Date() } });
    return { serie, correlativo };
  });
};

const guardarArchivos = (movimiento, nombreArchivo, resultado) => {
  const fecha = new Date();
  const relativo = path.join(String(movimiento.empresaId), String(fecha.getFullYear()), String(fecha.getMonth() + 1).padStart(2, '0'));
  const carpeta = path.join(DIRECTORIO_GUIAS, relativo);
  fs.mkdirSync(carpeta, { recursive: true });
  const rutas = {};
  if (resultado.xmlFirmado) {
    const archivo = `${nombreArchivo}.${resultado.xmlFirmado.esZip ? 'zip' : 'xml'}`;
    fs.writeFileSync(path.join(carpeta, archivo), resultado.xmlFirmado.original);
    rutas.urlGuiaXml = path.join(relativo, archivo);
  }
  if (resultado.cdr) {
    const archivo = `R-${nombreArchivo}.${resultado.cdr.esZip ? 'zip' : 'xml'}`;
    fs.writeFileSync(path.join(carpeta, archivo), resultado.cdr.original);
    rutas.urlGuiaCdr = path.join(relativo, archivo);
  }
  return rutas;
};

/** Traduce la respuesta de Smart PSE/SUNAT al estado de la guía y lo guarda en el movimiento. */
const registrarResultado = async (movimiento, nombreArchivo, resultado) => {
  const estadoGuiaSunat = resultado.rechazado ? ESTADO.RECHAZADA : resultado.aceptado ? ESTADO.ACEPTADA : ESTADO.PENDIENTE;
  const mensaje = resultado.rechazado
    ? [resultado.errores, resultado.mensaje].flat().filter(Boolean).join(' | ')
    : [resultado.cdr?.codigo && `[${resultado.cdr.codigo}] ${resultado.cdr.descripcion || ''}`.trim(), ...(resultado.cdr?.notas || [])].filter(Boolean).join(' | ') || resultado.mensaje;
  const rutas = guardarArchivos(movimiento, nombreArchivo, resultado);
  await prisma.movimientoAlmacen.update({
    where: { id: movimiento.id },
    data: {
      estadoGuiaSunat,
      ticketGuiaSunat: resultado.ticket || movimiento.ticketGuiaSunat || null,
      mensajeGuiaSunat: String(mensaje || '').slice(0, 500) || null,
      ...rutas,
    },
  });
  return { estadoGuiaSunat, mensaje };
};

const nombreArchivoDe = (movimiento) => {
  const [serie, correlativo] = movimiento.numGuiaSunat.split('-');
  return smartpseService.construirNombreArchivo(movimiento.empresa.ruc, '09', serie, Number(correlativo));
};

/** Consulta el ticket pendiente de la guía: la primera consulta exitosa guarda el CDR (SUNAT invalida el ticket al resolverlo). */
const consultar = async (movimientoId) => {
  const movimiento = await cargarMovimiento(movimientoId);
  if (!movimiento.numGuiaSunat || movimiento.estadoGuiaSunat !== ESTADO.PENDIENTE) {
    throw new ConflictError('El movimiento no tiene una guía pendiente de respuesta de SUNAT.');
  }
  const nombreArchivo = nombreArchivoDe(movimiento);
  const { resultado } = await smartpseService.consultarGuia(movimiento.empresa, { nombreArchivo, credenciales: credencialesDe(movimiento.empresa) });
  if (resultado.enProceso) return { estadoGuiaSunat: ESTADO.PENDIENTE, numeroGuia: movimiento.numGuiaSunat, mensaje: resultado.mensaje };
  const registro = await registrarResultado(movimiento, nombreArchivo, resultado);
  return { ...registro, numeroGuia: movimiento.numGuiaSunat };
};

/** Emite la guía de remisión electrónica del movimiento de almacén. */
const generar = async (movimientoId) => {
  const movimiento = await cargarMovimiento(movimientoId);
  if (movimiento.estadoGuiaSunat === ESTADO.ACEPTADA) throw new ConflictError(`La guía ${movimiento.numGuiaSunat} ya fue aceptada por SUNAT.`);
  if (movimiento.estadoGuiaSunat === ESTADO.PENDIENTE && movimiento.numGuiaSunat) return consultar(movimientoId);

  const serieDoc = await buscarSerieGuia(movimiento.empresaId);
  // Se valida con un correlativo provisional: NO se consume número ni crédito si la guía está incompleta
  const provisional = await armarDatos(movimiento, { serie: String(serieDoc.serie).toUpperCase(), correlativo: 1 });
  const problemas = problemasDe(provisional, movimiento);
  if (problemas.length > 0) {
    const error = new ValidationError(`La guía de remisión no se puede generar: ${problemas.join(' ')}`);
    error.problemas = problemas;
    throw error;
  }

  const { serie, correlativo } = await asignarNumeracion(movimiento, serieDoc);
  const datos = await armarDatos(movimiento, { serie, correlativo });
  const xml = construirXmlGuia(datos);
  const nombreArchivo = smartpseService.construirNombreArchivo(movimiento.empresa.ruc, '09', serie, correlativo);

  const { resultado } = await smartpseService.emitirGuia(movimiento.empresa, { nombreArchivo, xml, credenciales: credencialesDe(movimiento.empresa) });
  let registro = await registrarResultado({ ...movimiento, numGuiaSunat: `${serie}-${String(correlativo).padStart(8, '0')}` }, nombreArchivo, resultado);

  // SUNAT suele resolver el ticket en pocos segundos: se consulta unas veces antes de dejar la guía pendiente
  for (let intento = 0; intento < 4 && registro.estadoGuiaSunat === ESTADO.PENDIENTE; intento += 1) {
    await dormir(2500);
    try {
      registro = await consultar(movimientoId);
    } catch (error) {
      break;
    }
  }
  return { ...registro, numeroGuia: `${serie}-${String(correlativo).padStart(8, '0')}` };
};

/**
 * Datos de la guía para el PDF (nunca incluye credenciales). Requiere que la guía ya tenga número.
 */
const datosParaPdf = async (movimientoId) => {
  const movimiento = await cargarMovimiento(movimientoId);
  if (!movimiento.numGuiaSunat) throw new ValidationError('El movimiento todavía no tiene guía de remisión electrónica generada.');
  const [serie, correlativo] = movimiento.numGuiaSunat.split('-');
  const datos = await armarDatos(movimiento, { serie, correlativo: Number(correlativo) });
  const { id, ruc, razonSocial, direccion, telefono, email, logo, facturacionElectronicaEntorno } = movimiento.empresa;
  return {
    ...datos,
    empresa: { id, ruc, razonSocial, direccion, telefono, email, logo, facturacionElectronicaEntorno },
    fechaEmision: movimiento.fechaGuiaSunat || datos.fechaEmision,
    numeroCompleto: `${serie} - ${String(correlativo).padStart(8, '0')}`,
    estadoGuiaSunat: movimiento.estadoGuiaSunat,
    descripcionMotivo: datos.descripcionMotivoTraslado,
  };
};

/** Ruta absoluta del XML firmado o del CDR de la guía (con protección contra rutas fuera de la carpeta de guías). */
const rutaArchivo = async (movimientoId, tipo) => {
  const movimiento = await cargarMovimiento(movimientoId);
  const relativa = tipo === 'cdr' ? movimiento.urlGuiaCdr : movimiento.urlGuiaXml;
  if (!relativa) throw new NotFoundError(`La guía no tiene ${tipo === 'cdr' ? 'CDR' : 'XML firmado'} guardado.`);
  const absoluta = path.resolve(DIRECTORIO_GUIAS, relativa);
  if (!absoluta.startsWith(path.resolve(DIRECTORIO_GUIAS)) || !fs.existsSync(absoluta)) throw new NotFoundError('El archivo de la guía no se encuentra en el servidor.');
  return absoluta;
};

export default { generar, consultar, datosParaPdf, rutaArchivo };
