import { calcularEstadoCxC, etiquetaDocumentoCxC } from './cuentaPorCobrar.service.js';

/**
 * La PRE-FACTURA es la fuente de verdad del documento: la CxC solo guarda una copia (número, emisión y vencimiento).
 * Cada vez que se graba la pre-factura se refresca esa copia, para que Tesorería y Cuentas por Cobrar no muestren
 * un documento que ya no existe (p. ej. si se corrige el número final después de generar la CxC).
 *
 * No toca montos ni pagos: solo identidad y fechas del documento. Si el vencimiento cambia se recalcula el estado
 * (la CxC puede dejar de estar vencida o pasar a estarlo), respetando los estados manuales ANULADO y CANJEADO.
 *
 * @param {Object} tx - Cliente Prisma (transacción) de la grabación de la pre-factura
 * @param {BigInt|number} preFacturaId
 * @returns {Promise<Object|null>} La CxC actualizada o null si no existe o no hubo cambios
 */
export const sincronizarCxCDesdePreFactura = async (tx, preFacturaId) => {
  const cxc = await tx.cuentaPorCobrar.findUnique({ where: { preFacturaId: BigInt(preFacturaId) } });
  if (!cxc || cxc.esSaldoInicial) return null;

  const preFactura = await tx.preFactura.findUnique({
    where: { id: BigInt(preFacturaId) },
    select: {
      numeroDocumentoFinal: true,
      fechaFacturacion: true,
      fechaDocumento: true,
      fechaVencimiento: true,
      tipoDocumentoFinal: { select: { codigo: true } }
    }
  });
  // Sin número final todavía no hay documento que reflejar: se conserva lo que tiene la CxC
  if (!preFactura?.numeroDocumentoFinal) return null;

  const cambios = {};
  const numero = etiquetaDocumentoCxC(preFactura);
  if (numero !== cxc.numeroPreFactura) cambios.numeroPreFactura = numero;

  const emision = preFactura.fechaFacturacion || preFactura.fechaDocumento;
  if (emision && new Date(emision).getTime() !== new Date(cxc.fechaEmision).getTime()) cambios.fechaEmision = emision;

  if (preFactura.fechaVencimiento && new Date(preFactura.fechaVencimiento).getTime() !== new Date(cxc.fechaVencimiento).getTime()) {
    cambios.fechaVencimiento = preFactura.fechaVencimiento;
    cambios.estadoId = calcularEstadoCxC(cxc.montoTotal, cxc.montoPagado, cxc.saldoPendiente, preFactura.fechaVencimiento, cxc.estadoId);
  }

  if (Object.keys(cambios).length === 0) return null;
  return tx.cuentaPorCobrar.update({ where: { id: cxc.id }, data: { ...cambios, fechaActualizacion: new Date() } });
};

export default { sincronizarCxCDesdePreFactura };
