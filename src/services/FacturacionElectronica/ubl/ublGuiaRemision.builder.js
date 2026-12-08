import { ValidationError } from '../../../utils/errors.js';

/**
 * Generador del XML UBL 2.1 (DespatchAdvice, estándar SUNAT GRE 2.0) de la GUÍA DE REMISIÓN ELECTRÓNICA REMITENTE (09).
 *
 * - Funciones puras: no acceden a la base de datos ni a la red. Reciben la guía ya normalizada (ver `GuiaRemisionDatos`) y devuelven el XML
 *   SIN firmar; la firma y el envío a SUNAT los hace Smart PSE (con las credenciales OAuth2 del propio RUC emisor).
 * - `validarGuia` revisa todo ANTES de enviar: cada firma consume un crédito del paquete, por eso se informan todos los problemas juntos,
 *   con un mensaje accionable.
 * - Serie del remitente: debe empezar con "T" (SUNAT). La numeración del portal SOL (por ejemplo EG07) no se usa aquí.
 * - La estructura sigue los catálogos 18 (modalidad de traslado), 20 (motivo de traslado), 06 (documento de identidad) y 03 (unidad de medida).
 *   Antes de usarla en producción se debe validar con el entorno DEMO de Smart PSE (beta de SUNAT): los rechazos de SUNAT 2xxx/3xxx informan
 *   exactamente qué nodo corregir.
 *
 * @typedef {Object} GuiaRemisionDatos
 * @property {{ruc:string, razonSocial:string}} empresa
 * @property {string} serie                       Ej. "T001"
 * @property {number|string} correlativo
 * @property {Date|string} fechaEmision
 * @property {string} [horaEmision]               "HH:mm:ss"
 * @property {Date|string} fechaInicioTraslado
 * @property {Date|string} [fechaEntregaTransportista] Transporte público: fecha de entrega de los bienes al transportista (por defecto, la de inicio del traslado)
 * @property {string} codigoMotivoTraslado        Catálogo 20 (01 Venta, 04 Traslado entre establecimientos de la misma empresa, ...)
 * @property {string} [descripcionMotivoTraslado]
 * @property {'01'|'02'} codigoModalidadTransporte Catálogo 18: 01 público, 02 privado
 * @property {{tipoDocumento:string, numeroDocumento:string, razonSocial:string}} destinatario
 * @property {{ubigeo:string, direccion:string, codigoEstablecimiento?:string}} partida
 * @property {{ubigeo:string, direccion:string, codigoEstablecimiento?:string}} llegada
 * @property {number} pesoBrutoTotal
 * @property {string} [unidadPeso]                Por defecto KGM
 * @property {number} [numeroBultos]
 * @property {{retornoEnvases?:boolean, transbordo?:boolean, vehiculoM1L?:boolean, registrarVehiculosConductores?:boolean}} [indicadores]
 * @property {{tipoDocumento?:string, numeroDocumento:string, razonSocial:string, registroMtc?:string}} [transportista] Modalidad pública
 * @property {Array<{placa:string, tuce?:string, principal?:boolean}>} [vehiculos]
 * @property {Array<{tipoDocumento?:string, numeroDocumento:string, nombres:string, apellidos:string, licencia:string, principal?:boolean}>} [conductores]
 * @property {Array<{numero?:number, codigo?:string, codigoSunat?:string, descripcion:string, unidad:string, cantidad:number}>} detalles
 * @property {{tipo:string, numero:string}} [documentoRelacionado]  Ej. { tipo: '01', numero: 'F001-123' }
 * @property {string} [observaciones]
 */

const NS = {
  des: 'urn:oasis:names:specification:ubl:schema:xsd:DespatchAdvice-2',
  cac: 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
  cbc: 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
  ds: 'http://www.w3.org/2000/09/xmldsig#',
  ext: 'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2',
};

const LISTA_CATALOGO_06 = 'schemeName="Documento de Identidad" schemeAgencyName="PE:SUNAT" schemeURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06"';
const MODALIDAD = { PUBLICO: '01', PRIVADO: '02' };
const UNIDAD_PESO_DEFECTO = 'KGM';

