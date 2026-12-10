import prisma from '../../config/prismaClient.js';
import { ValidationError, NotFoundError } from '../../utils/errors.js';

/**
 * Facturación de Pesca Industrial por ORDEN DE SERVICIO del cliente.
 *
 * El cliente (p. ej. Hayduk) no factura cada descarga: envía una orden de servicio que liquida varias descargas con su
 * propio precio y tonelaje. Por eso la descarga solo carga el stock (ingreso) y la prefactura se arma en Ventas, con el
 * formulario normal de Pre-Factura, tomando las descargas pendientes como líneas de detalle (toneladas y precio editables).
 * Cada descarga queda ligada con `DescargaFaenaPesca.preFacturaId`. La salida de stock nace después, desde la prefactura,
 * con el flujo habitual de Ventas; el tonelaje que manda es el de la orden y cualquier saldo se ajusta manualmente.
 */

const redondear2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * Descargas que todavía no se liquidan en ninguna prefactura (con o sin stock cargado: se informa en cada una).
 * Se excluyen las que ya tienen una salida (flujo automático anterior): se tratan aparte para no duplicar la venta.
 * Cada descarga trae el producto de venta de su especie (primer producto activo, orden fijo por id).
 *
 * @param {Object} filtros - temporadaPescaId y/o empresaId (de la temporada); sin filtros trae todas las pendientes
 */
const listarDescargasPendientesFacturar = async ({ temporadaPescaId, empresaId } = {}) => {
  const where = { movSalidaAlmacenId: null, preFacturaId: null };
  if (temporadaPescaId) where.temporadaPescaId = BigInt(temporadaPescaId);
  else if (empresaId) {
    // Sin temporada puntual se toman las de la empresa que factura
    const delaEmpresa = await prisma.temporadaPesca.findMany({ where: { empresaId: BigInt(empresaId) }, select: { id: true } });
    where.temporadaPescaId = { in: delaEmpresa.map((x) => x.id) };
  }

  const descargas = await prisma.descargaFaenaPesca.findMany({
    where,
    include: {
      cliente: { select: { id: true, razonSocial: true, numeroDocumento: true } },
      especie: { select: { id: true, nombre: true } },
      faenaPesca: { select: { id: true, embarcacion: { select: { id: true, matricula: true } } } },
      movIngresoAlmacen: { select: { id: true, numeroDocumento: true } }
    },
    orderBy: [{ fechaHoraInicioDescarga: 'asc' }, { id: 'asc' }]
  });

  const temporadas = await prisma.temporadaPesca.findMany({
    where: { id: { in: [...new Set(descargas.map((d) => d.temporadaPescaId))] } },
    select: { id: true, numeroResolucion: true, empresaId: true, unidadNegocioId: true }
  });
  const temporadaPorId = new Map(temporadas.map((t) => [String(t.id), t]));

  const productoPorEspecie = new Map();
  for (const especieId of [...new Set(descargas.map((d) => d.especieId).filter(Boolean))]) {
    const producto = await prisma.producto.findFirst({ where: { especieId, cesado: false }, orderBy: { id: 'asc' }, select: { id: true } });
    productoPorEspecie.set(String(especieId), producto?.id ?? null);
  }

  return descargas.map((d) => ({
    ...d,
    temporada: temporadaPorId.get(String(d.temporadaPescaId)) || null,
    productoId: d.especieId ? productoPorEspecie.get(String(d.especieId)) : null
  }));
};

/**
 * Liga las descargas a la prefactura ya creada desde el formulario de Pre-Factura.
 * Todo en una transacción: si alguna descarga ya no está libre o es de otro cliente, no se liga ninguna.
 */
