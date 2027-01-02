import prisma from '../../config/prismaClient.js';
import { NotFoundError, ValidationError, DatabaseError } from '../../utils/errors.js';
import { BLOQUEO_IMPORTACION } from '../AccesoInstalaciones/importacionRelojcontrol.service.js';
import { ESTADO_PLANILLA } from '../../utils/planilla.constants.js';

/**
 * Días laborados por trabajador al armar una planilla. Los días salen de las jornadas del control de acceso
 * (AccesoInstalacion): las del reloj y las que RRHH registra a mano para quien no marca (campo, horario flexible).
 * Una jornada manual es un acceso sellado de ese día con la observación "Asistencia manual registrada por <usuario>" y el motivo
 * "REGISTRO MANUAL DE ASISTENCIA"; nunca se pisa una jornada del reloj, y solo las manuales se pueden quitar desde aquí.
 */

const OFFSET_PERU = '-05:00';
const DESFASE_PERU_MS = 5 * 60 * 60 * 1000;
const MS_DIA = 86400000;
const MARCA_MANUAL = 'ASISTENCIA MANUAL';
const MOTIVO_MANUAL = 'REGISTRO MANUAL DE ASISTENCIA';

const diaPeru = (instante) => new Date(instante.getTime() - DESFASE_PERU_MS).toISOString().slice(0, 10);
const esManual = (observaciones) => String(observaciones || '').toUpperCase().startsWith(MARCA_MANUAL);
const formatoDia = (dia) => dia.split('-').reverse().join('/');

const periodoDe = (fechaInicio, fechaFin) => {
  const ini = new Date(fechaInicio);
  const fin = new Date(fechaFin);
  if (Number.isNaN(ini.getTime()) || Number.isNaN(fin.getTime())) throw new ValidationError('Indique el inicio y el fin del periodo.');
  const desde = diaPeru(ini);
  const hasta = diaPeru(fin);
  if (hasta < desde) throw new ValidationError('El fin del periodo no puede ser anterior al inicio.');
  const dias = [];
  for (let t = new Date(`${desde}T00:00:00Z`).getTime(); t <= new Date(`${hasta}T00:00:00Z`).getTime(); t += MS_DIA) {
    dias.push(new Date(t).toISOString().slice(0, 10));
  }
  return { desde, hasta, dias };
};

const ventana = (desde, hasta) => ({
  gte: new Date(`${desde}T00:00:00${OFFSET_PERU}`),
  lt: new Date(new Date(`${hasta}T00:00:00${OFFSET_PERU}`).getTime() + MS_DIA),
});

/**
 * Trabajadores hábiles del periodo (mismos contratos que usa el cálculo de la planilla, sin locaciones) con sus días laborados.
 * @param {{empresaId, fechaInicio, fechaFin, periodicidadDias, tipoPlanilla}} params
 * tipoPlanilla: GERENCIAL = solo los trabajadores sin contrato formal (tipo de contrato gerencial); cualquier otro valor = planilla ordinaria, que los excluye. Es el mismo criterio
 * de calcularPlanilla (planilla/planillaCalculo.js): la lista debe mostrar exactamente a quienes la planilla va a pagar.
 */
