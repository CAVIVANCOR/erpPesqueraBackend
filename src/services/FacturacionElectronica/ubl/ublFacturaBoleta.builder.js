import { ValidationError } from '../../../utils/errors.js';
import { numeroALetras } from '../../../utils/numeroALetras.js';

/**
 * Generador del XML UBL 2.1 (estándar SUNAT, CustomizationID 2.0) de FACTURA (01) y BOLETA DE VENTA (03).
 *
 * - Funciones puras: no acceden a la base de datos ni a la red. Reciben el ComprobanteElectronico ya cargado con sus
 *   relaciones y devuelven el XML SIN firmar; la firma y el envío a SUNAT los hace Smart PSE (Flujo A).
 * - El XML incluye el contenedor vacío de la firma (ext:UBLExtensions) y el nodo cac:Signature que exige SUNAT.
 * - `validarComprobante` revisa todo ANTES de enviar: cada firma consume un crédito del paquete y SUNAT rechaza con
 *   códigos 2xxx/3xxx lo que aquí se detecta, por eso se informan todos los problemas juntos, con un mensaje accionable.
 *
 * Alcance de esta versión: operaciones gravadas, exoneradas, inafectas y de exportación, con descuentos por línea,
 * contado o crédito con cuotas, y detracción. Quedan FUERA (se rechazan con un mensaje claro, no se generan mal):
 * transferencias gratuitas, ISC, ICBPER, anticipos, retención y percepción.
 *
 * Referencias: Anexo 9 de la RS 245-2017/SUNAT (estándar UBL 2.1) y catálogos SUNAT 01, 02, 06, 07, 51, 52 y 54.
 */

const ZONA_HORARIA = 'America/Lima';
const TOLERANCIA = 0.02; // Diferencia admitida por redondeo entre líneas y totales (en la moneda del comprobante)
const MONTO_MINIMO_BOLETA_CON_DOCUMENTO = 700; // En soles: desde este importe la boleta exige documento del cliente

// Código de establecimiento anexo del emisor; 0000 = domicilio fiscal. Las sedes todavía no guardan su código SUNAT.
const CODIGO_ESTABLECIMIENTO_DEFECTO = '0000';

// Tributo (catálogo 05) y categoría de impuesto (catálogo UN/ECE 5305) por categoría de afectación del IGV (catálogo 07)
const TRIBUTO_POR_CATEGORIA = {
  GRAVADO: { categoria: 'S', id: '1000', nombre: 'IGV', tipo: 'VAT' },
  EXONERADO: { categoria: 'E', id: '9997', nombre: 'EXO', tipo: 'VAT' },
  INAFECTO: { categoria: 'O', id: '9998', nombre: 'INA', tipo: 'FRE' },
  EXPORTACION: { categoria: 'G', id: '9995', nombre: 'EXP', tipo: 'FRE' },
};

// SUNAT admite hasta 500 caracteres en la descripción del ítem (cac:Item/cbc:Description)
const LIMITE_DESCRIPCION_ITEM = 500;

// Texto de la línea en el XML: descripción del producto y, debajo (salto de línea), la observación escrita en la venta.
// Si la línea se marcó sin descripción armada (mostrarDescripcionArmada = false) solo viaja la observación. Las líneas anteriores
// a este campo no lo traen (undefined) y siguen mostrando ambas.
export const textoDescripcionLinea = (d) =>
  [d.mostrarDescripcionArmada === false ? null : d.descripcion, d.observaciones]
    .map((texto) => String(texto ?? '').replace(/\r\n?/g, '\n').trim())
    .filter(Boolean)
    .join('\n');

const NOMBRE_MONEDA = { PEN: 'SOLES', USD: 'DOLARES AMERICANOS', EUR: 'EUROS' };

// Leyenda 1000 (monto en letras): la usan el XML y la representación impresa (PDF), que deben decir exactamente lo mismo
export const montoEnLetras = (c) => {
  const codigo = String(c.moneda?.codigoSunat || '').trim().toUpperCase();
  const nombre = NOMBRE_MONEDA[codigo] || String(c.moneda?.nombreLargo || codigo).toUpperCase();
  return numeroALetras(Number(c.totalComprobante), nombre);
};

const NS = {
  inv: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
  cac: 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
  cbc: 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
  ccts: 'urn:un:unece:uncefact:documentation:2',
  ds: 'http://www.w3.org/2000/09/xmldsig#',
  ext: 'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2',
  qdt: 'urn:oasis:names:specification:ubl:schema:xsd:QualifiedDatatypes-2',
  udt: 'urn:un:unece:uncefact:data:specification:UnqualifiedDataTypesSchemaModule:2',
  xsi: 'http://www.w3.org/2001/XMLSchema-instance',
};

