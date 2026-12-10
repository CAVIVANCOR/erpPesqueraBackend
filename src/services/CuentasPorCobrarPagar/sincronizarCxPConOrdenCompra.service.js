import { calcularEstadoCxP } from './cuentaPorPagar.service.js';

/**
 * La ORDEN DE COMPRA es la fuente de verdad del documento: la CxP solo guarda una copia (número, emisión y vencimiento).
 * Cada vez que se graba la orden se refresca esa copia, con las mismas reglas con que se generó la CxP
 * (ordenCompra.service.js: número de documento, fecha de documento y fecha de vencimiento), para que Tesorería y
 * Cuentas por Pagar no muestren datos que ya no existen en la orden.
 *
 * No toca montos ni pagos. Si el vencimiento cambia se recalcula el estado, respetando ANULADO y CANJEADO.
 *
 * @param {Object} tx - Cliente Prisma (transacción) de la grabación de la orden
 * @param {BigInt|number} ordenCompraId
 * @returns {Promise<Object|null>} La CxP actualizada o null si no existe o no hubo cambios
 */
export const sincronizarCxPDesdeOrdenCompra = async (tx, ordenCompraId) => {
  const cxp = await tx.cuentaPorPagar.findUnique({ where: { ordenCompraId: BigInt(ordenCompraId) } });
  if (!cxp || cxp.esSaldoInicial) return null;

  const orden = await tx.ordenCompra.findUnique({
    where: { id: BigInt(ordenCompraId) },
    select: { numeroDocumento: true, fechaDocumento: true, fechaVencimiento: true }
  });
  if (!orden) return null;

  const cambios = {};
  if (orden.numeroDocumento && orden.numeroDocumento !== cxp.numeroOrdenCompra) cambios.numeroOrdenCompra = orden.numeroDocumento;
  if (orden.fechaDocumento && new Date(orden.fechaDocumento).getTime() !== new Date(cxp.fechaEmision).getTime()) cambios.fechaEmision = orden.fechaDocumento;
  if (orden.fechaVencimiento && new Date(orden.fechaVencimiento).getTime() !== new Date(cxp.fechaVencimiento).getTime()) {
    cambios.fechaVencimiento = orden.fechaVencimiento;
    cambios.estadoId = calcularEstadoCxP(cxp.montoTotal, cxp.montoPagado, cxp.saldoPendiente, orden.fechaVencimiento, cxp.estadoId);
  }

  if (Object.keys(cambios).length === 0) return null;
  return tx.cuentaPorPagar.update({ where: { id: cxp.id }, data: { ...cambios, fechaActualizacion: new Date() } });
};

export default { sincronizarCxPDesdeOrdenCompra };