const ligarDescargasPreFactura = async (preFacturaId, descargaIds) => {
  if (!preFacturaId) throw new ValidationError('Falta la prefactura a la que se ligarán las descargas.');
  if (!Array.isArray(descargaIds) || descargaIds.length === 0) throw new ValidationError('Seleccione al menos una descarga para ligar a la prefactura.');

  return await prisma.$transaction(async (tx) => {
    const preFactura = await tx.preFactura.findUnique({ where: { id: BigInt(preFacturaId) }, select: { id: true, clienteId: true, numeroDocumento: true } });
    if (!preFactura) throw new NotFoundError('Prefactura no encontrada.');

    const ids = descargaIds.map((id) => BigInt(id));
    const descargas = await tx.descargaFaenaPesca.findMany({ where: { id: { in: ids } } });
    if (descargas.length !== ids.length) throw new ValidationError('Alguna de las descargas seleccionadas ya no existe: actualice la lista.');

    for (const d of descargas) {
      if (d.preFacturaId) throw new ValidationError(`La descarga ${d.id} ya está liquidada en otra prefactura: actualice la lista.`);
      if (d.movSalidaAlmacenId) throw new ValidationError(`La descarga ${d.id} ya tiene una salida de almacén generada con el flujo anterior: trátela por separado.`);
      // Una prefactura es de un solo cliente: el de la prefactura debe ser el de cada descarga.
      if (d.clienteId !== preFactura.clienteId) throw new ValidationError(`La descarga ${d.id} es de otro cliente distinto al de la prefactura ${preFactura.numeroDocumento}. Todas las descargas de una prefactura deben ser del mismo cliente.`);
    }

    await tx.descargaFaenaPesca.updateMany({ where: { id: { in: ids } }, data: { preFacturaId: preFactura.id, actualizadoEn: new Date() } });
    return { preFacturaId: preFactura.id, descargasLigadas: ids.length };
  });
};

/**
 * Reporte detallado de todas las descargas de una temporada: PENDIENTES (sin prefactura) y FACTURADAS
 * (ligadas a una prefactura de orden de servicio), con importes en soles y dólares al tipo de cambio de cada prefactura.
 * El importe de una descarga facturada sale de su línea de la prefactura (la línea lleva "DESCARGA <id>" en su observación);
 * si el usuario editó ese texto, la descarga se informa sin importe propio y su prefactura sigue sumando en el total.
 */
const reporteFacturacionDescargas = async (temporadaPescaId) => {
  if (!temporadaPescaId) throw new ValidationError('temporadaPescaId es obligatorio para generar el reporte de descargas.');

  const descargas = await prisma.descargaFaenaPesca.findMany({
    where: { temporadaPescaId: BigInt(temporadaPescaId) },
    include: {
      cliente: { select: { razonSocial: true } },
      especie: { select: { nombre: true } },
      faenaPesca: { select: { embarcacion: { select: { matricula: true } } } },
      preFactura: {
        select: {
          id: true, numeroDocumento: true, nroLiquidacionFacturacion: true, tipoCambio: true, fechaDocumento: true,
          moneda: { select: { codigoSunat: true, simbolo: true } },
          detalles: { select: { cantidad: true, precioUnitario: true, observaciones: true } }
        }
      }
    },
    orderBy: [{ fechaHoraInicioDescarga: 'asc' }, { id: 'asc' }]
  });

  return descargas.map((d) => {
    const base = {
      descargaId: d.id,
      fecha: d.fechaHoraInicioDescarga,
      embarcacion: d.faenaPesca?.embarcacion?.matricula || null,
      cliente: d.cliente?.razonSocial || null,
      especie: d.especie?.nombre || null,
      toneladasDescargadas: Number(d.toneladas || 0),
      // La descarga puede facturarse antes de finalizarla, pero la salida de stock exigirá que su ingreso exista
      stockCargado: !!d.movIngresoAlmacenId,
      // Descargas del flujo anterior (salida y prefactura automática sin ligar): se informan aparte
      estado: d.preFacturaId ? 'FACTURADA' : d.movSalidaAlmacenId ? 'FLUJO ANTERIOR' : 'PENDIENTE'
    };
    if (!d.preFactura) return base;

    const pf = d.preFactura;
    const linea = pf.detalles.find((x) => new RegExp(`^DESCARGA ${d.id}\\b`).test(String(x.observaciones || '')));
    const tc = Number(pf.tipoCambio || 0);
    const codigo = pf.moneda?.codigoSunat || 'PEN';
    const importe = linea ? redondear2(Number(linea.cantidad) * Number(linea.precioUnitario)) : null;
    return {
      ...base,
      preFactura: pf.numeroDocumento,
      ordenServicio: pf.nroLiquidacionFacturacion || null,
      toneladasFacturadas: linea ? Number(linea.cantidad) : null,
      precioUnitario: linea ? Number(linea.precioUnitario) : null,
      moneda: codigo,
      tipoCambio: tc,
      importe,
      // Conversión al tipo de cambio de la prefactura: soles = USD x TC; dólares = PEN / TC
      importeSoles: importe == null ? null : redondear2(codigo === 'USD' ? importe * tc : importe),
      importeDolares: importe == null ? null : redondear2(codigo === 'USD' ? importe : tc > 0 ? importe / tc : 0)
    };
  });
};

export default {
  listarDescargasPendientesFacturar,
  ligarDescargasPreFactura,
  reporteFacturacionDescargas
};