const esc = (valor) =>
  String(valor ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
const dec = (valor, decimales = 2) => Number(valor || 0).toFixed(decimales);
const redondear2 = (valor) => Math.round((Number(valor || 0) + Number.EPSILON) * 100) / 100;
export const fechaISO = (fecha) => new Intl.DateTimeFormat('en-CA', { timeZone: ZONA_HORARIA }).format(new Date(fecha));
const mismaCifra = (a, b) => Math.abs(Number(a || 0) - Number(b || 0)) <= TOLERANCIA;

const codigoTipo = (c) => String(c.tipoComprobante?.codigoSunat || '').trim();

// Catálogo 06 de SUNAT: el ERP guarda el código con cero a la izquierda ("06" RUC, "01" DNI) pero el XML y las reglas
// usan "6", "1", "0"; los códigos con letras (carnet, pasaporte en otras tablas) se respetan tal cual
const codigoDocCliente = (v, porDefecto = '') => {
  const t = String(v ?? '').trim();
  if (!t) return porDefecto;
  return /^\d+$/.test(t) ? String(Number(t)) : t;
};
const numeroSerieCorrelativo = (c) => `${c.numeroSerie}-${c.numeroCorrelativo}`;
const categoriaDeLinea = (d) => d.tipoAfectacionIGV?.categoria;

/**
 * Revisa el comprobante contra las reglas de SUNAT que más rechazos generan. Devuelve la lista de problemas
 * (vacía si está correcto).
 */
export const revisarComprobante = (c) => {
  const problemas = [];
  const tipo = codigoTipo(c);

  if (!['01', '03', '07', '08'].includes(tipo)) {
    problemas.push(`El tipo de comprobante "${c.tipoComprobante?.descripcion || tipo || 'sin definir'}" no está habilitado: solo factura (01), boleta de venta (03), nota de crédito (07) y nota de débito (08).`);
    return problemas;
  }
  const esNota = tipo === '07' || tipo === '08';
  // Tipo del documento que la nota modifica (01 factura / 03 boleta): define el prefijo de la serie y si el cliente debe tener RUC
  const tipoAfectado = esNota ? String(c.comprobanteModifica?.tipoComprobante?.codigoSunat || '').trim() : tipo;

  // Emisor
  if (!/^\d{11}$/.test(String(c.empresa?.ruc || '').trim())) problemas.push('El RUC de la empresa emisora debe tener 11 dígitos.');
  if (!String(c.empresa?.razonSocial || '').trim()) problemas.push('La empresa emisora no tiene razón social.');

  // Serie y correlativo
  // Las notas toman el prefijo del documento que modifican (F si afectan una factura, B si afectan una boleta)
  const prefijo = tipoAfectado === '01' ? 'F' : 'B';
  if (!new RegExp(`^${prefijo}[A-Z0-9]{3}$`).test(String(c.numeroSerie || ''))) {
    const nombreDoc = esNota ? `una ${tipo === '07' ? 'nota de crédito' : 'nota de débito'} que afecta ${tipoAfectado === '01' ? 'una factura' : 'una boleta'}` : tipo === '01' ? 'una factura' : 'una boleta';
    problemas.push(`La serie "${c.numeroSerie}" no es válida para ${nombreDoc}: debe tener 4 caracteres y empezar con ${prefijo}.`);
  }
  if (!Number.isInteger(Number(c.numeroCorrelativo)) || Number(c.numeroCorrelativo) < 1 || Number(c.numeroCorrelativo) > 99999999) {
    problemas.push('El correlativo debe ser un entero entre 1 y 99999999.');
  }

  // Moneda y fechas
  const moneda = String(c.moneda?.codigoSunat || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(moneda)) problemas.push('La moneda del comprobante no tiene un código ISO de 3 letras (catálogo 02).');
  if (c.fechaVencimiento && fechaISO(c.fechaVencimiento) < fechaISO(c.fechaEmision)) {
    problemas.push('La fecha de vencimiento no puede ser anterior a la fecha de emisión.');
  }

  // Cliente (catálogo 06)
  const docCliente = codigoDocCliente(c.tipoDocumentoCliente?.codSunat);
  const numeroCliente = String(c.numeroDocumentoCliente || '').trim();
  const totalEnSoles = moneda === 'PEN' ? Number(c.totalComprobante) : Number(c.totalComprobante) * Number(c.tipoCambio || 1);
  if (!String(c.razonSocialCliente || '').trim()) problemas.push('El cliente no tiene razón social o nombre.');
  if (tipoAfectado === '01') {
    if (docCliente !== '6' || !/^\d{11}$/.test(numeroCliente)) problemas.push(`${esNota ? 'Una nota que afecta una factura' : 'Una factura'} exige el RUC del cliente (11 dígitos).`);
  } else if (docCliente === '0' || !numeroCliente || numeroCliente === '-') {
    if (totalEnSoles >= MONTO_MINIMO_BOLETA_CON_DOCUMENTO) {
      problemas.push(`Una boleta de ${MONTO_MINIMO_BOLETA_CON_DOCUMENTO} soles o más exige el documento del cliente.`);
    }
  } else if (docCliente === '1' && !/^\d{8}$/.test(numeroCliente)) {
    problemas.push('El DNI del cliente debe tener 8 dígitos.');
  } else if (docCliente === '6' && !/^\d{11}$/.test(numeroCliente)) {
    problemas.push('El RUC del cliente debe tener 11 dígitos.');
  }

  // Datos que SUNAT exige y que no se pueden inventar: la dirección del emisor (domicilio fiscal) y, en facturas (y notas que las afectan),
  // la del cliente. Una factura sin dirección del adquirente no es válida, por eso se avisa antes de emitir.
  const sinTexto = (t) => !String(t ?? '').trim() || /^sin direcci[oó]n$/i.test(String(t).trim()) || String(t).trim().length < 5;
  if (sinTexto(c.empresa?.direccion)) {
    problemas.push('La empresa emisora no tiene dirección fiscal. Registre la dirección fiscal de la entidad comercial de la empresa (Entidades Comerciales > Direcciones, marcada como fiscal).');
  }
  if (tipoAfectado === '01' && sinTexto(c.direccionCliente)) {
    problemas.push(`El cliente ${c.razonSocialCliente || ''} no tiene dirección fiscal: es obligatoria en una factura. Regístrela en Entidades Comerciales > Direcciones, marcada como fiscal, y vuelva a generar el comprobante.`);
  }
  if (moneda !== 'PEN' && !(Number(c.tipoCambio) > 0)) problemas.push('El comprobante está en moneda extranjera y no tiene tipo de cambio.');
  // Una venta al crédito debe informar sus cuotas (fecha y monto) en la factura
  if (tipo === '01' && c.formaPago?.esCredito && (c.cuotas || []).length === 0) {
    problemas.push('La venta es al crédito pero el comprobante no tiene cuotas: revise la forma de pago y la fecha de vencimiento de la venta.');
  }

  // Nota de crédito / débito: motivo (catálogos 09 y 10) y documento que modifica (debe ser una factura o boleta ya aceptada por SUNAT)
  if (esNota) {
    const mod = c.comprobanteModifica;
    if (!mod) problemas.push('La nota no tiene el documento que modifica: elija el documento afectado en la venta y genere primero su comprobante.');
    else {
      if (!['01', '03'].includes(tipoAfectado)) problemas.push('Una nota solo puede modificar una factura (01) o una boleta de venta (03).');
      if (!(Number(mod.numeroCorrelativo) > 0) || !mod.numeroSerie) problemas.push(`El documento que modifica (${mod.numeroCompleto || 'sin número'}) todavía no tiene serie y número: emítalo primero.`);
      if (!mod.aceptadoPorSunat) problemas.push(`El documento que modifica (${mod.numeroCompleto}) no está aceptado por SUNAT: una nota solo se emite sobre un comprobante aceptado.`);
      if (tipo === '07' && Number(c.totalComprobante) > Number(mod.totalComprobante) + TOLERANCIA) {
        problemas.push(`La nota de crédito (${dec(c.totalComprobante)}) supera el importe del documento que modifica (${dec(mod.totalComprobante)}).`);
      }
    }
    const motivo = c.motivoNotaCreditoDebito;
    if (!motivo) problemas.push('Elija el motivo de la nota (catálogo 09 de SUNAT para crédito, catálogo 10 para débito).');
    else {
      if (Boolean(motivo.esNCND) !== (tipo === '08')) problemas.push(`El motivo "${motivo.descripcion}" no corresponde a ${tipo === '07' ? 'una nota de crédito' : 'una nota de débito'}.`);
      if (!/^\d{2}$/.test(String(motivo.codigoSunat || '').trim())) problemas.push(`El motivo "${motivo.descripcion}" no tiene un código SUNAT de 2 dígitos.`);
      if (!String(motivo.descripcion || '').trim()) problemas.push('El motivo de la nota no tiene descripción.');
    }
    if (c.sujetoDetraccion) problemas.push('Una nota no lleva detracción.');
  }

  // Alcance de esta versión
  if (Number(c.totalIsc) > 0) problemas.push('El comprobante tiene ISC: todavía no se admite.');
  if (Number(c.totalGratuito) > 0) problemas.push('El comprobante tiene transferencias gratuitas: todavía no se admiten.');
  if (c.sujetoPercepcion || c.sujetoRetencion) problemas.push('El comprobante tiene percepción o retención: todavía no se admiten.');

  // Detalle
  const detalles = c.detalles || [];
  if (detalles.length === 0) problemas.push('El comprobante no tiene líneas.');
  const sumas = { GRAVADO: 0, EXONERADO: 0, INAFECTO: 0, EXPORTACION: 0 };
  let sumaIgv = 0;
  let sumaTotal = 0;
  for (const d of detalles) {
    const etiqueta = `Línea ${d.numeroLinea} (${String(d.descripcion || '').slice(0, 40)})`;
    const categoria = categoriaDeLinea(d);
    if (!TRIBUTO_POR_CATEGORIA[categoria]) {
      problemas.push(`${etiqueta}: la afectación IGV "${d.tipoAfectacionIGV?.codigo || 'sin definir'}" no está admitida (solo gravado, exonerado, inafecto y exportación).`);
      continue;
    }
    if (!String(d.descripcion || '').trim()) problemas.push(`${etiqueta}: no tiene descripción.`);
    const largoDescripcion = textoDescripcionLinea(d).length;
    if (largoDescripcion > LIMITE_DESCRIPCION_ITEM) {
      problemas.push(
        `${etiqueta}: la descripción más la observación suman ${largoDescripcion} caracteres y SUNAT admite hasta ${LIMITE_DESCRIPCION_ITEM}. Acorte la observación en ${largoDescripcion - LIMITE_DESCRIPCION_ITEM} caracteres.`
      );
    }
    if (!String(d.codigoUnidadSUNAT || '').trim()) problemas.push(`${etiqueta}: no tiene código de unidad de medida SUNAT.`);
    if (!(Number(d.cantidad) > 0)) problemas.push(`${etiqueta}: la cantidad debe ser mayor a cero.`);
    if (Number(d.isc) > 0) problemas.push(`${etiqueta}: tiene ISC, todavía no se admite.`);

    const base = Number(d.cantidad) * Number(d.valorUnitario) - Number(d.descuento || 0);
    if (!mismaCifra(base, d.subtotal)) {
      problemas.push(`${etiqueta}: el valor de venta (${dec(d.subtotal)}) no coincide con cantidad × valor unitario − descuento (${dec(base)}).`);
    }
    const igvEsperado = categoria === 'GRAVADO' ? Number(d.subtotal) * (Number(d.porcentajeIgv) / 100) : 0;
    if (!mismaCifra(igvEsperado, d.igv)) {
      problemas.push(`${etiqueta}: el IGV (${dec(d.igv)}) no coincide con el ${dec(d.porcentajeIgv)} % del valor de venta (${dec(igvEsperado)}).`);
    }
    if (!mismaCifra(Number(d.subtotal) + Number(d.igv), d.total)) {
      problemas.push(`${etiqueta}: el total de la línea (${dec(d.total)}) no es valor de venta + IGV.`);
    }
    // Una línea de ANTICIPO (anticipo = true) guarda sus montos en positivo pero DESCUENTA: resta de la base, del IGV y del total
    const signo = d.anticipo ? -1 : 1;
    if (d.anticipo) {
      if (!/^[A-Z0-9]{4}-\d{1,8}$/.test(String(d.codigoProducto || '').trim())) {
        problemas.push(`${etiqueta}: el anticipo no tiene la serie y número del comprobante que lo emitió (ej. F001-00000001).`);
      }
      if (!['02', '03'].includes(String(d.codigoProductoSunat || '').trim())) {
        problemas.push(`${etiqueta}: el tipo del comprobante del anticipo debe ser 02 (factura) o 03 (boleta) del catálogo 12.`);
      }
    }
    sumas[categoria] += signo * Number(d.subtotal);
    sumaIgv += signo * Number(d.igv);
    sumaTotal += signo * Number(d.total);
  }
  if (detalles.length > 0 && detalles.every((d) => d.anticipo)) problemas.push('El comprobante solo tiene anticipos: debe tener al menos una línea de bien o servicio.');

  // Totales de cabecera contra las líneas
  if (!mismaCifra(sumas.GRAVADO, c.totalGravado)) problemas.push(`El total gravado (${dec(c.totalGravado)}) no coincide con la suma de las líneas (${dec(sumas.GRAVADO)}).`);
  if (!mismaCifra(sumas.EXONERADO, c.totalExonerado)) problemas.push(`El total exonerado (${dec(c.totalExonerado)}) no coincide con la suma de las líneas (${dec(sumas.EXONERADO)}).`);
  if (!mismaCifra(sumas.INAFECTO + sumas.EXPORTACION, c.totalInafecto)) {
    problemas.push(`El total inafecto (${dec(c.totalInafecto)}) no coincide con la suma de las líneas inafectas y de exportación (${dec(sumas.INAFECTO + sumas.EXPORTACION)}).`);
  }
  if (!mismaCifra(sumaIgv, c.totalIgv)) problemas.push(`El IGV total (${dec(c.totalIgv)}) no coincide con la suma de las líneas (${dec(sumaIgv)}).`);
  if (!mismaCifra(sumaTotal, c.totalComprobante)) problemas.push(`El importe total (${dec(c.totalComprobante)}) no coincide con la suma de las líneas (${dec(sumaTotal)}).`);

  // Referencias
  if (c.guiaRemision && !/^[A-Z0-9]{4}-\d{1,8}$/.test(String(c.guiaRemision).trim())) {
    problemas.push(`La guía de remisión "${c.guiaRemision}" no tiene el formato SERIE-NUMERO (por ejemplo T001-123).`);
  }

  // Detracción
  if (c.sujetoDetraccion) {
    if (!c.codigoDetraccion) problemas.push('El comprobante está sujeto a detracción pero no tiene el código del bien o servicio (catálogo 54).');
    if (!(Number(c.porcentajeDetraccion) > 0) || !(Number(c.montoDetraccion) > 0)) problemas.push('La detracción necesita porcentaje y monto mayores a cero.');
    if (!String(c.empresa?.cuentaDetraccion || '').trim()) problemas.push('La empresa emisora no tiene registrada la cuenta de detracciones (Banco de la Nación).');
  }

  // Forma de pago (solo facturas): crédito con cuotas
  if (tipo === '01' && (c.cuotas || []).length > 0) {
    const pendiente = Number(c.montoPendientePago ?? c.totalComprobante);
    const sumaCuotas = c.cuotas.reduce((s, q) => s + Number(q.montoCuota), 0);
    if (!mismaCifra(sumaCuotas, pendiente)) problemas.push(`La suma de las cuotas (${dec(sumaCuotas)}) no coincide con el monto pendiente de pago (${dec(pendiente)}).`);
    if (c.cuotas.some((q) => fechaISO(q.fechaVencimiento) <= fechaISO(c.fechaEmision))) {
      problemas.push('Todas las cuotas deben vencer después de la fecha de emisión.');
    }
  }

  return problemas;
};

/**
 * Igual que `revisarComprobante`, pero lanza un solo ValidationError con todos los problemas encontrados.
 */
export const validarComprobante = (c) => {
  const problemas = revisarComprobante(c);
  if (problemas.length > 0) {
    const error = new ValidationError(
      `El comprobante ${numeroSerieCorrelativo(c)} no se puede enviar a SUNAT. Corrija: ${problemas.map((p, i) => `${i + 1}) ${p}`).join(' ')}`,
    );
    // La lista viaja aparte para que la pantalla la muestre en un diálogo, un problema por línea
    error.problemas = problemas;
    throw error;
  }
};