const listar = async ({ empresaId, fechaInicio, fechaFin, periodicidadDias, tipoPlanilla }) => {
  try {
    if (!empresaId) throw new ValidationError('Seleccione la empresa de la planilla.');
    const { desde, hasta, dias } = periodoDe(fechaInicio, fechaFin);
    const inicio = new Date(`${desde}T00:00:00Z`);
    const fin = new Date(`${hasta}T00:00:00Z`);
    const periodicidad = periodicidadDias ? Number(periodicidadDias) : null;

    const contratos = await prisma.contratoPersonal.findMany({
      where: {
        empresaId: Number(empresaId),
        activo: true,
        esLocacionServicios: false,
        personal: tipoPlanilla === 'GERENCIAL' ? { tipoContrato: { esGerencial: true } } : { OR: [{ tipoContratoId: null }, { tipoContrato: { esGerencial: false } }] },
        fechaInicio: { lte: fin },
        OR: [{ fechaFin: null }, { fechaFin: { gte: inicio } }],
        ...(periodicidad ? { periodicidadDias: periodicidad, pagaPorTemporada: false } : { pagaPorTemporada: true }),
      },
      select: {
        personalId: true,
        fechaInicio: true,
        fechaFin: true,
        personal: {
          select: { id: true, nombres: true, apellidos: true, numeroDocumento: true, marcaAsistencia: true, cesado: true, fechaCese: true, sedeEmpresaId: true, cargo: { select: { descripcion: true } } },
        },
      },
      orderBy: [{ personal: { apellidos: 'asc' } }, { personal: { nombres: 'asc' } }],
    });

    const porPersonal = new Map();
    contratos.forEach((c) => {
      const previo = porPersonal.get(Number(c.personalId));
      // Las fechas del contrato y del cese se guardan como fecha (medianoche UTC): se toma su día calendario
      const ini = new Date(c.fechaInicio).toISOString().slice(0, 10);
      let fn = c.fechaFin ? new Date(c.fechaFin).toISOString().slice(0, 10) : hasta;
      if (c.personal.cesado && c.personal.fechaCese) {
        const cese = new Date(c.personal.fechaCese).toISOString().slice(0, 10);
        if (cese < fn) fn = cese;
      }
      const habilDesde = ini > desde ? ini : desde;
      const habilHasta = fn < hasta ? fn : hasta;
      if (previo) {
        previo.habilDesde = habilDesde < previo.habilDesde ? habilDesde : previo.habilDesde;
        previo.habilHasta = habilHasta > previo.habilHasta ? habilHasta : previo.habilHasta;
      } else {
        porPersonal.set(Number(c.personalId), { personal: c.personal, habilDesde, habilHasta });
      }
    });

    const personalIds = [...porPersonal.keys()];
    const accesos = personalIds.length
      ? await prisma.accesoInstalacion.findMany({
          where: { personalIngresoId: { in: personalIds }, fechaHora: ventana(desde, hasta) },
          select: { id: true, personalIngresoId: true, fechaHora: true, observaciones: true, accesoSellado: true, fechaHoraSalidaDefinitiva: true },
          orderBy: { fechaHora: 'asc' },
        })
      : [];
    const accesosPorPersonal = new Map();
    accesos.forEach((a) => {
      const id = Number(a.personalIngresoId);
      accesosPorPersonal.set(id, [...(accesosPorPersonal.get(id) || []), a]);
    });

    // Turnos adicionales (doble turno) ya registrados, feriados del calendario y días que ya cerró una planilla aprobada (no se pueden tocar)
    const turnos = personalIds.length
      ? await prisma.turnoAdicionalPersonal.findMany({ where: { personalId: { in: personalIds }, fecha: { gte: inicio, lte: fin } }, select: { personalId: true, fecha: true, cantidad: true } })
      : [];
    const turnosPorPersonal = new Map();
    turnos.forEach((t) => turnosPorPersonal.set(Number(t.personalId), [...(turnosPorPersonal.get(Number(t.personalId)) || []), { dia: t.fecha.toISOString().slice(0, 10), cantidad: t.cantidad }]));
    const feriadosFilas = await prisma.calendarioLaboralDia.findMany({ where: { empresaId: Number(empresaId), fecha: { gte: inicio, lte: fin }, tipoDia: 'FERIADO' }, select: { fecha: true, descripcion: true } });
    const feriados = feriadosFilas.map((f) => ({ dia: f.fecha.toISOString().slice(0, 10), descripcion: f.descripcion || '' }));
    const boletasAprobadas = personalIds.length
      ? await prisma.planillaTrabajador.findMany({
          where: {
            personalId: { in: personalIds },
            planilla: { empresaId: Number(empresaId), tipoPlanilla: { not: 'LIQUIDACION' }, estadoId: { in: [ESTADO_PLANILLA.APROBADO_JEFE_PERSONAL, ESTADO_PLANILLA.APROBADO_GERENCIA] }, fechaInicio: { lte: fin }, fechaFin: { gte: inicio } },
          },
          select: { personalId: true, planilla: { select: { descripcion: true, fechaInicio: true, fechaFin: true } } },
        })
      : [];
    const bloqueosPorPersonal = new Map();
    boletasAprobadas.forEach((b) => {
      const ini = b.planilla.fechaInicio.toISOString().slice(0, 10);
      const fn = b.planilla.fechaFin.toISOString().slice(0, 10);
      const lista = bloqueosPorPersonal.get(Number(b.personalId)) || [];
      dias.filter((dia) => dia >= ini && dia <= fn).forEach((dia) => lista.push({ dia, planilla: b.planilla.descripcion }));
      bloqueosPorPersonal.set(Number(b.personalId), lista);
    });

    const trabajadores = personalIds.map((id) => {
      const { personal, habilDesde, habilHasta } = porPersonal.get(id);
      // Un día puede tener más de un acceso: manda el del reloj (si lo hay) y se informa si alguno está abierto
      const porDia = new Map();
      (accesosPorPersonal.get(id) || []).forEach((a) => {
        const dia = diaPeru(a.fechaHora);
        const abierto = !a.accesoSellado && !a.fechaHoraSalidaDefinitiva;
        const actual = porDia.get(dia);
        const registro = { dia, origen: esManual(a.observaciones) ? 'MANUAL' : 'RELOJ', estado: abierto ? 'ABIERTA' : 'COMPLETA', accesoId: a.id };
        if (!actual || (actual.origen === 'MANUAL' && registro.origen === 'RELOJ') || (registro.estado === 'ABIERTA' && actual.estado !== 'ABIERTA')) porDia.set(dia, registro);
      });
      const diasTrabajados = [...porDia.values()].sort((x, y) => x.dia.localeCompare(y.dia));
      return {
        personalId: id,
        nombre: `${personal.apellidos} ${personal.nombres}`.trim(),
        numeroDocumento: personal.numeroDocumento,
        cargo: personal.cargo?.descripcion || '',
        marcaAsistencia: Boolean(personal.marcaAsistencia),
        tieneSede: Boolean(personal.sedeEmpresaId),
        habilDesde,
        habilHasta,
        dias: diasTrabajados,
        turnosAdicionales: turnosPorPersonal.get(id) || [],
        diasBloqueados: bloqueosPorPersonal.get(id) || [],
        totales: {
          reloj: diasTrabajados.filter((d) => d.origen === 'RELOJ').length,
          manuales: diasTrabajados.filter((d) => d.origen === 'MANUAL').length,
          abiertas: diasTrabajados.filter((d) => d.estado === 'ABIERTA').length,
        },
      };
    });

    return { desde, hasta, diasPeriodo: dias, feriados, trabajadores };
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    if (err.code && String(err.code).startsWith('P')) throw new DatabaseError('Error de base de datos al consultar los días laborados', err.message);
    throw err;
  }
};

