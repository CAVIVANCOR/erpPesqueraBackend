import { ConflictError } from '../../../utils/errors.js';
import { TIPO_LIBRO } from '../../../utils/tiposLibroContable.js';
import { MODULO_RECURSOS_HUMANOS_ID } from '../../../utils/planilla.constants.js';

/**
 * Criterio de la contadora: el asiento de un PAGO de planilla (deuda con el personal) queda PENDIENTE y no puede aprobarse, es decir, no
 * entra a la contabilidad, hasta que el mes de esa planilla tenga su cierre mensual con el asiento consolidado. Si se aprobara antes, la
 * cuenta de remuneraciones por pagar mostraría saldo deudor en la contabilidad oficial.
 *
 * El asiento de un pago de Tesorería nace con el libro Caja y Bancos y como proceso origen el movimiento de caja del pago.
 */
export async function validarPagoPlanillaConCierre(db, asiento) {
  if (!asiento.procesoOrigenId || Number(asiento.tipoLibroId) !== Number(TIPO_LIBRO.CAJA_BANCOS)) return;
  const pagos = await db.pagoDeudaPersonal.findMany({
    where: { movimientoCajaId: asiento.procesoOrigenId, deudaConPersonal: { moduloOrigenId: MODULO_RECURSOS_HUMANOS_ID } },
    select: { deudaConPersonal: { select: { origenId: true } } },
  });
  if (pagos.length === 0) return;
  const planillaIds = [...new Set(pagos.map((p) => Number(p.deudaConPersonal.origenId)))];
  const sinCierre = await db.planilla.findMany({
    where: { id: { in: planillaIds }, cierrePlanillaId: null },
    select: { descripcion: true, fechaFin: true },
  });
  if (sinCierre.length === 0) return;
  const mes = new Date(sinCierre[0].fechaFin);
  throw new ConflictError(
    `El asiento corresponde al pago de la planilla "${sinCierre[0].descripcion}" y su mes (${String(mes.getUTCMonth() + 1).padStart(2, '0')}/${mes.getUTCFullYear()}) aún no tiene cierre mensual. Cierre primero el mes en Planillas → Cierre mensual; solo después se puede aprobar el pago.`,
  );
}
