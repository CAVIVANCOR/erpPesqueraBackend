import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';

/**
 * Conductores reutilizables de una entidad comercial (empresa transportista o la propia empresa) para las guías de remisión electrónicas.
 * SUNAT exige de cada conductor su documento de identidad, nombres, apellidos y número de licencia de conducir.
 */

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith('P')) throw new DatabaseError(`Error de base de datos al ${contexto}`, err.message);
  throw err;
};

const validar = (data) => {
  if (!data.entidadComercialId) throw new ValidationError('Indique la entidad (transportista o empresa) a la que pertenece el conductor.');
  const documento = String(data.numeroDocumento ?? '').trim();
  const tipo = String(data.codigoTipoDocumento || '1');
  if (!documento) throw new ValidationError('El documento de identidad del conductor es obligatorio.');
  if (tipo === '1' && !/^\d{8}$/.test(documento)) throw new ValidationError('El DNI del conductor debe tener 8 dígitos.');
  for (const [campo, nombre] of [['nombres', 'Los nombres'], ['apellidos', 'Los apellidos'], ['numeroLicencia', 'El número de licencia de conducir']]) {
    if (!String(data[campo] ?? '').trim()) throw new ValidationError(`${nombre} del conductor ${campo === 'numeroLicencia' ? 'es' : 'son'} obligatorio${campo === 'numeroLicencia' ? '' : 's'}.`);
  }
  return {
    entidadComercialId: BigInt(data.entidadComercialId),
    codigoTipoDocumento: tipo,
    numeroDocumento: documento,
    nombres: String(data.nombres).trim().toUpperCase(),
    apellidos: String(data.apellidos).trim().toUpperCase(),
    numeroLicencia: String(data.numeroLicencia).trim().toUpperCase(),
  };
};

const listar = async ({ entidadComercialId } = {}) => {
  try {
    return await prisma.conductorEntidad.findMany({
      where: { cesado: false, ...(entidadComercialId ? { entidadComercialId: BigInt(entidadComercialId) } : {}) },
      orderBy: [{ apellidos: 'asc' }, { nombres: 'asc' }],
    });
  } catch (err) {
    manejarError(err, 'listar los conductores');
  }
};

const crear = async (data, usuarioId = null) => {
  try {
    const campos = validar(data);
    const existente = await prisma.conductorEntidad.findUnique({ where: { entidadComercialId_numeroDocumento: { entidadComercialId: campos.entidadComercialId, numeroDocumento: campos.numeroDocumento } } });
    if (existente) throw new ConflictError(`Ya existe un conductor con el documento ${campos.numeroDocumento} en esa entidad.`);
    return await prisma.conductorEntidad.create({ data: { ...campos, creadoPor: usuarioId } });
  } catch (err) {
    manejarError(err, 'registrar el conductor');
  }
};

const actualizar = async (id, data, usuarioId = null) => {
  try {
    const existente = await prisma.conductorEntidad.findUnique({ where: { id: BigInt(id) } });
    if (!existente) throw new NotFoundError('Conductor no encontrado.');
    const campos = validar({ ...existente, ...data });
    return await prisma.conductorEntidad.update({ where: { id: existente.id }, data: { ...campos, cesado: Boolean(data.cesado ?? existente.cesado), actualizadoPor: usuarioId } });
  } catch (err) {
    manejarError(err, 'actualizar el conductor');
  }
};

export default { listar, crear, actualizar };