const montoMoneda = (etiqueta, valor, moneda) => `<cbc:${etiqueta} currencyID="${moneda}">${dec(valor)}</cbc:${etiqueta}>`;

const bloqueTributo = (tributo) =>
  `<cac:TaxScheme>` +
  `<cbc:ID schemeID="UN/ECE 5153" schemeName="Codigo de tributos" schemeAgencyName="PE:SUNAT">${tributo.id}</cbc:ID>` +
  `<cbc:Name>${tributo.nombre}</cbc:Name><cbc:TaxTypeCode>${tributo.tipo}</cbc:TaxTypeCode></cac:TaxScheme>`;

const bloqueSubtotalImpuesto = (tributo, base, impuesto, moneda) =>
  `<cac:TaxSubtotal>${montoMoneda('TaxableAmount', base, moneda)}${montoMoneda('TaxAmount', impuesto, moneda)}` +
  `<cac:TaxCategory><cbc:ID schemeID="UN/ECE 5305" schemeName="Tax Category Identifier" schemeAgencyName="United Nations Economic Commission for Europe">${tributo.categoria}</cbc:ID>` +
  `${bloqueTributo(tributo)}</cac:TaxCategory></cac:TaxSubtotal>`;

// La línea de una factura/boleta es cac:InvoiceLine (cbc:InvoicedQuantity); la de una nota de crédito es cac:CreditNoteLine (cbc:CreditedQuantity)
// y la de una nota de débito cac:DebitNoteLine (cbc:DebitedQuantity). El resto de la línea es idéntico.
const bloqueLinea = (d, moneda, tagLinea = 'InvoiceLine', tagCantidad = 'InvoicedQuantity') => {
  const categoria = categoriaDeLinea(d);
  const tributo = TRIBUTO_POR_CATEGORIA[categoria];
  const descuento = Number(d.descuento || 0);
  const partes = [`<cac:${tagLinea}><cbc:ID>${d.numeroLinea}</cbc:ID>`];

  partes.push(
    `<cbc:${tagCantidad} unitCode="${esc(d.codigoUnidadSUNAT)}" unitCodeListID="UN/ECE rec 20" unitCodeListAgencyName="United Nations Economic Commission for Europe">${dec(d.cantidad, 4)}</cbc:${tagCantidad}>`,
    montoMoneda('LineExtensionAmount', d.subtotal, moneda),
    // Precio unitario con IGV; código 01 = precio unitario (incluye el IGV) de una operación onerosa
    `<cac:PricingReference><cac:AlternativeConditionPrice><cbc:PriceAmount currencyID="${moneda}">${dec(d.precioUnitario, 6)}</cbc:PriceAmount>` +
      `<cbc:PriceTypeCode listName="Tipo de Precio" listAgencyName="PE:SUNAT" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo16">01</cbc:PriceTypeCode></cac:AlternativeConditionPrice></cac:PricingReference>`,
  );

  if (descuento > 0) {
    const base = Number(d.cantidad) * Number(d.valorUnitario);
    // Código 00: descuento que afecta la base imponible del IGV (catálogo 53)
    partes.push(
      `<cac:AllowanceCharge><cbc:ChargeIndicator>false</cbc:ChargeIndicator>` +
        `<cbc:AllowanceChargeReasonCode listName="Cargo/descuento" listAgencyName="PE:SUNAT" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo53">00</cbc:AllowanceChargeReasonCode>` +
        `<cbc:MultiplierFactorNumeric>${dec(base > 0 ? descuento / base : 0, 5)}</cbc:MultiplierFactorNumeric>` +
        `${montoMoneda('Amount', descuento, moneda)}${montoMoneda('BaseAmount', base, moneda)}</cac:AllowanceCharge>`,
    );
  }

  const porcentaje = categoria === 'GRAVADO' ? dec(d.porcentajeIgv) : '0.00';
  partes.push(
    `<cac:TaxTotal>${montoMoneda('TaxAmount', d.igv, moneda)}<cac:TaxSubtotal>${montoMoneda('TaxableAmount', d.subtotal, moneda)}${montoMoneda('TaxAmount', d.igv, moneda)}` +
      `<cac:TaxCategory><cbc:ID schemeID="UN/ECE 5305" schemeName="Tax Category Identifier" schemeAgencyName="United Nations Economic Commission for Europe">${tributo.categoria}</cbc:ID>` +
      `<cbc:Percent>${porcentaje}</cbc:Percent>` +
      `<cbc:TaxExemptionReasonCode listAgencyName="PE:SUNAT" listName="Afectacion del IGV" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo07">${esc(d.tipoAfectacionIGV.codigo)}</cbc:TaxExemptionReasonCode>` +
      `${bloqueTributo(tributo)}</cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>`,
  );

  partes.push(
    `<cac:Item><cbc:Description><![CDATA[${textoDescripcionLinea(d).replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></cbc:Description>` +
      (d.codigoProducto ? `<cac:SellersItemIdentification><cbc:ID>${esc(d.codigoProducto)}</cbc:ID></cac:SellersItemIdentification>` : '') +
      (d.codigoProductoSunat
        ? `<cac:CommodityClassification><cbc:ItemClassificationCode listID="UNSPSC" listAgencyName="GS1 US" listName="Item Classification">${esc(d.codigoProductoSunat)}</cbc:ItemClassificationCode></cac:CommodityClassification>`
        : '') +
      `</cac:Item>`,
    // Valor unitario SIN IGV (hasta 10 decimales admitidos por SUNAT)
    `<cac:Price><cbc:PriceAmount currencyID="${moneda}">${dec(d.valorUnitario, 6)}</cbc:PriceAmount></cac:Price></cac:${tagLinea}>`,
  );
  return partes.join('');
};

