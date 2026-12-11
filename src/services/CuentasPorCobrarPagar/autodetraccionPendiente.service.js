import prisma from '../../config/prismaClient.js';
import { sumarDiasHabiles, diasHabilesEntre } from '../../utils/diasHabiles.js';

// Plazo para depositar la detracción cuando el cliente pagó el total sin hacerlo: 5 días hábiles desde la recepción del
// pago (confirmar con la contadora).
export const PLAZO_AUTODETRACCION_DIAS_HABILES = 5;
// Estados de CxC que no cuentan (mismos ids que ESTADOS_CXC de pagoEspecializadoCuentaPorCobrar.service.js): ANULADO y CANJEADO
const ESTADOS_CXC_EXCLUIDOS = [104, 105];

/**
 * Control de la detracción de ventas con saldo pendiente. Dos casos:
 *  - AUTODETRACCION_PENDIENTE: la CxC ya está cobrada (el cliente pagó el total) y falta que la empresa deposite la detracción.
 *  - DETRACCION_PENDIENTE: la CxC aún tiene saldo; se espera el depósito del cliente.
 * Solo el primero tiene plazo (días hábiles desde el cobro). Devuelve un Map preFacturaId -> control.
 */
export const cargarControlDetraccion = async (preFacturaIds, ahora = new Date()) => {
  const ids = [...new Set((preFacturaIds || []).map(Number).filter(Boolean))];
  const control = new Map();
  if (ids.length === 0) return control;

  const detracciones = await prisma.detraccion.findMany({
    where: { preFacturaId: { in: ids }, saldoPendiente: { gt: 0 } },
    select: { id: true, preFacturaId: true, saldoPendiente: true }
  });
  if (detracciones.length === 0) return control;

  const cuentas = await prisma.cuentaPorCobrar.findMany({
    where: { preFacturaId: { in: detracciones.map((d) => d.preFacturaId) }, estadoId: { notIn: ESTADOS_CXC_EXCLUIDOS } },
    select: { id: true, preFacturaId: true, saldoPendiente: true }
  });
  // Fecha del cobro: último pago que ingresó dinero (los pagos de solo detracción no cuentan)
  const pagos = await prisma.pagoCuentaPorCobrar.findMany({
    where: { cuentaPorCobrarId: { in: cuentas.map((c) => c.id) }, montoPagado: { gt: 0 } },
    orderBy: { fechaPago: 'desc' },
    select: { cuentaPorCobrarId: true, fechaPago: true }
  });

  for (const d of detracciones) {
    const cuenta = cuentas.find((c) => Number(c.preFacturaId) === Number(d.preFacturaId));
    const cobrada = Boolean(cuenta) && Number(cuenta.saldoPendiente) <= 0;
    const item = {
      detraccionId: d.id,
      cuentaPorCobrarId: cuenta?.id ?? null,
      saldoPendiente: Number(d.saldoPendiente),
      tipo: cobrada ? 'AUTODETRACCION_PENDIENTE' : 'DETRACCION_PENDIENTE',
      fechaCobro: null,
      fechaLimite: null,
      diasHabilesRestantes: null,
      vencida: false
    };
    if (cobrada) {
      const ultimoPago = pagos.find((p) => Number(p.cuentaPorCobrarId) === Number(cuenta.id));
      if (ultimoPago) {
        item.fechaCobro = ultimoPago.fechaPago;
        item.fechaLimite = sumarDiasHabiles(ultimoPago.fechaPago, PLAZO_AUTODETRACCION_DIAS_HABILES);
        item.diasHabilesRestantes = diasHabilesEntre(ahora, item.fechaLimite);
        item.vencida = item.diasHabilesRestantes < 0;
      }
    }
    control.set(String(d.preFacturaId), item);
  }
  return control;
};

/** Agrega `detraccionControl` a cada venta con detracción de la lista (null si no tiene saldo pendiente). */
export const adjuntarControlDetraccion = async (preFacturas) => {
  const control = await cargarControlDetraccion(preFacturas.filter((pf) => pf.aplicaDetraccion).map((pf) => pf.id));
  for (const pf of preFacturas) pf.detraccionControl = control.get(String(pf.id)) || null;
};

/** Autodetracciones por registrar de la empresa (la más urgente primero): alimenta el aviso de Tesorería. */
export const listarAutodetraccionesPendientes = async (empresaId) => {
  const detracciones = await prisma.detraccion.findMany({
    where: { empresaId: Number(empresaId), origenOperacionComprasVentas: false, preFacturaId: { not: null }, saldoPendiente: { gt: 0 } },
    select: { preFacturaId: true }
  });
  const control = await cargarControlDetraccion(detracciones.map((d) => d.preFacturaId));
  const pendientes = [...control.entries()].filter(([, c]) => c.tipo === 'AUTODETRACCION_PENDIENTE');
  if (pendientes.length === 0) return [];

  const cuentas = await prisma.cuentaPorCobrar.findMany({
    where: { id: { in: pendientes.map(([, c]) => c.cuentaPorCobrarId) } },
    select: {
      id: true,
      empresaId: true,
      numeroPreFactura: true,
      cliente: { select: { razonSocial: true, numeroDocumento: true } },
      preFactura: { select: { numeroDocumentoFinal: true } }
    }
  });
  return pendientes
    .map(([preFacturaId, c]) => {
      const cuenta = cuentas.find((x) => Number(x.id) === Number(c.cuentaPorCobrarId));
      return {
        ...c,
        preFacturaId,
        empresaId: cuenta?.empresaId,
        documento: cuenta?.preFactura?.numeroDocumentoFinal || cuenta?.numeroPreFactura || '',
        cliente: cuenta?.cliente?.razonSocial || '',
        clienteDocumento: cuenta?.cliente?.numeroDocumento || ''
      };
    })
    .sort((a, b) => new Date(a.fechaLimite || 0) - new Date(b.fechaLimite || 0));
};
