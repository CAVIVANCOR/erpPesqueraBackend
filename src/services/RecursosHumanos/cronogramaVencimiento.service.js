import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';
import { esFeriado } from '../../utils/feriadosPeru.util.js';

/**
 * VENCIMIENTOS TRIBUTARIOS POR EMPRESA.
 *
 * Cada empresa tiene, por mes, la fecha de vencimiento que SUNAT publica para su RUC (Consulta de cronograma por RUC). Esa única fecha
 * rige para todos los tributos de la empresa: IGV, renta, ONP, renta de 4ta y 5ta, EsSalud y retenciones de IGV. Se carga en la ficha de
 * la empresa, una vez al año.
 *
 * Las AFP NO se cargan: vencen siempre el quinto día hábil (lunes a viernes, sin feriados nacionales) del mes siguiente al período, y se
 * calculan (quintoDiaHabil). El cierre mensual de planillas usa ambas reglas para fijar el vencimiento de cada deuda tributaria.
 */

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  throw new DatabaseError(`Error al ${contexto}: ${err.message}`);
};

const validarAnio = (anio) => {
  if (!Number.isInteger(anio) || anio < 2000 || anio > 2100) throw new ValidationError(`El año "${anio}" no es válido.`);
};

/** Quinto día hábil del mes siguiente al período (anio, mes): plazo de pago a las AFP. Devuelve una fecha UTC a medianoche. */
export const quintoDiaHabil = (anio, mes) => {
  const anioSig = mes === 12 ? anio + 1 : anio;
  const mesSig = mes === 12 ? 1 : mes + 1;
  let habiles = 0;
  for (let dia = 1; dia <= 31; dia++) {
    const fecha = new Date(Date.UTC(anioSig, mesSig - 1, dia));
    if (fecha.getUTCMonth() !== mesSig - 1) break;
    const diaSemana = fecha.getUTCDay();
    if (diaSemana !== 0 && diaSemana !== 6 && !esFeriado(fecha.toISOString().slice(0, 10))) habiles += 1;
    if (habiles === 5) return fecha;
  }
  return null;
};

/** Los 12 meses del año de una empresa: la fecha guardada o null si aún no se cargó */
const obtenerAnio = async ({ empresaId, anio }) => {
  try {
    validarAnio(anio);
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { id: true, ruc: true } });
    if (!empresa) throw new NotFoundError(`No existe la empresa ${empresaId}.`);
    const filas = await prisma.cronogramaVencimiento.findMany({ where: { empresaId, anio } });
    const porMes = new Map(filas.map((f) => [f.mes, f.fechaVencimiento.toISOString().slice(0, 10)]));
    return {
      empresaId, anio, ruc: empresa.ruc, ultimoDigito: String(empresa.ruc || '').trim().slice(-1),
      meses: Array.from({ length: 12 }, (_, i) => ({ mes: i + 1, fechaVencimiento: porMes.get(i + 1) || null })),
    };
  } catch (err) {
    manejarError(err, 'consultar los vencimientos tributarios');
  }
};

/**
 * Guarda los vencimientos del año de una empresa. Cada mes con fecha se crea o actualiza; un mes sin fecha se elimina.
 * La fecha llega como texto aaaa-mm-dd (día calendario) y se guarda tal cual: no retrocede un día por zona horaria.
 */