/**
 * Condiciones de pago de una factura: contado, o crédito con su monto pendiente y cada cuota.
 * La detracción se informa como medio y condición de pago aparte (siempre en soles).
 */
const bloquesPago = (c, moneda) => {
  const partes = [];

  if (c.sujetoDetraccion) {
    const montoSoles = moneda === 'PEN' ? Number(c.montoDetraccion) : redondear2(Number(c.montoDetraccion) * Number(c.tipoCambio || 1));
    partes.push(
      `<cac:PaymentMeans><cbc:ID>Detraccion</cbc:ID><cbc:PaymentMeansCode>001</cbc:PaymentMeansCode>` +
        `<cac:PayeeFinancialAccount><cbc:ID>${esc(String(c.empresa.cuentaDetraccion).trim())}</cbc:ID></cac:PayeeFinancialAccount></cac:PaymentMeans>`,
      `<cac:PaymentTerms><cbc:ID>Detraccion</cbc:ID><cbc:PaymentMeansID>${esc(c.codigoDetraccion)}</cbc:PaymentMeansID>` +
        `<cbc:PaymentPercent>${dec(c.porcentajeDetraccion)}</cbc:PaymentPercent>${montoMoneda('Amount', montoSoles, 'PEN')}</cac:PaymentTerms>`,
    );
  }

  if (codigoTipo(c) === '01') {
    const cuotas = c.cuotas || [];
    if (cuotas.length === 0) {
      partes.push(`<cac:PaymentTerms><cbc:ID>FormaPago</cbc:ID><cbc:PaymentMeansID>Contado</cbc:PaymentMeansID></cac:PaymentTerms>`);
    } else {
      partes.push(
        `<cac:PaymentTerms><cbc:ID>FormaPago</cbc:ID><cbc:PaymentMeansID>Credito</cbc:PaymentMeansID>${montoMoneda('Amount', c.montoPendientePago ?? c.totalComprobante, moneda)}</cac:PaymentTerms>`,
      );
      cuotas.forEach((q, i) => {
        partes.push(
          `<cac:PaymentTerms><cbc:ID>FormaPago</cbc:ID><cbc:PaymentMeansID>Cuota${String(i + 1).padStart(3, '0')}</cbc:PaymentMeansID>` +
            `${montoMoneda('Amount', q.montoCuota, moneda)}<cbc:PaymentDueDate>${fechaISO(q.fechaVencimiento)}</cbc:PaymentDueDate></cac:PaymentTerms>`,
        );
      });
    }
  }
  return partes.join('');
};