const validarHora = (texto, etiqueta) => {
  const m = String(texto || '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) throw new ValidationError(`La ${etiqueta} debe tener el formato HH:mm (por ejemplo 08:00).`);
  return texto;
};

/**
 * Agrega y/o quita jornadas manuales de un trabajador dentro del periodo.
 * @param {{personalId, fechaInicio, fechaFin, agregar: string[], quitar: string[], horaEntrada, horaSalida, usuarioId}} params
 * `agregar` y `quitar` son fechas (ISO de medianoche local) de los días a registrar o quitar.
 */
const guardar = async ({ personalId, fechaInicio, fechaFin, agregar = [], quitar = [], horaEntrada = '08:00', horaSalida = '17:00', usuarioId = null }) => {
  try {
    const { desde, hasta } = periodoDe(fechaInicio, fechaFin);
    const aDias = (lista) => [...new Set((Array.isArray(lista) ? lista : []).map((f) => {
      const fecha = new Date(f);
      if (Number.isNaN(fecha.getTime())) throw new ValidationError('Una de las fechas indicadas no es válida.');
      return diaPeru(fecha);
    }))];
    const diasAgregar = aDias(agregar);
    const diasQuitar = aDias(quitar);
    if (diasAgregar.length === 0 && diasQuitar.length === 0) throw new ValidationError('No hay días para agregar ni para quitar.');
    [...diasAgregar, ...diasQuitar].forEach((d) => {
      if (d < desde || d > hasta) throw new ValidationError(`El día ${formatoDia(d)} está fuera del periodo de la planilla (${formatoDia(desde)} al ${formatoDia(hasta)}).`);
    });
    const hoy = diaPeru(new Date());
    const futuro = diasAgregar.find((d) => d > hoy);
    if (futuro) throw new ValidationError(`No se puede registrar asistencia de un día futuro (${formatoDia(futuro)}).`);

    if (diasAgregar.length) {
      validarHora(horaEntrada, 'hora de ingreso');
      validarHora(horaSalida, 'hora de salida');
      if (horaSalida <= horaEntrada) throw new ValidationError('La hora de salida debe ser posterior a la de ingreso.');
    }

    const personal = await prisma.personal.findUnique({
      where: { id: Number(personalId) },
      select: { id: true, nombres: true, apellidos: true, tipoDocumentoId: true, numeroDocumento: true, empresaId: true, sedeEmpresaId: true, marcaAsistencia: true },
    });
    if (!personal) throw new NotFoundError('El trabajador no existe.');
    const nombre = `${personal.apellidos} ${personal.nombres}`.trim();
    if (!personal.marcaAsistencia) {
      throw new ValidationError(`${nombre} tiene "Marca asistencia" desactivado: se paga por días calendario menos las suspensiones. Actívelo en su ficha de Personal para controlar su asistencia por jornadas.`);
    }
    if (diasAgregar.length && !personal.sedeEmpresaId) throw new ValidationError(`${nombre} no tiene sede asignada: asígnela en su ficha de Personal para registrar su asistencia.`);

    let registrador = 'usuario del sistema';
    if (usuarioId) {
      const u = await prisma.personal.findUnique({ where: { id: Number(usuarioId) }, select: { nombres: true, apellidos: true } });
      if (u) registrador = `${u.apellidos} ${u.nombres}`.trim();
    }

    const nombrarCatalogo = async (modelo, nombre, etiqueta) => {
      const fila = await modelo.findFirst({ where: { nombre: { equals: nombre, mode: 'insensitive' }, activo: true } });
      if (!fila) throw new ValidationError(`Falta el catálogo "${etiqueta}" llamado "${nombre}" (activo).`);
      return fila;
    };

    const resultado = { agregados: 0, quitados: 0, omitidos: [] };
    await prisma.$transaction(async (tx) => {
      // Serializa con la importación del reloj: nunca se crea dos veces la jornada de un día
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BLOQUEO_IMPORTACION})`;
      const accesosDe = (dia) =>
        tx.accesoInstalacion.findMany({
          where: { personalIngresoId: personal.id, fechaHora: ventana(dia, dia) },
          select: { id: true, observaciones: true },
        });

      for (const dia of diasQuitar) {
        const accesos = await accesosDe(dia);
        const manuales = accesos.filter((a) => esManual(a.observaciones));
        if (accesos.length > manuales.length) {
          resultado.omitidos.push({ dia, motivo: 'Tiene una jornada del reloj o de portería: se corrige en Accesos a Instalaciones' });
          continue;
        }
        if (manuales.length === 0) {
          resultado.omitidos.push({ dia, motivo: 'No tenía asistencia manual registrada' });
          continue;
        }
        const ids = manuales.map((a) => a.id);
        await tx.accesoInstalacionDetalle.deleteMany({ where: { accesoInstalacionId: { in: ids } } });
        await tx.accesoInstalacion.deleteMany({ where: { id: { in: ids } } });
        resultado.quitados += ids.length;
      }

      if (diasAgregar.length) {
        const tipoPersona = await nombrarCatalogo(tx.tipoPersona, 'EMPLEADO', 'Tipo de persona');
        const tipoAcceso = await nombrarCatalogo(tx.tipoAccesoInstalacion, 'INGRESO', 'Tipo de acceso');
        const ingreso = await nombrarCatalogo(tx.tipoMovimientoAcceso, 'INGRESO INICIAL', 'Tipo de movimiento de acceso');
        const salida = await nombrarCatalogo(tx.tipoMovimientoAcceso, 'SALIDA DEFINITIVA', 'Tipo de movimiento de acceso');
        // El motivo se crea la primera vez que se usa: distingue la asistencia manual de los ingresos reales de portería
        let motivo = await tx.motivoAcceso.findFirst({ where: { nombre: { equals: MOTIVO_MANUAL, mode: 'insensitive' } } });
        if (!motivo) motivo = await tx.motivoAcceso.create({ data: { nombre: MOTIVO_MANUAL, descripcion: 'Jornada registrada por RRHH para quien no marca en el reloj', activo: true } });

        for (const dia of diasAgregar) {
          if ((await accesosDe(dia)).length > 0) {
            resultado.omitidos.push({ dia, motivo: 'Ya tiene una jornada registrada ese día' });
            continue;
          }
          const entrada = new Date(`${dia}T${horaEntrada}:00${OFFSET_PERU}`);
          const salidaFecha = new Date(`${dia}T${horaSalida}:00${OFFSET_PERU}`);
          await tx.accesoInstalacion.create({
            data: {
              sedeId: personal.sedeEmpresaId,
              empresaId: personal.empresaId,
              tipoAccesoId: tipoAcceso.id,
              tipoPersonaId: tipoPersona.id,
              motivoId: motivo.id,
              fechaHora: entrada,
              nombrePersona: nombre,
              tipoDocIdentidadId: personal.tipoDocumentoId,
              numeroDocumento: personal.numeroDocumento,
              personalIngresoId: personal.id,
              fechaHoraSalidaDefinitiva: salidaFecha,
              accesoSellado: true,
              observaciones: `Asistencia manual registrada por ${registrador}`,
              detalles: {
                create: [
                  { fechaHora: entrada, tipoMovimientoId: ingreso.id, observaciones: 'Asistencia manual' },
                  { fechaHora: salidaFecha, tipoMovimientoId: salida.id, observaciones: 'Asistencia manual' },
                ],
              },
            },
          });
          resultado.agregados++;
        }
      }
    }, { timeout: 60000, maxWait: 60000 });

    return resultado;
  } catch (err) {
    if (err instanceof ValidationError || err instanceof NotFoundError) throw err;
    if (err.code && String(err.code).startsWith('P')) throw new DatabaseError('Error de base de datos al guardar los días laborados', err.message);
    throw err;
  }
};

// Helpers compartidos con el registro de turnos adicionales (turnoAdicional.service.js)
export { periodoDe, diaPeru, ventana, formatoDia };

export default { listar, guardar };
