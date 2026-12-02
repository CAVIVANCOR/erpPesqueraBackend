import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';

/**
 * Servicio del CRONOGRAMA DE VENCIMIENTOS TRIBUTARIOS.
 *
 * Cada año se carga el cronograma publicado (SUNAT por último dígito del RUC; AFP, EsSalud, ONP...). Una fila indica la fecha
 * de vencimiento del PERÍODO TRIBUTARIO (el mes que se declara) de una entidad recaudadora, opcionalmente para un último dígito de RUC
 * (vacío = aplica a cualquier RUC, p. ej. las AFP).
 *
 * El cierre mensual de planillas lo consulta (obtenerFecha) para fijar el vencimiento de las deudas tributarias de AFP/ONP/EsSalud/5ta.
 * Si falta la fila, el cierre se detiene con un mensaje que indica exactamente qué cargar.
 */

// RUC de la SUNAT: su cronograma rige para todos los tributos que se pagan por PLAME (renta de 5ta, EsSalud, ONP)
const RUC_SUNAT = '20131312955';

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  throw new DatabaseError(`Error al ${contexto}: ${err.message}`);
};

/** Valida y normaliza una fila del cronograma. `indice` solo sirve para ubicar el error en una carga masiva. */
const normalizarFila = (fila, anio, indice = null) => {
  const donde = indice === null ? '' : ` (fila ${indice + 1})`;
  const entidadRecaudadoraId = Number(fila.entidadRecaudadoraId);
  if (!entidadRecaudadoraId) throw new ValidationError(`Indique la entidad recaudadora${donde}.`);
  const mes = Number(fila.mes);
  if (!Number.isInteger(mes) || mes < 1 || mes > 12) throw new ValidationError(`El mes "${fila.mes}" no es válido${donde}: use 1 a 12.`);
  const digitoVacio = fila.ultimoDigitoRuc === undefined || fila.ultimoDigitoRuc === null || fila.ultimoDigitoRuc === '';
  const ultimoDigitoRuc = digitoVacio ? null : Number(fila.ultimoDigitoRuc);
  if (ultimoDigitoRuc !== null && (!Number.isInteger(ultimoDigitoRuc) || ultimoDigitoRuc < 0 || ultimoDigitoRuc > 9)) {
    throw new ValidationError(`El último dígito del RUC "${fila.ultimoDigitoRuc}" no es válido${donde}: use 0 a 9 o déjelo vacío.`);
  }
  const fechaVencimiento = new Date(fila.fechaVencimiento);
  if (!fila.fechaVencimiento || Number.isNaN(fechaVencimiento.getTime())) {
    throw new ValidationError(`La fecha de vencimiento "${fila.fechaVencimiento}" no es válida${donde}.`);
  }
  return { entidadRecaudadoraId, anio, mes, ultimoDigitoRuc, fechaVencimiento };
};

/** Crea o actualiza la fila de la clave (entidad, año, mes, dígito). La clave única con dígito vacío no la valida la base, por eso se busca a mano. */
const guardarFila = async (tx, datos, usuarioId) => {
  const existente = await tx.cronogramaVencimiento.findFirst({
    where: { entidadRecaudadoraId: datos.entidadRecaudadoraId, anio: datos.anio, mes: datos.mes, ultimoDigitoRuc: datos.ultimoDigitoRuc },
  });
  if (existente) {
    await tx.cronogramaVencimiento.update({ where: { id: existente.id }, data: { fechaVencimiento: datos.fechaVencimiento, actualizadoPor: usuarioId } });
    return 'actualizadas';
  }
  await tx.cronogramaVencimiento.create({ data: { ...datos, creadoPor: usuarioId, actualizadoPor: usuarioId } });
  return 'creadas';
};

/** Filas del cronograma de un año (opcionalmente de una entidad), ordenadas por entidad, mes y dígito */
const listar = async ({ anio, entidadRecaudadoraId } = {}) => {
  try {
    const where = {};
    if (anio) where.anio = Number(anio);
    if (entidadRecaudadoraId) where.entidadRecaudadoraId = Number(entidadRecaudadoraId);
    return await prisma.cronogramaVencimiento.findMany({
      where,
      include: { entidadRecaudadora: { select: { id: true, razonSocial: true } } },
      orderBy: [{ entidadRecaudadoraId: 'asc' }, { mes: 'asc' }, { ultimoDigitoRuc: 'asc' }],
    });
  } catch (err) {
    manejarError(err, 'listar el cronograma de vencimientos');
  }
};