/**
 * Construye el XML UBL 2.1 sin firmar de una factura o boleta.
 *
 * @param {object} c - ComprobanteElectronico con: empresa, tipoComprobante, tipoDocumentoCliente, moneda, cuotas,
 *        detalles (con tipoAfectacionIGV) y preFactura.tipoOperacionSunat
 * @returns {string} XML listo para enviarlo a Smart PSE
 */
export const construirXmlFacturaBoleta = (c) => {
  validarComprobante(c);

  const tipo = codigoTipo(c);
  const moneda = String(c.moneda.codigoSunat).trim().toUpperCase();
  const ruc = String(c.empresa.ruc).trim();
  let tipoOperacion = c.preFactura?.tipoOperacionSunat?.codigo || '0101'; // Catálogo 51: 0101 = venta interna
  // SUNAT (error 3128): un comprobante con detracción no puede ir como venta interna (0101); el tipo de operación (catálogo 51) debe
  // corresponder al código del bien o servicio sujeto a detracción (catálogo 54): 004 recursos hidrobiológicos -> 1002,
  // 026 transporte de personas -> 1003, 027 transporte de carga -> 1004 y el resto -> 1001. Si el usuario ya eligió un tipo 1001-1004
  // se respeta; no se toca ninguna otra operación (exportación, etc.).
  if (c.sujetoDetraccion && !['1001', '1002', '1003', '1004'].includes(tipoOperacion) && tipoOperacion === '0101') {
    const porCodigoDetraccion = { '004': '1002', '026': '1003', '027': '1004' };
    tipoOperacion = porCodigoDetraccion[String(c.codigoDetraccion || '').trim().padStart(3, '0')] || '1001';
  }
  const docCliente = codigoDocCliente(c.tipoDocumentoCliente?.codSunat, '0');
  const numeroCliente = String(c.numeroDocumentoCliente || '').trim() || '-';
  const nombreMoneda = NOMBRE_MONEDA[moneda] || String(c.moneda.nombreLargo || moneda).toUpperCase();

  // ANTICIPOS: las líneas con anticipo = true NO son líneas del XML. Se informan como documento relacionado (catálogo 12), pago
  // anticipado, descuento global (catálogo 53: 04 gravado, 05 exonerado, 06 inafecto) y total de anticipos (PrepaidAmount).
  const lineasItems = c.detalles.filter((d) => !d.anticipo);
  const lineasAnticipo = c.detalles.filter((d) => d.anticipo);
  const CODIGO_DESCUENTO_ANTICIPO = { GRAVADO: '04', EXONERADO: '05', INAFECTO: '06', EXPORTACION: '06' };
  const totalAnticipos = lineasAnticipo.reduce((suma, d) => suma + Number(d.total), 0);
  const descuentosAnticipo = {};
  for (const d of lineasAnticipo) {
    const codigo = CODIGO_DESCUENTO_ANTICIPO[categoriaDeLinea(d)];
    descuentosAnticipo[codigo] = (descuentosAnticipo[codigo] || 0) + Number(d.subtotal);
  }

  // Resumen de impuestos de la cabecera por categoría presente en las líneas. La base y el IGV son NETOS de anticipos
  // (la base gravada y el IGV de SUNAT restan el descuento 04).
  const bases = {};
  const impuestos = {};
  for (const d of c.detalles) {
    const categoria = categoriaDeLinea(d);
    const signo = d.anticipo ? -1 : 1;
    bases[categoria] = (bases[categoria] || 0) + signo * Number(d.subtotal);
    impuestos[categoria] = (impuestos[categoria] || 0) + signo * Number(d.igv);
  }
  const subtotalesCabecera = Object.keys(bases)
    .map((categoria) => bloqueSubtotalImpuesto(TRIBUTO_POR_CATEGORIA[categoria], bases[categoria], impuestos[categoria], moneda))
    .join('');

  // El total valor de venta (LineExtensionAmount) suma solo las líneas reales: SUNAT no le resta el descuento por anticipos
  const valorVenta = lineasItems.reduce((suma, d) => suma + Number(d.subtotal), 0);
  const referenciasAnticipo = lineasAnticipo
    .map(
      (d, i) =>
        `<cac:AdditionalDocumentReference><cbc:ID>${esc(d.codigoProducto)}</cbc:ID><cbc:DocumentTypeCode listAgencyName="PE:SUNAT" listName="Documento Relacionado" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo12">${esc(d.codigoProductoSunat)}</cbc:DocumentTypeCode>` +
        `<cbc:DocumentStatusCode>${i + 1}</cbc:DocumentStatusCode>` +
        `<cac:IssuerParty><cac:PartyIdentification><cbc:ID schemeID="6" schemeName="Documento de Identidad" schemeAgencyName="PE:SUNAT" schemeURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06">${ruc}</cbc:ID></cac:PartyIdentification></cac:IssuerParty></cac:AdditionalDocumentReference>`,
    )
    .join('');
  const pagosAnticipados = lineasAnticipo
    .map(
      (d, i) =>
        `<cac:PrepaidPayment><cbc:ID schemeName="Anticipo" schemeAgencyName="PE:SUNAT">${i + 1}</cbc:ID>${montoMoneda('PaidAmount', d.total, moneda)}<cbc:InstructionID schemeID="6">${ruc}</cbc:InstructionID></cac:PrepaidPayment>`,
    )
    .join('');
  const descuentosGlobalesAnticipo = Object.entries(descuentosAnticipo)
    .map(
      ([codigo, monto]) =>
        `<cac:AllowanceCharge><cbc:ChargeIndicator>false</cbc:ChargeIndicator><cbc:AllowanceChargeReasonCode listAgencyName="PE:SUNAT" listName="Cargo/descuento" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo53">${codigo}</cbc:AllowanceChargeReasonCode>${montoMoneda('Amount', monto, moneda)}${montoMoneda('BaseAmount', valorVenta, moneda)}</cac:AllowanceCharge>`,
    )
    .join('');

  const xml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<Invoice xmlns="${NS.inv}" xmlns:cac="${NS.cac}" xmlns:cbc="${NS.cbc}" xmlns:ccts="${NS.ccts}" xmlns:ds="${NS.ds}" xmlns:ext="${NS.ext}" xmlns:qdt="${NS.qdt}" xmlns:udt="${NS.udt}" xmlns:xsi="${NS.xsi}">`,
    // Contenedor donde Smart PSE inserta la firma digital
    `<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>`,
    `<cbc:UBLVersionID>2.1</cbc:UBLVersionID><cbc:CustomizationID>2.0</cbc:CustomizationID>`,
    // El correlativo va con 8 dígitos, igual que en el nombre del archivo (RUC-TIPO-SERIE-00000001): SUNAT compara ambos
    // textos y rechaza con [1036] si uno lleva ceros y el otro no
    `<cbc:ID>${esc(c.numeroSerie)}-${String(Number(c.numeroCorrelativo)).padStart(8, '0')}</cbc:ID>`,
    `<cbc:IssueDate>${fechaISO(c.fechaEmision)}</cbc:IssueDate>`,
    c.horaEmision ? `<cbc:IssueTime>${esc(c.horaEmision)}</cbc:IssueTime>` : '',
    // La fecha de vencimiento solo se informa en la factura
    tipo === '01' && c.fechaVencimiento ? `<cbc:DueDate>${fechaISO(c.fechaVencimiento)}</cbc:DueDate>` : '',
    `<cbc:InvoiceTypeCode listID="${esc(tipoOperacion)}" listAgencyName="PE:SUNAT" listName="Tipo de Documento" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01" name="Tipo de Operacion" listSchemeURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo51">${tipo}</cbc:InvoiceTypeCode>`,
    // Leyenda 1000: monto en letras
    `<cbc:Note languageLocaleID="1000">${esc(numeroALetras(Number(c.totalComprobante), nombreMoneda))}</cbc:Note>`,
    // Leyenda 2006: operación sujeta a detracción
    c.sujetoDetraccion ? `<cbc:Note languageLocaleID="2006">Operación sujeta a detracción</cbc:Note>` : '',
    `<cbc:DocumentCurrencyCode listID="ISO 4217 Alpha" listName="Currency" listAgencyName="United Nations Economic Commission for Europe">${moneda}</cbc:DocumentCurrencyCode>`,
    `<cbc:LineCountNumeric>${lineasItems.length}</cbc:LineCountNumeric>`,
    c.ordenCompra ? `<cac:OrderReference><cbc:ID>${esc(String(c.ordenCompra).trim())}</cbc:ID></cac:OrderReference>` : '',
    c.guiaRemision
      ? `<cac:DespatchDocumentReference><cbc:ID>${esc(String(c.guiaRemision).trim())}</cbc:ID><cbc:DocumentTypeCode listAgencyName="PE:SUNAT" listName="Tipo de Documento" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01">09</cbc:DocumentTypeCode></cac:DespatchDocumentReference>`
      : '',
    referenciasAnticipo,
    // Firma: identifica al firmante; el valor de la firma lo inserta Smart PSE en ext:UBLExtensions.
    // El ID de cac:Signature pasa a ser el atributo Id de ds:Signature (xs:ID): NO puede empezar con un dígito, por eso lleva
    // el prefijo SIGN- (con solo el RUC SUNAT rechaza con [0306] cvc-type 3.1.1). Debe coincidir con la URI de abajo.
    `<cac:Signature><cbc:ID>SIGN-${ruc}</cbc:ID><cac:SignatoryParty><cac:PartyIdentification><cbc:ID>${ruc}</cbc:ID></cac:PartyIdentification>` +
      `<cac:PartyName><cbc:Name><![CDATA[${c.empresa.razonSocial}]]></cbc:Name></cac:PartyName></cac:SignatoryParty>` +
      `<cac:DigitalSignatureAttachment><cac:ExternalReference><cbc:URI>#SIGN-${ruc}</cbc:URI></cac:ExternalReference></cac:DigitalSignatureAttachment></cac:Signature>`,
    // Emisor
    `<cac:AccountingSupplierParty><cac:Party>` +
      `<cac:PartyIdentification><cbc:ID schemeID="6" schemeName="Documento de Identidad" schemeAgencyName="PE:SUNAT" schemeURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06">${ruc}</cbc:ID></cac:PartyIdentification>` +
      `<cac:PartyName><cbc:Name><![CDATA[${c.empresa.nombreComercial || c.empresa.razonSocial}]]></cbc:Name></cac:PartyName>` +
      `<cac:PartyLegalEntity><cbc:RegistrationName><![CDATA[${c.empresa.razonSocial}]]></cbc:RegistrationName>` +
      `<cac:RegistrationAddress><cbc:AddressTypeCode>${CODIGO_ESTABLECIMIENTO_DEFECTO}</cbc:AddressTypeCode>` +
      (c.empresa.direccion ? `<cac:AddressLine><cbc:Line><![CDATA[${c.empresa.direccion}]]></cbc:Line></cac:AddressLine>` : '') +
      `<cac:Country><cbc:IdentificationCode>PE</cbc:IdentificationCode></cac:Country></cac:RegistrationAddress></cac:PartyLegalEntity></cac:Party></cac:AccountingSupplierParty>`,
    // Cliente
    `<cac:AccountingCustomerParty><cac:Party>` +
      `<cac:PartyIdentification><cbc:ID schemeID="${esc(docCliente)}" schemeName="Documento de Identidad" schemeAgencyName="PE:SUNAT" schemeURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06">${esc(numeroCliente)}</cbc:ID></cac:PartyIdentification>` +
      `<cac:PartyLegalEntity><cbc:RegistrationName><![CDATA[${c.razonSocialCliente}]]></cbc:RegistrationName>` +
      (c.direccionCliente
        ? `<cac:RegistrationAddress><cac:AddressLine><cbc:Line><![CDATA[${c.direccionCliente}]]></cbc:Line></cac:AddressLine><cac:Country><cbc:IdentificationCode>PE</cbc:IdentificationCode></cac:Country></cac:RegistrationAddress>`
        : '') +
      `</cac:PartyLegalEntity></cac:Party></cac:AccountingCustomerParty>`,
    bloquesPago(c, moneda),
    pagosAnticipados,
    descuentosGlobalesAnticipo,
    // Impuestos de la cabecera
    `<cac:TaxTotal>${montoMoneda('TaxAmount', c.totalIgv, moneda)}${subtotalesCabecera}</cac:TaxTotal>`,
    `<cac:LegalMonetaryTotal>${montoMoneda('LineExtensionAmount', valorVenta, moneda)}${montoMoneda('TaxInclusiveAmount', Number(c.totalComprobante) + totalAnticipos, moneda)}${totalAnticipos > 0 ? montoMoneda('PrepaidAmount', totalAnticipos, moneda) : ''}${montoMoneda('PayableAmount', c.totalComprobante, moneda)}</cac:LegalMonetaryTotal>`,
    ...lineasItems.map((d) => bloqueLinea(d, moneda)),
    `</Invoice>`,
  ];

  return xml.filter(Boolean).join('');
};