const esc = (valor) =>
  String(valor ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const fechaISO = (fecha) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(new Date(fecha));
const horaLima = (fecha) => new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Lima', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(fecha));
const cantidad = (valor, decimales = 3) => Number(valor).toFixed(decimales).replace(/\.?0+$/, (cola) => (cola.startsWith('.') ? '' : cola));

const correlativo8 = (g) => String(Number(g.correlativo)).padStart(8, '0');

/** Indicadores del traslado (catálogo de instrucciones especiales de SUNAT), solo los marcados. */
const instruccionesEspeciales = (indicadores = {}) =>
  [
    indicadores.retornoEnvases && 'SUNAT_Envio_IndicadorRetornoVehiculoEnvaseVacio',
    indicadores.vehiculoM1L && 'SUNAT_Envio_IndicadorTrasladoVehiculoM1L',
    indicadores.registrarVehiculosConductores && 'SUNAT_Envio_IndicadorVehiculoConductoresTransp',
  ]
    .filter(Boolean)
    .map((texto) => `<cbc:SpecialInstructions>${texto}</cbc:SpecialInstructions>`)
    .join('');

/**
 * Revisa la guía antes de generar el XML. Devuelve la lista de problemas (vacía si está correcta).
 */
export const validarGuia = (g) => {
  const problemas = [];
  const exigir = (condicion, mensaje) => {
    if (!condicion) problemas.push(mensaje);
  };
  const ubigeoValido = (u) => /^\d{6}$/.test(String(u ?? '').trim());

  exigir(/^\d{11}$/.test(String(g.empresa?.ruc ?? '').trim()), 'La empresa emisora no tiene un RUC válido de 11 dígitos.');
  exigir(g.empresa?.razonSocial, 'La empresa emisora no tiene razón social.');
  exigir(
    /^T[A-Z0-9]{3}$/.test(String(g.serie ?? '').trim().toUpperCase()),
    `La serie "${g.serie || ''}" no es válida para una guía remitente: debe tener 4 caracteres y empezar con T (por ejemplo T001).`,
  );
  exigir(Number.isInteger(Number(g.correlativo)) && Number(g.correlativo) > 0 && Number(g.correlativo) <= 99999999, 'El correlativo de la guía debe ser un entero de hasta 8 dígitos.');
  exigir(g.fechaEmision && !Number.isNaN(new Date(g.fechaEmision).getTime()), 'Falta la fecha de emisión de la guía.');
  exigir(g.fechaInicioTraslado && !Number.isNaN(new Date(g.fechaInicioTraslado).getTime()), 'Falta la fecha de inicio del traslado.');
  if (g.fechaEmision && g.fechaInicioTraslado && fechaISO(g.fechaInicioTraslado) < fechaISO(g.fechaEmision)) {
    problemas.push('La fecha de inicio del traslado no puede ser anterior a la fecha de emisión de la guía.');
  }
  exigir(/^\d{2}$/.test(String(g.codigoMotivoTraslado ?? '').trim()), 'Falta el motivo de traslado (catálogo 20 de SUNAT). Configúrelo en el concepto del movimiento de almacén.');
  exigir([MODALIDAD.PUBLICO, MODALIDAD.PRIVADO].includes(g.codigoModalidadTransporte), 'Indique la modalidad de transporte: público (con transportista) o privado (con vehículo y conductor propios).');

  exigir(g.destinatario?.numeroDocumento && g.destinatario?.razonSocial, 'Falta el destinatario de la guía (documento y razón social).');
  exigir(ubigeoValido(g.partida?.ubigeo) && g.partida?.direccion, 'El punto de partida necesita ubigeo de 6 dígitos y dirección.');
  exigir(ubigeoValido(g.llegada?.ubigeo) && g.llegada?.direccion, 'El punto de llegada necesita ubigeo de 6 dígitos y dirección.');
  exigir(Number(g.pesoBrutoTotal) > 0, 'El peso bruto total de la carga debe ser mayor a cero.');

  if (g.codigoModalidadTransporte === MODALIDAD.PUBLICO) {
    exigir(g.transportista?.numeroDocumento && g.transportista?.razonSocial, 'El transporte público exige el transportista (RUC y razón social).');
    // SUNAT exige el registro MTC, el vehículo y el conductor del transportista solo cuando el remitente los registra en su guía
    // (indicador "registrar vehículos y conductores del transportista"); si no, el transportista emite su propia guía
    if (g.indicadores?.registrarVehiculosConductores) {
      exigir(g.transportista?.registroMtc, `El transportista${g.transportista?.razonSocial ? ` ${g.transportista.razonSocial}` : ''} no tiene número de registro MTC: es obligatorio cuando la guía registra sus vehículos y conductores.`);
      exigir((g.vehiculos || []).some((v) => v.placa), 'Falta el vehículo del transportista (placa): la guía registra los vehículos y conductores del transportista.');
      exigir((g.conductores || []).some((c) => c.numeroDocumento), 'Falta el conductor del transportista: la guía registra los vehículos y conductores del transportista.');
    }
  }
  if (g.codigoModalidadTransporte === MODALIDAD.PRIVADO && !g.indicadores?.vehiculoM1L) {
    exigir((g.vehiculos || []).some((v) => v.placa), 'El transporte privado exige al menos un vehículo con su placa.');
    exigir((g.conductores || []).some((c) => c.numeroDocumento), 'El transporte privado exige al menos un conductor con su documento.');
  }
  (g.conductores || []).forEach((c, i) => {
    exigir(c.nombres && c.apellidos && c.licencia, `El conductor ${i + 1} necesita nombres, apellidos y número de licencia de conducir.`);
  });

  exigir(Array.isArray(g.detalles) && g.detalles.length > 0, 'La guía no tiene bienes por trasladar.');
  (g.detalles || []).forEach((d, i) => {
    exigir(String(d.descripcion ?? '').trim(), `El bien ${i + 1} no tiene descripción.`);
    exigir(String(d.unidad ?? '').trim(), `El bien ${i + 1} no tiene unidad de medida (catálogo 03 de SUNAT, por ejemplo NIU o KGM).`);
    exigir(Number(d.cantidad) > 0, `El bien ${i + 1} debe tener una cantidad mayor a cero.`);
  });
  if (g.documentoRelacionado?.numero) {
    exigir(/^[A-Z0-9]{4}-\d{1,8}$/.test(String(g.documentoRelacionado.numero).trim()), `El documento relacionado "${g.documentoRelacionado.numero}" no tiene el formato SERIE-NUMERO (por ejemplo F001-123).`);
  }
  return problemas;
};

const direccionXml = (punto) =>
  `<cbc:ID schemeAgencyName="PE:INEI" schemeName="Ubigeo">${esc(String(punto.ubigeo).trim())}</cbc:ID>` +
  (punto.codigoEstablecimiento ? `<cbc:AddressTypeCode listAgencyName="PE:SUNAT" listName="Establecimientos anexos">${esc(punto.codigoEstablecimiento)}</cbc:AddressTypeCode>` : '') +
  `<cac:AddressLine><cbc:Line><![CDATA[${punto.direccion}]]></cbc:Line></cac:AddressLine>`;

/**
 * Genera el XML de la guía SIN firmar. Lanza ValidationError con todos los problemas si la guía no está completa.
 */
export const construirXmlGuia = (g) => {
  const problemas = validarGuia(g);
  if (problemas.length > 0) {
    const error = new ValidationError(`La guía de remisión no se puede generar: ${problemas.join(' ')}`);
    error.problemas = problemas;
    throw error;
  }

  const ruc = String(g.empresa.ruc).trim();
  const serie = String(g.serie).trim().toUpperCase();
  const esPublico = g.codigoModalidadTransporte === MODALIDAD.PUBLICO;
  const principal = (lista = []) => [...lista].sort((a, b) => Number(Boolean(b.principal)) - Number(Boolean(a.principal)));
  const docDestinatario = String(g.destinatario.tipoDocumento || '6');

  const transportista = esPublico
    ? `<cac:CarrierParty><cac:PartyIdentification><cbc:ID schemeID="${esc(g.transportista.tipoDocumento || '6')}" ${LISTA_CATALOGO_06}>${esc(g.transportista.numeroDocumento)}</cbc:ID></cac:PartyIdentification>` +
      `<cac:PartyLegalEntity><cbc:RegistrationName><![CDATA[${g.transportista.razonSocial}]]></cbc:RegistrationName>` +
      (g.transportista.registroMtc ? `<cbc:CompanyID schemeID="MTC">${esc(g.transportista.registroMtc)}</cbc:CompanyID>` : '') +
      `</cac:PartyLegalEntity></cac:CarrierParty>`
    : '';

  // Transporte público: desde junio 2026 SUNAT exige la fecha de entrega de los bienes al transportista (error 3617). Si no se informa,
  // es la misma fecha de inicio del traslado
  const entregaTransportista = esPublico
    ? `<cac:LoadingTransportEvent><cbc:OccurrenceDate>${fechaISO(g.fechaEntregaTransportista || g.fechaInicioTraslado)}</cbc:OccurrenceDate></cac:LoadingTransportEvent>`
    : '';

  const conductores = principal(g.conductores)
    .filter((c) => c.numeroDocumento)
    .map(
      (c, i) =>
        `<cac:DriverPerson><cbc:ID schemeID="${esc(c.tipoDocumento || '1')}" ${LISTA_CATALOGO_06}>${esc(c.numeroDocumento)}</cbc:ID>` +
        `<cbc:FirstName>${esc(c.nombres)}</cbc:FirstName><cbc:FamilyName>${esc(c.apellidos)}</cbc:FamilyName>` +
        `<cbc:JobTitle>${i === 0 ? 'Principal' : 'Secundario'}</cbc:JobTitle>` +
        `<cac:IdentityDocumentReference><cbc:ID>${esc(c.licencia)}</cbc:ID></cac:IdentityDocumentReference></cac:DriverPerson>`,
    )
    .join('');

  const vehiculos = principal(g.vehiculos).filter((v) => v.placa);
  const unidadesTransporte = vehiculos.length
    ? `<cac:TransportHandlingUnit>${vehiculos
        .map(
          (v) =>
            `<cac:TransportEquipment><cbc:ID>${esc(String(v.placa).replace(/[\s-]/g, '').toUpperCase())}</cbc:ID>` +
            (v.tuce ? `<cac:ShipmentDocumentReference><cbc:ID>${esc(v.tuce)}</cbc:ID></cac:ShipmentDocumentReference>` : '') +
            `</cac:TransportEquipment>`,
        )
        .join('')}</cac:TransportHandlingUnit>`
    : '';

  const lineas = g.detalles
    .map((d, i) => {
      const numero = d.numero || i + 1;
      return (
        `<cac:DespatchLine><cbc:ID>${numero}</cbc:ID>` +
        `<cbc:DeliveredQuantity unitCode="${esc(String(d.unidad).trim().toUpperCase())}">${cantidad(d.cantidad)}</cbc:DeliveredQuantity>` +
        `<cac:OrderLineReference><cbc:LineID>${numero}</cbc:LineID></cac:OrderLineReference>` +
        `<cac:Item><cbc:Description><![CDATA[${String(d.descripcion).replace(/\s+/g, ' ').trim()}]]></cbc:Description>` +
        (d.codigo ? `<cac:SellersItemIdentification><cbc:ID>${esc(d.codigo)}</cbc:ID></cac:SellersItemIdentification>` : '') +
        (d.codigoSunat ? `<cac:CommodityClassification><cbc:ItemClassificationCode listID="UNSPSC" listAgencyName="GS1 US" listName="Item Classification">${esc(d.codigoSunat)}</cbc:ItemClassificationCode></cac:CommodityClassification>` : '') +
        `</cac:Item></cac:DespatchLine>`
      );
    })
    .join('');

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<DespatchAdvice xmlns="${NS.des}" xmlns:cac="${NS.cac}" xmlns:cbc="${NS.cbc}" xmlns:ds="${NS.ds}" xmlns:ext="${NS.ext}">`,
    // Contenedor donde Smart PSE inserta la firma digital
    `<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>`,
    `<cbc:UBLVersionID>2.1</cbc:UBLVersionID><cbc:CustomizationID>2.0</cbc:CustomizationID>`,
    // El correlativo va con 8 dígitos, igual que en el nombre del archivo (RUC-09-SERIE-00000001)
    `<cbc:ID>${serie}-${correlativo8(g)}</cbc:ID>`,
    `<cbc:IssueDate>${fechaISO(g.fechaEmision)}</cbc:IssueDate>`,
    `<cbc:IssueTime>${esc(g.horaEmision || horaLima(g.fechaEmision))}</cbc:IssueTime>`,
    `<cbc:DespatchAdviceTypeCode listAgencyName="PE:SUNAT" listName="Tipo de Documento" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01">09</cbc:DespatchAdviceTypeCode>`,
    g.observaciones ? `<cbc:Note><![CDATA[${String(g.observaciones).replace(/\s+/g, ' ').trim().slice(0, 250)}]]></cbc:Note>` : '',
    g.documentoRelacionado?.numero
      ? `<cac:AdditionalDocumentReference><cbc:ID>${esc(String(g.documentoRelacionado.numero).trim())}</cbc:ID><cbc:DocumentTypeCode listAgencyName="PE:SUNAT" listName="Tipo de Documento" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01">${esc(g.documentoRelacionado.tipo || '01')}</cbc:DocumentTypeCode></cac:AdditionalDocumentReference>`
      : '',
    // Firma: el Id no puede empezar con dígito (prefijo SIGN-); debe coincidir con la URI de abajo. El valor lo inserta Smart PSE.
    `<cac:Signature><cbc:ID>SIGN-${ruc}</cbc:ID><cac:SignatoryParty><cac:PartyIdentification><cbc:ID>${ruc}</cbc:ID></cac:PartyIdentification>` +
      `<cac:PartyName><cbc:Name><![CDATA[${g.empresa.razonSocial}]]></cbc:Name></cac:PartyName></cac:SignatoryParty>` +
      `<cac:DigitalSignatureAttachment><cac:ExternalReference><cbc:URI>#SIGN-${ruc}</cbc:URI></cac:ExternalReference></cac:DigitalSignatureAttachment></cac:Signature>`,
    // Remitente (emisor)
    // GRE 2.0: el documento va en cac:Party/cac:PartyIdentification (Smart PSE lee el RUC de ese nodo; CustomerAssignedAccountID es del formato anterior)
    `<cac:DespatchSupplierParty><cac:Party>` +
      `<cac:PartyIdentification><cbc:ID schemeID="6" ${LISTA_CATALOGO_06}>${ruc}</cbc:ID></cac:PartyIdentification>` +
      `<cac:PartyLegalEntity><cbc:RegistrationName><![CDATA[${g.empresa.razonSocial}]]></cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:DespatchSupplierParty>`,
    // Destinatario
    `<cac:DeliveryCustomerParty><cac:Party>` +
      `<cac:PartyIdentification><cbc:ID schemeID="${esc(docDestinatario)}" ${LISTA_CATALOGO_06}>${esc(g.destinatario.numeroDocumento)}</cbc:ID></cac:PartyIdentification>` +
      `<cac:PartyLegalEntity><cbc:RegistrationName><![CDATA[${g.destinatario.razonSocial}]]></cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:DeliveryCustomerParty>`,
    // Traslado
    `<cac:Shipment><cbc:ID>SUNAT_Envio</cbc:ID>` +
      `<cbc:HandlingCode listAgencyName="PE:SUNAT" listName="Motivo de traslado" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo20">${esc(g.codigoMotivoTraslado)}</cbc:HandlingCode>` +
      (g.descripcionMotivoTraslado ? `<cbc:HandlingInstructions>${esc(g.descripcionMotivoTraslado)}</cbc:HandlingInstructions>` : '') +
      `<cbc:GrossWeightMeasure unitCode="${esc(g.unidadPeso || UNIDAD_PESO_DEFECTO)}">${cantidad(g.pesoBrutoTotal)}</cbc:GrossWeightMeasure>` +
      (g.numeroBultos ? `<cbc:TotalTransportHandlingUnitQuantity>${Number(g.numeroBultos)}</cbc:TotalTransportHandlingUnitQuantity>` : '') +
      instruccionesEspeciales(g.indicadores) +
      `<cbc:SplitConsignmentIndicator>${g.indicadores?.transbordo ? 'true' : 'false'}</cbc:SplitConsignmentIndicator>` +
      `<cac:ShipmentStage><cbc:TransportModeCode listAgencyName="PE:SUNAT" listName="Modalidad de traslado" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo18">${g.codigoModalidadTransporte}</cbc:TransportModeCode>` +
      `<cac:TransitPeriod><cbc:StartDate>${fechaISO(g.fechaInicioTraslado)}</cbc:StartDate></cac:TransitPeriod>` +
      transportista +
      entregaTransportista +
      conductores +
      `</cac:ShipmentStage>` +
      `<cac:Delivery><cac:DeliveryAddress>${direccionXml(g.llegada)}</cac:DeliveryAddress>` +
      `<cac:Despatch><cac:DespatchAddress>${direccionXml(g.partida)}</cac:DespatchAddress></cac:Despatch></cac:Delivery>` +
      unidadesTransporte +
      `</cac:Shipment>`,
    lineas,
    `</DespatchAdvice>`,
  ]
    .filter(Boolean)
    .join('');
};

export const MODALIDAD_TRANSPORTE = MODALIDAD;