/** Crea o corrige una fila del cronograma */
const guardar = async (fila, usuarioId) => {
  try {
    const anio = Number(fila.anio);
    if (!Number.isInteger(anio) || anio < 2000 || anio > 2100) throw new ValidationError(`El año "${fila.anio}" no es válido.`);
    const datos = normalizarFila(fila, anio);
    const entidad = await prisma.entidadComercial.findUnique({ where: { id: datos.entidadRecaudadoraId }, select: { id: true } });
    if (!entidad) throw new ValidationError(`No existe la entidad recaudadora ${datos.entidadRecaudadoraId}.`);
    await prisma.$transaction((tx) => guardarFila(tx, datos, usuarioId));
    return { guardado: true };
  } catch (err) {
    manejarError(err, 'guardar el vencimiento');
  }
};

/**
 * Carga masiva del cronograma de un año (el usuario sube su Excel; el frontend lo convierte en filas).
 * Todo o nada: si una fila es inválida no se guarda ninguna y el mensaje indica cuál. Las filas ya existentes se actualizan.
 */
const importar = async ({ anio, filas }, usuarioId) => {
  try {
    const anioNum = Number(anio);
    if (!Number.isInteger(anioNum) || anioNum < 2000 || anioNum > 2100) throw new ValidationError(`El año "${anio}" no es válido.`);
    if (!Array.isArray(filas) || filas.length === 0) throw new ValidationError('El archivo no tiene filas para importar.');
    const datos = filas.map((fila, i) => normalizarFila(fila, anioNum, i));

    const entidadIds = [...new Set(datos.map((d) => d.entidadRecaudadoraId))];
    const entidades = await prisma.entidadComercial.findMany({ where: { id: { in: entidadIds } }, select: { id: true } });
    const faltantes = entidadIds.filter((id) => !entidades.some((e) => Number(e.id) === id));
    if (faltantes.length > 0) throw new ValidationError(`No existe(n) la(s) entidad(es) recaudadora(s): ${faltantes.join(', ')}. Corrija el archivo.`);

    const resultado = { creadas: 0, actualizadas: 0 };
    await prisma.$transaction(
      async (tx) => {
        for (const fila of datos) resultado[await guardarFila(tx, fila, usuarioId)] += 1;
      },
      { timeout: 120000 },
    );
    return resultado;
  } catch (err) {
    manejarError(err, 'importar el cronograma de vencimientos');
  }
};

const eliminar = async (id) => {
  try {
    const fila = await prisma.cronogramaVencimiento.findUnique({ where: { id } });
    if (!fila) throw new NotFoundError(`No existe el vencimiento ${id}.`);
    await prisma.cronogramaVencimiento.delete({ where: { id } });
    return { eliminado: true, id: Number(id) };
  } catch (err) {
    manejarError(err, 'eliminar el vencimiento');
  }
};

/**
 * Fecha de vencimiento del período tributario (anio, mes) de una entidad. Prefiere la fila del último dígito del RUC de la empresa
 * y, si no hay, la general (dígito vacío). Si no hay ninguna lanza un error que dice qué cargar.
 */
const obtenerFecha = async ({ entidadRecaudadoraId, anio, mes, ultimoDigitoRuc = null, descripcionTipo = '' }) => {
  if (!entidadRecaudadoraId) {
    throw new ValidationError(`El tipo de deuda tributaria${descripcionTipo ? ` "${descripcionTipo}"` : ''} no tiene entidad recaudadora: configúrela en Tipos de Deuda Tributaria.`);
  }
  const buscar = (entidadId) =>
    prisma.cronogramaVencimiento.findMany({ where: { entidadRecaudadoraId: entidadId, anio, mes, OR: [{ ultimoDigitoRuc }, { ultimoDigitoRuc: null }] } });
  let filas = await buscar(entidadRecaudadoraId);
  // Los tributos de SUNAT, EsSalud y ONP (PLAME) vencen el mismo día: si la entidad no tiene fechas propias se usa el cronograma de SUNAT,
  // para no repetirlo por entidad. Las AFP tienen sus propias fechas.
  if (filas.length === 0) {
    const sunat = await prisma.entidadComercial.findFirst({ where: { numeroDocumento: RUC_SUNAT }, select: { id: true } });
    if (sunat && Number(sunat.id) !== Number(entidadRecaudadoraId)) filas = await buscar(sunat.id);
  }
  const fila = filas.find((f) => f.ultimoDigitoRuc !== null) || filas[0];
  if (!fila) {
    const entidad = await prisma.entidadComercial.findUnique({ where: { id: entidadRecaudadoraId }, select: { razonSocial: true } });
    throw new ValidationError(
      `Falta cargar el cronograma de vencimientos ${String(mes).padStart(2, '0')}/${anio} de ${entidad?.razonSocial || `la entidad ${entidadRecaudadoraId}`}${ultimoDigitoRuc !== null ? ` (último dígito del RUC ${ultimoDigitoRuc})` : ''}. Cárguelo en Cronograma de vencimientos.`,
    );
  }
  return fila.fechaVencimiento;
};

export default { listar, guardar, importar, eliminar, obtenerFecha };