/**
 * Construye el XML UBL 2.1 sin firmar de una NOTA DE CRÉDITO (07, raíz CreditNote) o NOTA DE DÉBITO (08, raíz DebitNote).
 * Difiere de la factura en: raíz y espacio de nombres, cac:DiscrepancyResponse (motivo, catálogo 09 crédito / 10 débito),
 * cac:BillingReference (documento que modifica), líneas CreditNoteLine/DebitNoteLine, total monetario (LegalMonetaryTotal en crédito,
 * RequestedMonetaryTotal en débito) y sin fecha de vencimiento, tipo de operación, detracción ni cuotas.
 */
export const construirXmlNota = (c) => {
  validarComprobante(c);

  const esCredito = codigoTipo(c) === '07';
  const e = esCredito
    ? { raiz: 'CreditNote', ns: 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2', linea: 'CreditNoteLine', cantidad: 'CreditedQuantity', total: 'LegalMonetaryTotal', catalogo: '09', listaMotivo: 'Tipo de nota de credito' }
    : { raiz: 'DebitNote', ns: 'urn:oasis:names:specification:ubl:schema:xsd:DebitNote-2', linea: 'DebitNoteLine', cantidad: 'DebitedQuantity', total: 'RequestedMonetaryTotal', catalogo: '10', listaMotivo: 'Tipo de nota de debito' };
  const moneda = String(c.moneda.codigoSunat).trim().toUpperCase();
  const ruc = String(c.empresa.ruc).trim();
  const docCliente = codigoDocCliente(c.tipoDocumentoCliente?.codSunat, '0');
  const numeroCliente = String(c.numeroDocumentoCliente || '').trim() || '-';
  const nombreMoneda = NOMBRE_MONEDA[moneda] || String(c.moneda.nombreLargo || moneda).toUpperCase();
  const mod = c.comprobanteModifica;
  const motivo = c.motivoNotaCreditoDebito;
  // El documento afectado se referencia con su serie y su correlativo de 8 dígitos, igual que en su propio XML
  const numeroModifica = `${mod.numeroSerie}-${String(Number(mod.numeroCorrelativo)).padStart(8, '0')}`;

  const bases = {};
  const impuestos = {};
  for (const d of c.detalles) {
    const categoria = categoriaDeLinea(d);
    bases[categoria] = (bases[categoria] || 0) + Number(d.subtotal);
    impuestos[categoria] = (impuestos[categoria] || 0) + Number(d.igv);
  }
  const subtotalesCabecera = Object.keys(bases)
    .map((categoria) => bloqueSubtotalImpuesto(TRIBUTO_POR_CATEGORIA[categoria], bases[categoria], impuestos[categoria], moneda))
    .join('');

  const xml = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<${e.raiz} xmlns="${e.ns}" xmlns:cac="${NS.cac}" xmlns:cbc="${NS.cbc}" xmlns:ccts="${NS.ccts}" xmlns:ds="${NS.ds}" xmlns:ext="${NS.ext}" xmlns:qdt="${NS.qdt}" xmlns:udt="${NS.udt}" xmlns:xsi="${NS.xsi}">`,
    `<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>`,
    `<cbc:UBLVersionID>2.1</cbc:UBLVersionID><cbc:CustomizationID>2.0</cbc:CustomizationID>`,
    `<cbc:ID>${esc(c.numeroSerie)}-${String(Number(c.numeroCorrelativo)).padStart(8, '0')}</cbc:ID>`,
    `<cbc:IssueDate>${fechaISO(c.fechaEmision)}</cbc:IssueDate>`,
    c.horaEmision ? `<cbc:IssueTime>${esc(c.horaEmision)}</cbc:IssueTime>` : '',
    `<cbc:Note languageLocaleID="1000">${esc(numeroALetras(Number(c.totalComprobante), nombreMoneda))}</cbc:Note>`,
    `<cbc:DocumentCurrencyCode listID="ISO 4217 Alpha" listName="Currency" listAgencyName="United Nations Economic Commission for Europe">${moneda}</cbc:DocumentCurrencyCode>`,
    // Motivo de la nota (catálogo 09 en crédito, 10 en débito) y documento que modifica
    `<cac:DiscrepancyResponse><cbc:ReferenceID>${esc(numeroModifica)}</cbc:ReferenceID>` +
      `<cbc:ResponseCode listAgencyName="PE:SUNAT" listName="${e.listaMotivo}" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo${e.catalogo}">${esc(String(motivo.codigoSunat).trim())}</cbc:ResponseCode>` +
      `<cbc:Description><![CDATA[${motivo.descripcion}]]></cbc:Description></cac:DiscrepancyResponse>`,
    `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${esc(numeroModifica)}</cbc:ID>` +
      `<cbc:DocumentTypeCode listAgencyName="PE:SUNAT" listName="Tipo de Documento" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01">${esc(String(mod.tipoComprobante.codigoSunat).trim())}</cbc:DocumentTypeCode></cac:InvoiceDocumentReference></cac:BillingReference>`,
    c.guiaRemision
      ? `<cac:DespatchDocumentReference><cbc:ID>${esc(String(c.guiaRemision).trim())}</cbc:ID><cbc:DocumentTypeCode listAgencyName="PE:SUNAT" listName="Tipo de Documento" listURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01">09</cbc:DocumentTypeCode></cac:DespatchDocumentReference>`
      : '',
    // Firma: el valor lo inserta Smart PSE; el Id no puede empezar con dígito (prefijo SIGN-)
    `<cac:Signature><cbc:ID>SIGN-${ruc}</cbc:ID><cac:SignatoryParty><cac:PartyIdentification><cbc:ID>${ruc}</cbc:ID></cac:PartyIdentification>` +
      `<cac:PartyName><cbc:Name><![CDATA[${c.empresa.razonSocial}]]></cbc:Name></cac:PartyName></cac:SignatoryParty>` +
      `<cac:DigitalSignatureAttachment><cac:ExternalReference><cbc:URI>#SIGN-${ruc}</cbc:URI></cac:ExternalReference></cac:DigitalSignatureAttachment></cac:Signature>`,
    `<cac:AccountingSupplierParty><cac:Party>` +
      `<cac:PartyIdentification><cbc:ID schemeID="6" schemeName="Documento de Identidad" schemeAgencyName="PE:SUNAT" schemeURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06">${ruc}</cbc:ID></cac:PartyIdentification>` +
      `<cac:PartyName><cbc:Name><![CDATA[${c.empresa.nombreComercial || c.empresa.razonSocial}]]></cbc:Name></cac:PartyName>` +
      `<cac:PartyLegalEntity><cbc:RegistrationName><![CDATA[${c.empresa.razonSocial}]]></cbc:RegistrationName>` +
      `<cac:RegistrationAddress><cbc:AddressTypeCode>${CODIGO_ESTABLECIMIENTO_DEFECTO}</cbc:AddressTypeCode>` +
      (c.empresa.direccion ? `<cac:AddressLine><cbc:Line><![CDATA[${c.empresa.direccion}]]></cbc:Line></cac:AddressLine>` : '') +
      `<cac:Country><cbc:IdentificationCode>PE</cbc:IdentificationCode></cac:Country></cac:RegistrationAddress></cac:PartyLegalEntity></cac:Party></cac:AccountingSupplierParty>`,
    `<cac:AccountingCustomerParty><cac:Party>` +
      `<cac:PartyIdentification><cbc:ID schemeID="${esc(docCliente)}" schemeName="Documento de Identidad" schemeAgencyName="PE:SUNAT" schemeURI="urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06">${esc(numeroCliente)}</cbc:ID></cac:PartyIdentification>` +
      `<cac:PartyLegalEntity><cbc:RegistrationName><![CDATA[${c.razonSocialCliente}]]></cbc:RegistrationName>` +
      (c.direccionCliente
        ? `<cac:RegistrationAddress><cac:AddressLine><cbc:Line><![CDATA[${c.direccionCliente}]]></cbc:Line></cac:AddressLine><cac:Country><cbc:IdentificationCode>PE</cbc:IdentificationCode></cac:Country></cac:RegistrationAddress>`
        : '') +
      `</cac:PartyLegalEntity></cac:Party></cac:AccountingCustomerParty>`,
    `<cac:TaxTotal>${montoMoneda('TaxAmount', c.totalIgv, moneda)}${subtotalesCabecera}</cac:TaxTotal>`,
    `<cac:${e.total}>${montoMoneda('PayableAmount', c.totalComprobante, moneda)}</cac:${e.total}>`,
    ...c.detalles.map((d) => bloqueLinea(d, moneda, e.linea, e.cantidad)),
    `</${e.raiz}>`,
  ];

  return xml.filter(Boolean).join('');
};

/** XML según el tipo: factura y boleta (Invoice), nota de crédito (CreditNote) o nota de débito (DebitNote) */
export const construirXmlComprobante = (c) => (['07', '08'].includes(codigoTipo(c)) ? construirXmlNota(c) : construirXmlFacturaBoleta(c));

export default { construirXmlFacturaBoleta, construirXmlNota, construirXmlComprobante, validarComprobante, revisarComprobante, montoEnLetras };
