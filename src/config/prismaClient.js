import { PrismaClient } from '@prisma/client';

const base = new PrismaClient();

/**
 * CENTRO DE COSTO DE LA CUENTA CONTABLE EN TODOS LOS ASIENTOS
 *
 * Si la cuenta del plan contable tiene un centro de costo asignado, toda línea de asiento que se cree sin centro de costo lo toma de la cuenta.
 * Se hace aquí, en un solo punto, porque los asientos automáticos nacen en decenas de servicios (ventas, compras, Tesorería, planillas,
 * activos...) y repetir la regla en cada uno dejaría líneas sin centro de costo. Un centro de costo que el servicio ya indicó nunca se pisa.
 * La consulta se guarda 60 segundos en memoria para no consultar el plan por cada línea y, si algo falla, el asiento se guarda igual.
 */
const TTL_CACHE_MS = 60 * 1000;
let cacheCentros = new Map();
let cacheVenceEn = 0;

const centrosDeCuentas = async (ids) => {
  if (Date.now() > cacheVenceEn) {
    cacheCentros = new Map();
    cacheVenceEn = Date.now() + TTL_CACHE_MS;
  }
  const faltantes = [...new Set(ids.map(String))].filter((id) => !cacheCentros.has(id));
  if (faltantes.length > 0) {
    const cuentas = await base.planCuentasContable.findMany({ where: { id: { in: faltantes.map(BigInt) } }, select: { id: true, centroCostoId: true } });
    faltantes.forEach((id) => cacheCentros.set(id, null));
    cuentas.forEach((c) => cacheCentros.set(String(c.id), c.centroCostoId ?? null));
  }
  return cacheCentros;
};

/** Completa, sobre las mismas líneas recibidas, el centro de costo de las que tienen cuenta y no traen centro de costo. */
const completarCentroCosto = async (lineas) => {
  try {
    const lista = (Array.isArray(lineas) ? lineas : [lineas]).filter((l) => l && typeof l === 'object' && l.planCuentaId != null && !l.centroCostoId);
    if (lista.length === 0) return;
    const centros = await centrosDeCuentas(lista.map((l) => l.planCuentaId));
    for (const linea of lista) {
      const centro = centros.get(String(linea.planCuentaId));
      if (centro) linea.centroCostoId = centro;
    }
  } catch (error) {
    console.error('No se pudo completar el centro de costo de la cuenta contable (el asiento se guarda sin él):', error.message);
  }
};

// Instancia única para toda la aplicación
const prisma = base.$extends({
  name: 'centroCostoDeCuentaContable',
  query: {
    detalleAsientoContable: {
      async create({ args, query }) {
        await completarCentroCosto(args.data);
        return query(args);
      },
      async createMany({ args, query }) {
        await completarCentroCosto(args.data);
        return query(args);
      },
      async createManyAndReturn({ args, query }) {
        await completarCentroCosto(args.data);
        return query(args);
      },
    },
    asientoContable: {
      // Asientos que crean sus líneas anidadas (detalles: { create: [...] } o { createMany: { data: [...] } })
      async create({ args, query }) {
        const detalles = args.data?.detalles;
        if (detalles) {
          await completarCentroCosto(detalles.create);
          await completarCentroCosto(detalles.createMany?.data);
        }
        return query(args);
      },
    },
  },
});

export default prisma;
