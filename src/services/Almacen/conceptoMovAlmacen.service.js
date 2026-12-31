import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';

/**
 * Servicio CRUD para ConceptoMovAlmacen
 * Aplica validaciones de existencia de claves foráneas y manejo de errores personalizado.
 * Documentado en español.
 */

/**
 * Valida existencia de claves foráneas principales.
 * Lanza ValidationError si no existe alguna clave foránea requerida.
 * @param {Object} data - Datos del concepto
 */
async function validarForaneas(data) {
  // tipoConceptoId
  if (data.tipoConceptoId !== undefined && data.tipoConceptoId !== null) {
    const tipoConcepto = await prisma.tipoConcepto.findUnique({ where: { id: data.tipoConceptoId } });
    if (!tipoConcepto) throw new ValidationError('El tipo de concepto referenciado no existe.');
  }
  // tipoMovimientoId
  if (data.tipoMovimientoId !== undefined && data.tipoMovimientoId !== null) {
    const tipoMov = await prisma.tipoMovimientoAlmacen.findUnique({ where: { id: data.tipoMovimientoId } });
    if (!tipoMov) throw new ValidationError('El tipo de movimiento de almacén referenciado no existe.');
  }
  // tipoAlmacenId
  if (data.tipoAlmacenId !== undefined && data.tipoAlmacenId !== null) {
    const tipoAlm = await prisma.tipoAlmacen.findUnique({ where: { id: data.tipoAlmacenId } });
    if (!tipoAlm) throw new ValidationError('El tipo de almacén referenciado no existe.');
  }
  // almacenOrigenId (opcional)
  if (data.almacenOrigenId !== undefined && data.almacenOrigenId !== null) {
    const almOrigen = await prisma.almacen.findUnique({ where: { id: data.almacenOrigenId } });
    if (!almOrigen) throw new ValidationError('El almacén origen referenciado no existe.');
  }
  // almacenDestinoId (opcional)
  if (data.almacenDestinoId !== undefined && data.almacenDestinoId !== null) {
    const almDestino = await prisma.almacen.findUnique({ where: { id: data.almacenDestinoId } });
    if (!almDestino) throw new ValidationError('El almacén destino referenciado no existe.');
  }
}

/**
 * Construye la descripción armada, sin repetir datos:
 *  - Ingreso o salida: "[CUSTODIA ]DESCRIPCION - ALMACEN" (el almacén del lado que lleva kardex).
 *  - Transferencia: "[CUSTODIA ]DESCRIPCION: ORIGEN > DESTINO".
 *  - Si dos conceptos darían el mismo texto, se agrega el tipo de movimiento entre paréntesis.
 * @param {Object} data - Datos del concepto con los IDs
 * @returns {Promise<string>} - Descripción armada
 */
/**
 * Las descripciones de los conceptos van SIEMPRE en mayúsculas, sin tildes ni caracteres especiales (la base de producción es SQL_ASCII: una tilde enviada desde
 * otro cliente deja bytes inválidos). Solo se conservan letras, números, espacio y . , : ; ( ) / & > + -
 */