const guardarAnio = async ({ empresaId, anio, meses }, usuarioId) => {
  try {
    validarAnio(anio);
    if (!Array.isArray(meses)) throw new ValidationError('Indique los meses del año.');
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { id: true } });
    if (!empresa) throw new NotFoundError(`No existe la empresa ${empresaId}.`);

    const normalizados = meses.map((m) => {
      const mes = Number(m.mes);
      if (!Number.isInteger(mes) || mes < 1 || mes > 12) throw new ValidationError(`El mes "${m.mes}" no es válido: use 1 a 12.`);
      if (!m.fechaVencimiento) return { mes, fecha: null };
      // El frontend envía la fecha con toISOString() (medianoche local de Perú): se toma su día calendario UTC, que coincide con el elegido
      const recibida = new Date(m.fechaVencimiento);
      if (Number.isNaN(recibida.getTime())) throw new ValidationError(`La fecha del mes ${mes} no es válida.`);
      const fecha = new Date(Date.UTC(recibida.getUTCFullYear(), recibida.getUTCMonth(), recibida.getUTCDate()));
      // El vencimiento de un período cae en el mes siguiente al declarado (con feriados, a lo sumo en el segundo mes siguiente)
      if (fecha < new Date(Date.UTC(anio, mes, 1)) || fecha >= new Date(Date.UTC(anio, mes + 2, 1))) {
        throw new ValidationError(`El vencimiento del período ${String(mes).padStart(2, '0')}/${anio} (${fecha.toISOString().slice(0, 10)}) no corresponde: debe caer en el mes siguiente. Revise la fecha.`);
      }
      return { mes, fecha };
    });

    await prisma.$transaction(async (tx) => {
      for (const { mes, fecha } of normalizados) {
        if (!fecha) {
          await tx.cronogramaVencimiento.deleteMany({ where: { empresaId, anio, mes } });
          continue;
        }
        await tx.cronogramaVencimiento.upsert({
          where: { empresaId_anio_mes: { empresaId, anio, mes } },
          create: { empresaId, anio, mes, fechaVencimiento: fecha, creadoPor: usuarioId, actualizadoPor: usuarioId },
          update: { fechaVencimiento: fecha, actualizadoPor: usuarioId },
        });
      }
    });
    return { guardado: true };
  } catch (err) {
    manejarError(err, 'guardar los vencimientos tributarios');
  }
};

/** Copia los vencimientos del año de una empresa a otra (útil con el mismo último dígito de RUC) */
const copiarAnio = async ({ desdeEmpresaId, haciaEmpresaId, anio }, usuarioId) => {
  try {
    validarAnio(anio);
    if (!desdeEmpresaId || !haciaEmpresaId || desdeEmpresaId === haciaEmpresaId) throw new ValidationError('Elija otra empresa de la que copiar los vencimientos.');
    const origen = await prisma.cronogramaVencimiento.findMany({ where: { empresaId: desdeEmpresaId, anio } });
    if (origen.length === 0) throw new ValidationError('La empresa elegida no tiene vencimientos cargados para ese año.');
    await prisma.$transaction(async (tx) => {
      for (const f of origen) {
        await tx.cronogramaVencimiento.upsert({
          where: { empresaId_anio_mes: { empresaId: haciaEmpresaId, anio, mes: f.mes } },
          create: { empresaId: haciaEmpresaId, anio, mes: f.mes, fechaVencimiento: f.fechaVencimiento, creadoPor: usuarioId, actualizadoPor: usuarioId },
          update: { fechaVencimiento: f.fechaVencimiento, actualizadoPor: usuarioId },
        });
      }
    });
    return { copiados: origen.length };
  } catch (err) {
    manejarError(err, 'copiar los vencimientos tributarios');
  }
};

/**
 * Fecha de vencimiento del período (anio, mes) de un tributo de la empresa. Las AFP (esAfp) usan el quinto día hábil del mes siguiente;
 * el resto, la fecha cargada en la ficha de la empresa. Si falta, lanza un error que dice qué cargar.
 */
export async function obtenerFecha({ empresaId, anio, mes, esAfp = false }) {
  if (esAfp) return quintoDiaHabil(anio, mes);
  const fila = await prisma.cronogramaVencimiento.findUnique({ where: { empresaId_anio_mes: { empresaId, anio, mes } } });
  if (!fila) {
    const empresa = await prisma.empresa.findUnique({ where: { id: empresaId }, select: { razonSocial: true } });
    throw new ValidationError(
      `Falta cargar el vencimiento tributario ${String(mes).padStart(2, '0')}/${anio} de ${empresa?.razonSocial || `la empresa ${empresaId}`}. Cárguelo en la ficha de la empresa → Vencimientos tributarios.`,
    );
  }
  return fila.fechaVencimiento;
}

export default { obtenerAnio, guardarAnio, copiarAnio, obtenerFecha, quintoDiaHabil };
