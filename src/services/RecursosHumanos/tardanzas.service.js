import prisma from '../../config/prismaClient.js';
import { ValidationError, DatabaseError } from '../../utils/errors.js';
import { esJornadaManual, minutosTardanzaHorario } from './planilla/planillaAsistenciaDias.js';
import { cargarHorariosPeriodo, horarioDelDia } from './horarioTrabajo.service.js';

/**
 * REPORTE DE TARDANZAS (historial de puntualidad).
 *
 * La tardanza solo se muestra, no se descuenta de la planilla. El historial son las propias marcaciones del reloj (control de
 * acceso), que se conservan siempre: el reporte las evalúa para cualquier rango de fechas, incluso anterior a una planilla.
 *
 * Regla: se evalúa con la hora de ingreso y la tolerancia del HORARIO que tenía asignado el trabajador ese día; pasada la tolerancia se
 * cuentan los minutos desde la hora de ingreso. Un día sin hora de ingreso (horario flexible) o sin horario asignado no genera tardanza.
 * Cuentan solo las marcas del reloj: las jornadas registradas a mano (días laborados) no tienen hora real.
 */

const OFFSET_PERU = '-05:00';
const DESFASE_PERU_MS = 5 * 60 * 60 * 1000;
const diaPeru = (instante) => new Date(instante.getTime() - DESFASE_PERU_MS).toISOString().slice(0, 10);
const horaPeru = (instante) => new Date(instante.getTime() - DESFASE_PERU_MS).toISOString().slice(11, 16);

const parseDia = (valor, etiqueta) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(valor || ''))) throw new ValidationError(`La fecha ${etiqueta} es obligatoria (formato aaaa-mm-dd).`);
  return valor;
};

/**
 * @param {{empresaId: number, desde: string, hasta: string, personalId?: number}} filtros (fechas yyyy-MM-dd, día calendario)
 * @returns {{ detalle: Array, resumen: Array, parametros: Object }} detalle: un registro por día con tardanza; resumen: por trabajador
 */
const reporte = async ({ empresaId, desde, hasta, personalId }) => {
  try {
    if (!empresaId) throw new ValidationError('Indique la empresa del reporte de tardanzas.');
    const dDesde = parseDia(desde, 'desde');
    const dHasta = parseDia(hasta, 'hasta');
    if (dHasta < dDesde) throw new ValidationError('La fecha hasta no puede ser anterior a la fecha desde.');

    const accesos = await prisma.accesoInstalacion.findMany({
      where: {
        fechaHora: { gte: new Date(`${dDesde}T00:00:00${OFFSET_PERU}`), lt: new Date(new Date(`${dHasta}T00:00:00${OFFSET_PERU}`).getTime() + 86400000) },
        ...(personalId ? { personalIngresoId: personalId } : {}),
        // Solo personal que marca asistencia con contrato de planilla en la empresa (las locaciones no tienen control de asistencia)
        personalIngreso: { marcaAsistencia: true, contratosPersonal: { some: { empresaId, esLocacionServicios: false } } },
      },
      select: {
        personalIngresoId: true, fechaHora: true, observaciones: true,
        personalIngreso: { select: { nombres: true, apellidos: true, numeroDocumento: true } },
      },
      orderBy: { fechaHora: 'asc' },
    });

    const horarios = await cargarHorariosPeriodo(prisma, [...new Set(accesos.map((a) => Number(a.personalIngresoId)))], dDesde, dHasta);

    // Primera marca del reloj de cada trabajador por día (la tardanza es del primer ingreso)
    const porDia = new Map();
    for (const a of accesos) {
      if (esJornadaManual(a.observaciones)) continue;
      const clave = `${a.personalIngresoId}|${diaPeru(a.fechaHora)}`;
      if (!porDia.has(clave)) porDia.set(clave, a);
    }
    const detalle = [];
    const diasConMarca = new Map();
    for (const a of porDia.values()) {
      const id = Number(a.personalIngresoId);
      diasConMarca.set(id, (diasConMarca.get(id) || 0) + 1);
      const dia = diaPeru(a.fechaHora);
      const horario = horarioDelDia(horarios.get(id), dia, new Date(`${dia}T00:00:00Z`).getUTCDay());
      const minutos = horario ? minutosTardanzaHorario(a.fechaHora, horario.dia.horaEntrada, horario.dia.toleranciaMinutos) : 0;
      if (minutos <= 0) continue;
      detalle.push({
        personalId: id,
        trabajador: `${a.personalIngreso.apellidos} ${a.personalIngreso.nombres}`.trim(),
        documento: a.personalIngreso.numeroDocumento,
        fecha: dia,
        horaIngreso: horaPeru(a.fechaHora),
        horaEsperada: horario.dia.horaEntrada,
        minutosTardanza: minutos,
      });
    }
    detalle.sort((x, y) => x.trabajador.localeCompare(y.trabajador) || x.fecha.localeCompare(y.fecha));

    const resumenMapa = new Map();
    for (const d of detalle) {
      const r = resumenMapa.get(d.personalId) || { personalId: d.personalId, trabajador: d.trabajador, documento: d.documento, diasTarde: 0, minutosTardanza: 0 };
      r.diasTarde += 1;
      r.minutosTardanza += d.minutosTardanza;
      resumenMapa.set(d.personalId, r);
    }
    const resumen = [...resumenMapa.values()]
      .map((r) => ({ ...r, diasConMarca: diasConMarca.get(r.personalId) || 0, horasTardanza: Math.round((r.minutosTardanza / 60) * 100) / 100 }))
      .sort((x, y) => y.minutosTardanza - x.minutosTardanza);

    return { detalle, resumen, parametros: { desde: dDesde, hasta: dHasta, regla: 'Hora de ingreso y tolerancia del horario de cada trabajador' } };
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new DatabaseError(`Error al generar el reporte de tardanzas: ${err.message}`);
  }
};

export default { reporte };