function normalizarDescripcion(texto) {
  return String(texto ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9 .,:;()/&>+-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function construirDescripcionArmada(data, db = prisma) {
  // Solo se nombran los almacenes REALES del concepto: los que llevan kardex en el sentido del movimiento. Los extremos virtuales (proveedor, cliente, sin
  // almacén, mar) nunca llevan kardex y no informan nada: una compra siempre viene del proveedor y una venta siempre va al cliente. Tampoco se repiten el tipo
  // de almacén (ya está en el nombre del almacén) ni el tipo de movimiento (lo dicen el concepto y las banderas de kardex).
  const nombreAlmacen = async (id) => (id ? (await db.almacen.findUnique({ where: { id }, select: { nombre: true } }))?.nombre || null : null);
  const origen = data.llevaKardexOrigen ? normalizarDescripcion(await nombreAlmacen(data.almacenOrigenId)) || null : null;
  const destino = data.llevaKardexDestino ? normalizarDescripcion(await nombreAlmacen(data.almacenDestinoId)) || null : null;

  const base = [data.esCustodia ? 'CUSTODIA' : null, normalizarDescripcion(data.descripcion)].filter(Boolean).join(' ');
  let texto = base;
  if (origen && destino) texto = `${base}: ${origen} > ${destino}`; // transferencia entre almacenes
  else if (origen || destino) texto = `${base} - ${origen || destino}`;

  // Si otro concepto produce exactamente el mismo texto (mismo concepto y almacén en sentidos opuestos), el tipo de movimiento los distingue
  const repetido = await db.conceptoMovAlmacen.findFirst({
    where: { descripcionArmada: texto, ...(data.id ? { id: { not: data.id } } : {}) },
    select: { id: true },
  });
  if (repetido && data.tipoMovimientoId) {
    const tipoMovimiento = await db.tipoMovimientoAlmacen.findUnique({ where: { id: data.tipoMovimientoId } });
    if (tipoMovimiento) texto = `${texto} (${tipoMovimiento.nombre})`;
  }
  return texto.slice(0, 255);
}

/**
 * Lista todos los conceptos de movimiento de almacén con sus relaciones.
 */
const listar = async () => {
  try {
    return await prisma.conceptoMovAlmacen.findMany({ 
      include: { 
        tipoConcepto: true,
        tipoMovimiento: true,
        tipoAlmacen: true,
        movimientos: true 
      },
      orderBy: {
        id: 'desc' // Ordenar por ID descendente (últimos primero)
      }
    });
  } catch (err) {
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
};

/**
 * Obtiene un concepto por ID con sus relaciones.
 */
const obtenerPorId = async (id) => {
  try {
    const concepto = await prisma.conceptoMovAlmacen.findUnique({ 
      where: { id }, 
      include: { 
        tipoConcepto: true,
        tipoMovimiento: true,
        tipoAlmacen: true,
        movimientos: true 
      } 
    });
    if (!concepto) throw new NotFoundError('ConceptoMovAlmacen no encontrado');
    return concepto;
  } catch (err) {
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
};

/**
 * Crea un concepto validando existencia de claves foráneas principales y campos obligatorios.
 * Construye automáticamente la descripcionArmada.
 */
const crear = async (data) => {
  try {
    if (!data.descripcion || !data.tipoConceptoId || !data.tipoMovimientoId || !data.tipoAlmacenId) {
      throw new ValidationError('Los campos descripcion, tipoConceptoId, tipoMovimientoId y tipoAlmacenId son obligatorios.');
    }
    data = { ...data, descripcion: normalizarDescripcion(data.descripcion) };
    if (!data.descripcion) throw new ValidationError('La descripción solo tiene caracteres no permitidos: use letras y números (se guarda en mayúsculas y sin tildes).');
    await validarForaneas(data);
    
    // Construir descripcionArmada automáticamente
    const descripcionArmada = await construirDescripcionArmada(data);
    
    return await prisma.conceptoMovAlmacen.create({ 
      data: {
        ...data,
        descripcionArmada
      }
    });
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
};

/**
 * Actualiza un concepto existente, validando existencia y claves foráneas si se modifican.
 * Reconstruye automáticamente la descripcionArmada.
 */
const actualizar = async (id, data) => {
  try {
    const existente = await prisma.conceptoMovAlmacen.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('ConceptoMovAlmacen no encontrado');
    
    if (data.descripcion !== undefined) {
      data = { ...data, descripcion: normalizarDescripcion(data.descripcion) };
      if (!data.descripcion) throw new ValidationError('La descripción solo tiene caracteres no permitidos: use letras y números (se guarda en mayúsculas y sin tildes).');
    }
    // Combinar datos existentes con los nuevos para validación
    const datosCompletos = { ...existente, ...data };
    
    // Validar foráneas si se modifican
    await validarForaneas(datosCompletos);
    
    // Reconstruir descripcionArmada automáticamente
    const descripcionArmada = await construirDescripcionArmada(datosCompletos);
    
    return await prisma.conceptoMovAlmacen.update({ 
      where: { id }, 
      data: {
        ...data,
        descripcionArmada
      }
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
};

/**
 * Elimina un concepto por ID, validando existencia y que no tenga movimientos asociados.
 */
const eliminar = async (id) => {
  try {
    const existente = await prisma.conceptoMovAlmacen.findUnique({ where: { id }, include: { movimientos: true } });
    if (!existente) throw new NotFoundError('ConceptoMovAlmacen no encontrado');
    if (existente.movimientos && existente.movimientos.length > 0) {
      throw new ConflictError('No se puede eliminar porque tiene movimientos de almacén asociados.');
    }
    await prisma.conceptoMovAlmacen.delete({ where: { id } });
    return true;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ConflictError) throw err;
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
};

export { construirDescripcionArmada, normalizarDescripcion };

export default {
  listar,
  obtenerPorId,
  crear,
  actualizar,
  eliminar
};
