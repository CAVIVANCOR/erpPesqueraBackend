/**
 * ÚNICA VERDAD de la dirección de la empresa en los documentos (logo y datos del encabezado de comprobantes, boletas, liquidaciones, vouchers,
 * reportes y el emisor del XML): es la DIRECCIÓN FISCAL de la entidad comercial a la que apunta Empresa.entidadComercialId.
 *
 * Los documentos leen Empresa.direccion desde muchas consultas y generadores; para no duplicar la regla en cada uno, esa columna es una COPIA
 * DERIVADA que este módulo mantiene sincronizada: se recalcula al guardar la empresa y al crear, cambiar o eliminar una dirección de su entidad
 * comercial. Nadie debe calcular ni escribir esa dirección por otro camino.
 *
 * Si la entidad no tiene dirección fiscal activa, Empresa.direccion no se toca (no se borra un dato existente).
 */

const textoDireccion = (d) => String(d?.direccionArmada || d?.direccion || '').trim();

/** Dirección fiscal activa de una entidad comercial (texto) o null si no tiene */
export const direccionFiscalDeEntidad = async (db, entidadComercialId) => {
  if (!entidadComercialId) return null;
  const fiscal = await db.direccionEntidad.findFirst({
    where: { entidadComercialId: BigInt(entidadComercialId), fiscal: true, activo: true },
    orderBy: { id: 'asc' },
  });
  return textoDireccion(fiscal) || null;
};

/** Recalcula Empresa.direccion de una empresa desde la dirección fiscal de su entidad comercial. Devuelve true si la cambió. */
export const sincronizarDireccionEmpresa = async (db, empresaId) => {
  const empresa = await db.empresa.findUnique({ where: { id: BigInt(empresaId) }, select: { id: true, direccion: true, entidadComercialId: true } });
  const direccion = await direccionFiscalDeEntidad(db, empresa?.entidadComercialId);
  if (!empresa || !direccion || direccion === empresa.direccion) return false;
  await db.empresa.update({ where: { id: empresa.id }, data: { direccion } });
  return true;
};

/** Sincroniza todas las empresas que apuntan a la entidad comercial indicada (se llama al cambiar sus direcciones) */
export const sincronizarEmpresasDeEntidad = async (db, entidadComercialId) => {
  if (!entidadComercialId) return;
  const empresas = await db.empresa.findMany({ where: { entidadComercialId: BigInt(entidadComercialId) }, select: { id: true } });
  for (const e of empresas) await sincronizarDireccionEmpresa(db, e.id);
};
