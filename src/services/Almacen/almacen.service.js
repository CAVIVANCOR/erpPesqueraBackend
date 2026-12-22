import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';

/**
 * Servicio CRUD para Almacen
 * Incluye validaciones de referencias foráneas y manejo de errores personalizados.
 * Documentado en español.
 */

async function listar() {
  try {
    return await prisma.almacen.findMany({
      include: {
        centroAlmacen: true,
        tipoAlmacenamiento: true,
        tipoAlmacen: true
      }
    });
  } catch (err) {
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
}

async function obtenerPorId(id) {
  try {
    const almacen = await prisma.almacen.findUnique({
      where: { id },
      include: {
        centroAlmacen: true,
        tipoAlmacenamiento: true,
        tipoAlmacen: true
      }
    });
    if (!almacen) throw new NotFoundError('Almacén no encontrado');
    return almacen;
  } catch (err) {
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
}

/**
 * Valida que existan las referencias foráneas requeridas antes de crear o actualizar un almacén.
 * Lanza ValidationError si alguna referencia no existe.
 * @param {Object} data - Objeto con los IDs a validar
 */
async function validarReferencias({ centroAlmacenId, tipoAlmacenamientoId, tipoAlmacenId }) {
  if (centroAlmacenId !== undefined) {
    const centro = await prisma.centrosAlmacen.findUnique({ where: { id: centroAlmacenId } });
    if (!centro) throw new ValidationError('Centro de Almacén no existente');
  }
  if (tipoAlmacenamientoId !== undefined) {
    const tipoAlm = await prisma.tipoAlmacenamiento.findUnique({ where: { id: tipoAlmacenamientoId } });
    if (!tipoAlm) throw new ValidationError('Tipo de Almacenamiento no existente');
  }
  if (tipoAlmacenId !== undefined) {
    const tipo = await prisma.tipoAlmacen.findUnique({ where: { id: tipoAlmacenId } });
    if (!tipo) throw new ValidationError('Tipo de Almacén no existente');
  }
}

/**
 * Valida que no exista un almacén duplicado con el mismo nombre.
 * Lanza ConflictError si ya existe un registro igual.
 * @param {Object} param0 - Objeto con los campos a validar
 * @param {number|null} excluirId - Si se actualiza, excluir el propio ID de la búsqueda
 */
async function validarDuplicado({ nombre }, excluirId = null) {
  if (!nombre) return;
  const where = { nombre };
  const existe = await prisma.almacen.findFirst({
    where: excluirId ? { ...where, id: { not: excluirId } } : where
  });
  if (existe) throw new ConflictError('Ya existe un almacén con el mismo nombre');
}

/**
 * Crea un almacén nuevo validando referencias y unicidad.
 * @param {Object} data - Datos del almacén
 * @returns {Promise<Object>} - Almacén creado
 */
async function crear(data) {
  try {
    await validarReferencias(data);
    await validarDuplicado(data);
    return await prisma.almacen.create({ data });
  } catch (err) {
    if (err instanceof ConflictError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
}

/**
 * Actualiza un almacén existente, validando primero la existencia del ID, luego referencias y duplicados.
 * @param {BigInt|number} id - ID del almacén a actualizar
 * @param {Object} data - Datos a actualizar
 * @returns {Promise<Object>} - Almacén actualizado
 */
async function actualizar(id, data) {
  try {
    const existente = await prisma.almacen.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('Almacén no encontrado');
    await validarReferencias(data);
    await validarDuplicado(data, id);
    const actualizado = await prisma.almacen.update({ where: { id }, data });
    return actualizado;
  } catch (err) {
    if (err instanceof ConflictError || err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith('P')) throw new DatabaseError('Error de base de datos', err.message);
    throw err;
  }
}

// Lista de ids para el mensaje: los primeros y cuántos más hay
const resumirIds = (ids, limite = 15) => (ids.length <= limite ? ids.join(", ") : `${ids.slice(0, limite).join(", ")} y ${ids.length - limite} más`);

async function eliminar(id) {
  try {
    const existente = await prisma.almacen.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('Almacén no encontrado');

    // Se reúnen TODOS los registros que dependen del almacén (no solo el primero que se encuentre) para que el usuario sepa qué corregir
    const [conceptos, contratos, kardex, ubicaciones, saldosDetalle, saldosGenerales] = await Promise.all([
      prisma.conceptoMovAlmacen.findMany({ where: { OR: [{ almacenOrigenId: id }, { almacenDestinoId: id }] }, select: { id: true } }),
      prisma.contratoServicio.findMany({ where: { almacenId: id }, select: { id: true } }),
      prisma.kardexAlmacen.findMany({ where: { almacenId: id }, select: { id: true, movimientoAlmacenId: true, numDocCompleto: true } }),
      prisma.ubicacionFisica.findMany({ where: { almacenId: id }, select: { id: true, descripcion: true } }),
      prisma.saldosDetProductoCliente.count({ where: { almacenId: id } }),
      prisma.saldosProductoCliente.count({ where: { almacenId: id } }),
    ]);

    const comprometidos = [];
    if (kardex.length > 0) {
      const movimientos = new Map();
      kardex.forEach((k) => movimientos.set(String(k.movimientoAlmacenId), k.numDocCompleto));
      const detalleMovs = [...movimientos.entries()].map(([movId, numero]) => `${movId} (${numero})`);
      comprometidos.push(`${kardex.length} registro(s) de kardex (ids: ${resumirIds(kardex.map((k) => String(k.id)))}) de ${movimientos.size} movimiento(s) de almacén (id y número: ${resumirIds(detalleMovs)})`);
    }
    if (ubicaciones.length > 0) comprometidos.push(`${ubicaciones.length} ubicación(es) física(s) (ids: ${resumirIds(ubicaciones.map((u) => `${u.id} ${u.descripcion}`))})`);
    if (conceptos.length > 0) comprometidos.push(`${conceptos.length} concepto(s) de movimiento de almacén, como origen o destino (ids: ${resumirIds(conceptos.map((c) => String(c.id)))})`);
    if (contratos.length > 0) comprometidos.push(`${contratos.length} contrato(s) de servicio (ids: ${resumirIds(contratos.map((c) => String(c.id)))})`);
    if (saldosDetalle + saldosGenerales > 0) comprometidos.push(`${saldosDetalle + saldosGenerales} registro(s) de saldos de stock del almacén (${saldosGenerales} generales y ${saldosDetalle} por lote)`);

    if (comprometidos.length > 0) {
      throw new ConflictError(
        `No se puede eliminar el almacén "${existente.nombre}" (id ${id}) porque tiene registros comprometidos: ${comprometidos.join("; ")}. ` +
          'Elimine o reasigne esos registros antes de eliminar el almacén; si solo desea dejar de usarlo, desactívelo.'
      );
    }

    await prisma.almacen.delete({ where: { id } });
    return true;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ConflictError) throw err;
    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos al eliminar almacén', err.message);
    }
    throw err;
  }
}

export default {
  listar,
  obtenerPorId,
  crear,
  actualizar,
  eliminar
};