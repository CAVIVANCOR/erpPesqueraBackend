import { ValidationError } from '../../../utils/errors.js';

/**
 * Validación de las marcaciones (control de acceso) antes de calcular una planilla.
 * Regla de RRHH: una jornada abierta (número impar de marcas, sin salida definitiva) BLOQUEA la planilla hasta que se revise y corrija en
 * Accesos a Instalaciones (filtro "Marcas impares por completar"). Solo se controlan los trabajadores con "Marca asistencia" activo;
 * quien tiene horario flexible y no marca se paga por días calendario menos las suspensiones registradas.
 */

const OFFSET_PERU = '-05:00';
const DESFASE_PERU_MS = 5 * 60 * 60 * 1000;
const MAX_DETALLE = 8;

const diaPeru = (instante) => new Date(instante.getTime() - DESFASE_PERU_MS).toISOString().slice(0, 10);
const formatoDia = (dia) => dia.split('-').reverse().slice(0, 2).join('/');

/**
 * @param {Object} tx - Cliente de Prisma (transacción)
 * @param {Object} planilla - { empresaId, fechaInicio, fechaFin }
 * @param {Array} contratos - Contratos del cálculo con `personal` { id, nombres, apellidos, marcaAsistencia }
 */
export async function validarMarcacionesDelPeriodo(tx, planilla, contratos) {
  // Las locaciones de servicio no tienen control de asistencia
  const controlados = contratos.filter((c) => !c.esLocacionServicios && c.personal.marcaAsistencia);
  if (controlados.length === 0) return;

  const personalPorId = new Map(controlados.map((c) => [Number(c.personal.id), c.personal]));
  const desde = new Date(planilla.fechaInicio).toISOString().slice(0, 10);
  const hasta = new Date(planilla.fechaFin).toISOString().slice(0, 10);
  const inicioVentana = new Date(`${desde}T00:00:00${OFFSET_PERU}`);
  const finVentana = new Date(new Date(`${hasta}T00:00:00${OFFSET_PERU}`).getTime() + 86400000);

  const accesos = await tx.accesoInstalacion.findMany({
    where: { personalIngresoId: { in: [...personalPorId.keys()] }, fechaHora: { gte: inicioVentana, lt: finVentana } },
    select: { personalIngresoId: true, fechaHora: true, accesoSellado: true, fechaHoraSalidaDefinitiva: true },
    orderBy: { fechaHora: 'asc' },
  });

  const abiertas = accesos.filter((a) => !a.accesoSellado && !a.fechaHoraSalidaDefinitiva);
  if (abiertas.length > 0) {
    const detalle = abiertas
      .slice(0, MAX_DETALLE)
      .map((a) => {
        const p = personalPorId.get(Number(a.personalIngresoId));
        return `${`${p.apellidos} ${p.nombres}`.trim()} (${formatoDia(diaPeru(a.fechaHora))})`;
      })
      .join('; ');
    throw new ValidationError(
      `Hay ${abiertas.length} jornada(s) con marcas incompletas en el periodo: ${detalle}${abiertas.length > MAX_DETALLE ? '; ...' : ''}. ` +
        'Revíselas y complételas en Accesos a Instalaciones (filtro "Marcas impares por completar") y genere la planilla de nuevo.',
    );
  }

  // Si la empresa lee marcaciones de Relojcontrol y no hay ninguna en el periodo, lo más probable es que falte importarlas
  const empresa = await tx.empresa.findUnique({ where: { id: planilla.empresaId }, select: { relojcontrolActivo: true } });
  if (empresa?.relojcontrolActivo && accesos.length === 0) {
    throw new ValidationError(
      `No hay marcaciones importadas entre el ${formatoDia(desde)} y el ${formatoDia(hasta)} para el personal que marca asistencia. ` +
        'Use "Leer marcaciones" en Personal (o en Accesos a Instalaciones) y genere la planilla de nuevo.',
    );
  }
}
