import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';
import parametroLegalService from './parametroLegal.service.js';

/**
 * Módulo de vacaciones y suspensiones de labores.
 *  - Tipos de suspensión (catálogo PLAME tabla 21) con indicadores que definen cómo los trata la planilla.
 *  - Periodos vacacionales: el derecho de cada trabajador, un registro por año de servicios completo.
 *  - Suspensiones: cada tramo (vacaciones, faltas, descansos...) con estado PROGRAMADA | EJECUTADA | ANULADA.
 *  - Reportes: saldos, control vacacional, calendario, proyección y estadísticas.
 * Los días se manejan como días calendario enteros (las fechas se guardan a medianoche local, que en UTC cae el mismo día).
 */

const MS_DIA = 24 * 60 * 60 * 1000;
const ESTADOS = ['PROGRAMADA', 'EJECUTADA', 'ANULADA'];
// Mes comercial de respaldo si el parámetro DIAS_BASE_MES no está cargado (igual que el motor de planilla)
const DIAS_BASE_MES_POR_DEFECTO = 30;

const indiceDia = (fecha) => Math.floor(new Date(fecha).getTime() / MS_DIA);
const desdeIndice = (indice) => new Date(indice * MS_DIA);
const diasEntre = (inicio, fin) => indiceDia(fin) - indiceDia(inicio) + 1;
const redondear = (valor) => Math.round((valor + Number.EPSILON) * 100) / 100;
const nombreCompleto = (p) => `${p.apellidos} ${p.nombres}`.trim();

// Criterio de RRHH: el ingreso que cuenta para las vacaciones es el inicio del PRIMER CONTRATO de planilla del trabajador (los de locación de
// servicios no son relación laboral). Solo si no tiene contratos de planilla se usa la fecha de ingreso de su ficha de Personal.
const CONTRATO_PLANILLA = { esLocacionServicios: false, activo: true };
const fechaIngresoVacacional = async (personal) => {
  const primero = await prisma.contratoPersonal.findFirst({
    where: { personalId: personal.id, ...CONTRATO_PLANILLA }, orderBy: { fechaInicio: 'asc' }, select: { fechaInicio: true },
  });
  return primero?.fechaInicio ?? personal.fechaIngreso ?? null;
};

const aFecha = (valor, etiqueta) => {
  const fecha = new Date(valor);
  if (valor === undefined || valor === null || valor === '' || Number.isNaN(fecha.getTime())) {
    throw new ValidationError(`${etiqueta} no es una fecha válida.`);
  }
  return fecha;
};

const sumarAnios = (fecha, anios) => {
  const f = new Date(fecha);
  f.setUTCFullYear(f.getUTCFullYear() + anios);
  return f;
};

const manejarError = (err, contexto) => {
  if (err instanceof NotFoundError || err instanceof ValidationError || err instanceof ConflictError) throw err;
  if (err.code && String(err.code).startsWith('P')) throw new DatabaseError(`Error de base de datos al ${contexto}`, err.message);
  throw err;
};

/** Días de la suspensión que caen dentro de un rango (recorta los extremos) */
const diasEnRango = (inicio, fin, desde, hasta) => {
  const a = Math.max(indiceDia(inicio), indiceDia(desde));
  const b = Math.min(indiceDia(fin), indiceDia(hasta));
  return Math.max(0, b - a + 1);
};

// ════════════════════════════════════════════════════════════
// TIPOS DE SUSPENSIÓN
// ════════════════════════════════════════════════════════════

const camposTipo = (data) => {
  const campos = {};
  if (data.codigoPlame !== undefined) campos.codigoPlame = String(data.codigoPlame).trim();
  if (data.descripcion !== undefined) campos.descripcion = String(data.descripcion).trim();
  for (const bandera of ['esDescansoVacacional', 'esSubsidio', 'conGoceRemuneracion', 'pagaMovilidad', 'activo']) {
    if (data[bandera] !== undefined) campos[bandera] = Boolean(data[bandera]);
  }
  return campos;
};

const validarTipo = (campos, esCreacion) => {
  if (esCreacion || campos.codigoPlame !== undefined) {
    if (!campos.codigoPlame || campos.codigoPlame.length > 5) {
      throw new ValidationError('Ingrese el código PLAME del tipo de suspensión (hasta 5 caracteres, por ejemplo 23).');
    }
  }
  if (esCreacion || campos.descripcion !== undefined) {
    if (!campos.descripcion) throw new ValidationError('Ingrese la descripción del tipo de suspensión.');
  }
  if (campos.esDescansoVacacional && campos.esSubsidio) {
    throw new ValidationError('Un tipo de suspensión no puede ser a la vez descanso vacacional y subsidio.');
  }
};

const listarTipos = async (filtros = {}) => {
  try {
    const where = {};
    if (filtros.activo !== undefined && filtros.activo !== '') where.activo = filtros.activo === 'true' || filtros.activo === true;
    return await prisma.tipoSuspensionLaboral.findMany({ where, orderBy: [{ codigoPlame: 'asc' }] });
  } catch (err) {
    manejarError(err, 'listar los tipos de suspensión');
  }
};

const crearTipo = async (data) => {
  try {
    const campos = camposTipo(data);
    validarTipo(campos, true);
    const duplicado = await prisma.tipoSuspensionLaboral.findUnique({ where: { codigoPlame: campos.codigoPlame } });
    if (duplicado) throw new ConflictError(`Ya existe el tipo de suspensión con código PLAME ${campos.codigoPlame} ("${duplicado.descripcion}").`);
    return await prisma.tipoSuspensionLaboral.create({ data: { ...campos, creadoPor: data.creadoPor || null } });
  } catch (err) {
    manejarError(err, 'crear el tipo de suspensión');
  }
};

const actualizarTipo = async (id, data) => {
  try {
    const existente = await prisma.tipoSuspensionLaboral.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('Tipo de suspensión no encontrado');
    const campos = camposTipo(data);
    validarTipo({ ...existente, ...campos }, false);
    if (campos.codigoPlame && campos.codigoPlame !== existente.codigoPlame) {
      const duplicado = await prisma.tipoSuspensionLaboral.findUnique({ where: { codigoPlame: campos.codigoPlame } });
      if (duplicado) throw new ConflictError(`Ya existe el tipo de suspensión con código PLAME ${campos.codigoPlame}.`);
    }
    return await prisma.tipoSuspensionLaboral.update({ where: { id }, data: { ...campos, actualizadoPor: data.actualizadoPor || null } });
  } catch (err) {
    manejarError(err, 'actualizar el tipo de suspensión');
  }
};

const eliminarTipo = async (id) => {
  try {
    const existente = await prisma.tipoSuspensionLaboral.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('Tipo de suspensión no encontrado');
    const [suspensiones, boletas] = await Promise.all([
      prisma.suspensionLaboral.count({ where: { tipoSuspensionLaboralId: id } }),
      prisma.planillaTrabajadorSuspension.count({ where: { tipoSuspensionLaboralId: id } }),
    ]);
    if (suspensiones + boletas > 0) {
      throw new ConflictError(
        `El tipo "${existente.descripcion}" tiene ${suspensiones} suspensión(es) y ${boletas} boleta(s) asociadas: no se puede eliminar. Desactívelo para que no se use más.`,
      );
    }
    await prisma.tipoSuspensionLaboral.delete({ where: { id } });
    return true;
  } catch (err) {
    manejarError(err, 'eliminar el tipo de suspensión');
  }
};

// ════════════════════════════════════════════════════════════
// PERIODOS VACACIONALES
// ════════════════════════════════════════════════════════════

/** Días de vacaciones por año de servicios según el régimen laboral de la empresa (parámetro VACACIONES_DIAS) */
const diasDerechoVigente = async (regimenLaboralId, fecha) => {
  const vigentes = await parametroLegalService.obtenerVigentes(fecha, regimenLaboralId);
  const parametro = vigentes.find((p) => p.clave === 'VACACIONES_DIAS');
  if (!parametro) {
    throw new ValidationError('No hay un parámetro legal VACACIONES_DIAS vigente para el régimen laboral de la empresa. Cárguelo en Parámetros Legales.');
  }
  return Number(parametro.valor);
};

/** Genera los periodos vacacionales que faltan de un trabajador: uno por cada año de servicios ya completo */
const generarPeriodos = async (personalId, usuarioId = null, desde = null) => {
  try {
    // "desde": fecha de inicio del control vacacional en el sistema. Los periodos que terminaron antes no se generan: su historia no se
    // importa, así que no deben figurar como pendientes ni vencidos (la numeración sigue contando desde el ingreso).
    const inicioControl = desde ? aFecha(desde, 'La fecha de inicio del control vacacional') : null;
    const personal = await prisma.personal.findUnique({
      where: { id: personalId },
      select: { id: true, nombres: true, apellidos: true, fechaIngreso: true, fechaCese: true, cesado: true, empresaId: true, tipoContrato: { select: { liquidaBeneficiosEnCadaPago: true } } },
    });
    if (!personal) throw new NotFoundError('Trabajador no encontrado');
    if (personal.tipoContrato?.liquidaBeneficiosEnCadaPago) return { personalId, creados: 0 };
    const ingreso = await fechaIngresoVacacional(personal);
    if (!ingreso) {
      throw new ValidationError(`${nombreCompleto(personal)} no tiene contrato de planilla ni fecha de ingreso en su ficha: registre su contrato para generar sus periodos vacacionales.`);
    }
    const empresa = await prisma.empresa.findUnique({ where: { id: personal.empresaId }, select: { regimenLaboralId: true } });
    const diasDerecho = await diasDerechoVigente(empresa?.regimenLaboralId, new Date());

    const hoy = indiceDia(new Date());
    const limite = personal.cesado && personal.fechaCese ? Math.min(hoy, indiceDia(personal.fechaCese)) : hoy;
    const existentes = new Set(
      (await prisma.periodoVacacional.findMany({ where: { personalId }, select: { numeroPeriodo: true } })).map((p) => p.numeroPeriodo),
    );

    const nuevos = [];
    for (let n = 1; n <= 80; n++) {
      const inicio = sumarAnios(ingreso, n - 1);
      const fin = desdeIndice(indiceDia(sumarAnios(ingreso, n)) - 1);
      // Criterio de RRHH: todo trabajador tiene su periodo. El año de servicios que aún no se completa se crea igual y figura "EN CURSO"
      // (los días se van devengando); solo cambia su estado. No se crea para quien ya cesó antes de completarlo.
      const enCurso = indiceDia(fin) > limite;
      if (enCurso && personal.cesado) break;
      if (!existentes.has(n) && !(inicioControl && indiceDia(fin) < indiceDia(inicioControl))) {
        nuevos.push({
          personalId,
          numeroPeriodo: n,
          fechaInicio: inicio,
          fechaFin: fin,
          diasDerecho,
          // El descanso debe gozarse a más tardar al terminar el año siguiente a aquel en que se adquirió el derecho
          fechaLimiteGoce: sumarAnios(fin, 1),
          creadoPor: usuarioId,
        });
      }
      if (enCurso) break;
    }
    if (nuevos.length) await prisma.periodoVacacional.createMany({ data: nuevos });
    return { personalId, creados: nuevos.length };
  } catch (err) {
    manejarError(err, 'generar los periodos vacacionales');
  }
};

/** Genera los periodos de todos los trabajadores activos de una empresa; informa los que no se pudieron */
const generarPeriodosEmpresa = async (empresaId, usuarioId = null, desde = null) => {
  try {
    const trabajadores = await prisma.personal.findMany({
      where: {
        empresaId, cesado: false, NOT: { tipoContrato: { liquidaBeneficiosEnCadaPago: true } },
        OR: [{ fechaIngreso: { not: null } }, { contratosPersonal: { some: CONTRATO_PLANILLA } }],
      },
      select: { id: true, nombres: true, apellidos: true },
    });
    let creados = 0;
    const omitidos = [];
    for (const t of trabajadores) {
      try {
        creados += (await generarPeriodos(Number(t.id), usuarioId, desde)).creados;
      } catch (error) {
        omitidos.push({ personalId: Number(t.id), trabajador: nombreCompleto(t), motivo: error.message });
      }
    }
    return { trabajadores: trabajadores.length, creados, omitidos };
  } catch (err) {
    manejarError(err, 'generar los periodos vacacionales de la empresa');
  }
};

const actualizarPeriodo = async (id, data) => {
  try {
    const existente = await prisma.periodoVacacional.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('Periodo vacacional no encontrado');
    const campos = {};
    const entero = (valor, nombre) => {
      const n = Number(valor);
      if (!Number.isInteger(n) || n < 0) throw new ValidationError(`${nombre} debe ser un número entero mayor o igual a cero.`);
      return n;
    };
    // Las fechas llegan como medianoche local de Perú (toISOString): se guarda su día calendario a medianoche UTC, igual que al generar los periodos
    const diaCalendario = (valor, nombre) => {
      const f = new Date(valor);
      if (Number.isNaN(f.getTime())) throw new ValidationError(`La fecha "${nombre}" no es válida.`);
      return new Date(Date.UTC(f.getUTCFullYear(), f.getUTCMonth(), f.getUTCDate()));
    };

    if (data.diasVendidos !== undefined || data.diasDerecho !== undefined) {
      const vendidos = data.diasVendidos !== undefined ? entero(data.diasVendidos, 'Los días vendidos') : existente.diasVendidos;
      const derecho = data.diasDerecho !== undefined ? entero(data.diasDerecho, 'Los días de derecho') : existente.diasDerecho;
      const tomados = await prisma.suspensionLaboral.aggregate({
        _sum: { dias: true },
        where: { periodoVacacionalId: id, estado: { not: 'ANULADA' } },
      });
      const comprometidos = Number(tomados._sum.dias || 0);
      if (vendidos + comprometidos > derecho) {
        throw new ValidationError(
          `Los días no alcanzan: el periodo tendría ${derecho} días de derecho, ${vendidos} vendidos y ${comprometidos} ya gozados o programados.`,
        );
      }
      campos.diasVendidos = vendidos;
      campos.diasDerecho = derecho;
    }
    if (data.fechaInicio !== undefined) campos.fechaInicio = diaCalendario(data.fechaInicio, 'Desde');
    if (data.fechaFin !== undefined) campos.fechaFin = diaCalendario(data.fechaFin, 'Hasta');
    if (data.fechaLimiteGoce !== undefined) campos.fechaLimiteGoce = diaCalendario(data.fechaLimiteGoce, 'Límite de goce');
    if ((campos.fechaFin || existente.fechaFin) < (campos.fechaInicio || existente.fechaInicio)) {
      throw new ValidationError('La fecha "Hasta" del periodo no puede ser anterior a la fecha "Desde".');
    }
    if (data.observaciones !== undefined) campos.observaciones = data.observaciones ? String(data.observaciones) : null;
    if (data.activo !== undefined) campos.activo = Boolean(data.activo);
    return await prisma.periodoVacacional.update({ where: { id }, data: { ...campos, actualizadoPor: data.actualizadoPor || null } });
  } catch (err) {
    manejarError(err, 'actualizar el periodo vacacional');
  }
};

// ════════════════════════════════════════════════════════════
// SUSPENSIONES (registro)
// ════════════════════════════════════════════════════════════

const incluirSuspension = {
  personal: { select: { id: true, nombres: true, apellidos: true, numeroDocumento: true } },
  tipoSuspensionLaboral: true,
  periodoVacacional: { select: { id: true, numeroPeriodo: true, fechaInicio: true, fechaFin: true, diasDerecho: true } },
};

/** Días libres de un periodo: derecho - vendidos - suspensiones vacacionales no anuladas (se puede excluir una al editarla) */
const saldoLibrePeriodo = async (periodoId, excluirSuspensionId = null) => {
  const periodo = await prisma.periodoVacacional.findUnique({ where: { id: periodoId } });
  if (!periodo) throw new ValidationError('El periodo vacacional indicado no existe.');
  const usados = await prisma.suspensionLaboral.aggregate({
    _sum: { dias: true },
    where: { periodoVacacionalId: periodoId, estado: { not: 'ANULADA' }, ...(excluirSuspensionId ? { id: { not: excluirSuspensionId } } : {}) },
  });
  return { periodo, libres: periodo.diasDerecho - periodo.diasVendidos - Number(usados._sum.dias || 0) };
};

const validarSuspension = async (campos, idActual = null) => {
  const personal = await prisma.personal.findUnique({
    where: { id: campos.personalId },
    select: { id: true, nombres: true, apellidos: true, fechaIngreso: true, tipoContrato: { select: { liquidaBeneficiosEnCadaPago: true } } },
  });
  if (!personal) throw new ValidationError('El trabajador indicado no existe.');
  const tipo = await prisma.tipoSuspensionLaboral.findUnique({ where: { id: campos.tipoSuspensionLaboralId } });
  if (!tipo) throw new ValidationError('El tipo de suspensión indicado no existe.');
  if (tipo.esDescansoVacacional && personal.tipoContrato?.liquidaBeneficiosEnCadaPago) {
    throw new ValidationError(`${nombreCompleto(personal)} es un trabajador cancelatorio (contrato intermitente): sus vacaciones se le pagan en cada boleta y no tiene periodos vacacionales ni descansos que registrar.`);
  }
  if (!tipo.activo && !idActual) throw new ValidationError(`El tipo de suspensión "${tipo.descripcion}" está desactivado.`);
  if (indiceDia(campos.fechaFin) < indiceDia(campos.fechaInicio)) {
    throw new ValidationError('La fecha de fin no puede ser anterior a la fecha de inicio.');
  }
  if (!ESTADOS.includes(campos.estado)) throw new ValidationError(`El estado debe ser uno de: ${ESTADOS.join(', ')}.`);
  const ingreso = await fechaIngresoVacacional(personal);
  if (ingreso && indiceDia(campos.fechaInicio) < indiceDia(ingreso)) {
    throw new ValidationError(`${nombreCompleto(personal)} ingresó el ${desdeIndice(indiceDia(ingreso)).toISOString().slice(0, 10)} (inicio de su primer contrato): la suspensión no puede empezar antes.`);
  }

  if (campos.estado !== 'ANULADA') {
    // Un trabajador no puede tener dos suspensiones al mismo tiempo
    const posibles = await prisma.suspensionLaboral.findMany({
      where: {
        personalId: campos.personalId,
        estado: { not: 'ANULADA' },
        ...(idActual ? { id: { not: idActual } } : {}),
        fechaInicio: { lte: new Date(campos.fechaFin.getTime() + MS_DIA) },
        fechaFin: { gte: new Date(campos.fechaInicio.getTime() - MS_DIA) },
      },
      include: { tipoSuspensionLaboral: { select: { descripcion: true } } },
    });
    const cruce = posibles.find((s) => diasEnRango(s.fechaInicio, s.fechaFin, campos.fechaInicio, campos.fechaFin) > 0);
    if (cruce) {
      throw new ConflictError(
        `${nombreCompleto(personal)} ya tiene "${cruce.tipoSuspensionLaboral.descripcion}" del ${desdeIndice(indiceDia(cruce.fechaInicio)).toISOString().slice(0, 10)} al ${desdeIndice(indiceDia(cruce.fechaFin)).toISOString().slice(0, 10)}, que se cruza con estas fechas.`,
      );
    }
  }

  if (tipo.esDescansoVacacional) {
    if (!campos.periodoVacacionalId) {
      throw new ValidationError('Las vacaciones deben asignarse a un periodo vacacional: elija el periodo del que se descuentan los días.');
    }
    if (campos.estado !== 'ANULADA') {
      const { periodo, libres } = await saldoLibrePeriodo(campos.periodoVacacionalId, idActual);
      if (Number(periodo.personalId) !== Number(campos.personalId)) {
        throw new ValidationError('El periodo vacacional elegido pertenece a otro trabajador.');
      }
      // Pedir más días de los ganados solo se permite como ADELANTO, que aprueban el jefe y gerencia antes de ejecutarse
      if (campos.dias > libres && !campos.esAdelantoVacacional) {
        throw new ValidationError(
          `El periodo ${periodo.numeroPeriodo} solo tiene ${Math.max(0, libres)} día(s) disponible(s) y se intentan registrar ${campos.dias}. Elija otro periodo, reduzca los días o márquelo como ADELANTO de vacaciones (lo aprueban el jefe y gerencia).`,
        );
      }
      if (campos.esAdelantoVacacional && campos.estado === 'EJECUTADA') {
        const actual = idActual
          ? await prisma.suspensionLaboral.findUnique({ where: { id: idActual }, select: { adelantoAprobadoJefePor: true, adelantoAprobadoGerentePor: true } })
          : null;
        if (!actual?.adelantoAprobadoJefePor || !actual?.adelantoAprobadoGerentePor) {
          throw new ConflictError('Un adelanto de vacaciones no puede ejecutarse hasta que lo aprueben el jefe y gerencia. Use los botones de aprobación del adelanto.');
        }
      }
    }
  } else if (campos.periodoVacacionalId) {
    throw new ValidationError(`El tipo "${tipo.descripcion}" no es descanso vacacional: no debe asignarse a un periodo vacacional.`);
  }
};

const camposSuspension = (data, existente = null) => {
  const campos = {
    personalId: Number(data.personalId ?? existente?.personalId),
    tipoSuspensionLaboralId: Number(data.tipoSuspensionLaboralId ?? existente?.tipoSuspensionLaboralId),
    periodoVacacionalId:
      data.periodoVacacionalId !== undefined
        ? data.periodoVacacionalId
          ? Number(data.periodoVacacionalId)
          : null
        : existente?.periodoVacacionalId
          ? Number(existente.periodoVacacionalId)
          : null,
    fechaInicio: aFecha(data.fechaInicio ?? existente?.fechaInicio, 'La fecha de inicio'),
    fechaFin: aFecha(data.fechaFin ?? existente?.fechaFin, 'La fecha de fin'),
    estado: String(data.estado ?? existente?.estado ?? 'PROGRAMADA').toUpperCase(),
    esAdelantoVacacional: Boolean(data.esAdelantoVacacional ?? existente?.esAdelantoVacacional ?? false),
    motivoAnulacion: data.motivoAnulacion !== undefined ? data.motivoAnulacion || null : existente?.motivoAnulacion ?? null,
    observaciones: data.observaciones !== undefined ? data.observaciones || null : existente?.observaciones ?? null,
  };
  campos.dias = diasEntre(campos.fechaInicio, campos.fechaFin);
  return campos;
};

const listarSuspensiones = async (filtros = {}) => {
  try {
    const where = {};
    if (filtros.personalId) where.personalId = Number(filtros.personalId);
    if (filtros.estado) where.estado = String(filtros.estado).toUpperCase();
    if (filtros.tipoSuspensionLaboralId) where.tipoSuspensionLaboralId = Number(filtros.tipoSuspensionLaboralId);
    if (filtros.periodoVacacionalId) where.periodoVacacionalId = Number(filtros.periodoVacacionalId);
    if (filtros.empresaId) where.personal = { empresaId: Number(filtros.empresaId) };
    if (filtros.anio) {
      const anio = Number(filtros.anio);
      where.fechaInicio = { lte: new Date(Date.UTC(anio, 11, 31)) };
      where.fechaFin = { gte: new Date(Date.UTC(anio, 0, 1)) };
    }
    return await prisma.suspensionLaboral.findMany({ where, include: incluirSuspension, orderBy: [{ fechaInicio: 'desc' }, { id: 'desc' }] });
  } catch (err) {
    manejarError(err, 'listar las suspensiones');
  }
};

const obtenerSuspension = async (id) => {
  try {
    const fila = await prisma.suspensionLaboral.findUnique({ where: { id }, include: incluirSuspension });
    if (!fila) throw new NotFoundError('Suspensión no encontrada');
    return fila;
  } catch (err) {
    manejarError(err, 'obtener la suspensión');
  }
};

const crearSuspension = async (data) => {
  try {
    const campos = camposSuspension(data);
    await validarSuspension(campos);
    return await prisma.suspensionLaboral.create({ data: { ...campos, creadoPor: data.creadoPor || null }, include: incluirSuspension });
  } catch (err) {
    manejarError(err, 'crear la suspensión');
  }
};

/** Una suspensión ya contada en una planilla aprobada no debería cambiar sin revisar esa boleta: se avisa con un error claro */
const verificarSinBoleta = async (id) => {
  const usos = await prisma.planillaTrabajadorSuspension.count({ where: { suspensionLaboralId: id } });
  if (usos > 0) {
    throw new ConflictError(
      `Esta suspensión ya figura en ${usos} boleta(s) de planilla. Para corregirla, primero recalcule o elimine esas boletas; si ya no corresponde, anúlela.`,
    );
  }
};

const actualizarSuspension = async (id, data) => {
  try {
    const existente = await prisma.suspensionLaboral.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('Suspensión no encontrada');
    const cambiaFechasOTipo =
      data.fechaInicio !== undefined || data.fechaFin !== undefined || data.tipoSuspensionLaboralId !== undefined || data.personalId !== undefined;
    if (cambiaFechasOTipo) await verificarSinBoleta(id);
    const campos = camposSuspension(data, existente);
    await validarSuspension(campos, id);
    // Si cambian los días o el periodo de un adelanto ya aprobado, las aprobaciones pierden validez y deben repetirse
    const cambiaAlcance =
      cambiaFechasOTipo || (data.periodoVacacionalId !== undefined && Number(data.periodoVacacionalId || 0) !== Number(existente.periodoVacacionalId || 0));
    const reiniciaAprobaciones = campos.esAdelantoVacacional && cambiaAlcance
      ? { adelantoAprobadoJefePor: null, adelantoAprobadoJefeEn: null, adelantoAprobadoGerentePor: null, adelantoAprobadoGerenteEn: null }
      : {};
    return await prisma.suspensionLaboral.update({
      where: { id },
      data: { ...campos, ...reiniciaAprobaciones, ...(campos.esAdelantoVacacional ? {} : { adelantoAprobadoJefePor: null, adelantoAprobadoJefeEn: null, adelantoAprobadoGerentePor: null, adelantoAprobadoGerenteEn: null }), actualizadoPor: data.actualizadoPor || null },
      include: incluirSuspension,
    });
  } catch (err) {
    manejarError(err, 'actualizar la suspensión');
  }
};

/**
 * Aprobación de un adelanto de vacaciones: la dan el JEFE y GERENCIA, dos personas distintas. Solo con las dos aprobaciones puede ejecutarse.
 * rol = 'JEFE' | 'GERENTE'; usuarioId = personal que aprueba.
 */
const aprobarAdelanto = async (id, rol, usuarioId) => {
  try {
    if (!usuarioId) throw new ValidationError('No se pudo identificar al usuario que aprueba: su usuario no está asociado a un personal.');
    const existente = await prisma.suspensionLaboral.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('Suspensión no encontrada');
    if (!existente.esAdelantoVacacional) throw new ValidationError('Esta vacación no está marcada como adelanto: no requiere aprobación.');
    if (existente.estado === 'ANULADA') throw new ConflictError('La vacación está anulada: no se puede aprobar.');
    const esJefe = String(rol).toUpperCase() === 'JEFE';
    if (!esJefe && String(rol).toUpperCase() !== 'GERENTE') throw new ValidationError('El rol de aprobación debe ser JEFE o GERENTE.');
    const otro = esJefe ? existente.adelantoAprobadoGerentePor : existente.adelantoAprobadoJefePor;
    if (otro && Number(otro) === Number(usuarioId)) {
      throw new ConflictError('El jefe y gerencia deben ser personas distintas: este adelanto ya lo aprobó el mismo usuario con el otro rol.');
    }
    return await prisma.suspensionLaboral.update({
      where: { id },
      data: esJefe
        ? { adelantoAprobadoJefePor: usuarioId, adelantoAprobadoJefeEn: new Date(), actualizadoPor: usuarioId }
        : { adelantoAprobadoGerentePor: usuarioId, adelantoAprobadoGerenteEn: new Date(), actualizadoPor: usuarioId },
      include: incluirSuspension,
    });
  } catch (err) {
    manejarError(err, 'aprobar el adelanto de vacaciones');
  }
};

/**
 * Guía para registrar una vacación: los periodos del trabajador con sus días libres, el periodo SUGERIDO (el más antiguo con saldo suficiente,
 * para consumir primero lo más viejo) y los avisos: si los días piden un ADELANTO y si algún periodo ya venció sin gozarse (la ley obliga a pagar
 * además la indemnización vacacional).
 */
const periodosDisponibles = async ({ personalId, dias, excluirSuspensionId }) => {
  try {
    personalId = Number(personalId);
    dias = Number(dias || 0);
    // Al editar una vacación, sus propios días no deben restar del saldo que se le muestra
    const excluirId = excluirSuspensionId ? Number(excluirSuspensionId) : null;
    if (!personalId) throw new ValidationError('Indique el trabajador para consultar sus periodos vacacionales.');
    const periodos = await prisma.periodoVacacional.findMany({ where: { personalId, activo: true }, orderBy: { numeroPeriodo: 'asc' } });
    const hoy = indiceDia(new Date());
    const filas = [];
    for (const p of periodos) {
      const { libres } = await saldoLibrePeriodo(p.id, excluirId);
      filas.push({
        id: Number(p.id), numeroPeriodo: p.numeroPeriodo, fechaInicio: p.fechaInicio, fechaFin: p.fechaFin, fechaLimiteGoce: p.fechaLimiteGoce,
        libres: Math.max(0, libres),
        vencido: libres > 0 && Boolean(p.fechaLimiteGoce) && indiceDia(p.fechaLimiteGoce) < hoy,
      });
    }
    const totalLibres = filas.reduce((s, f) => s + f.libres, 0);
    // FIFO: primero el periodo más antiguo que cubra todos los días; si ninguno alcanza, el más antiguo con algo de saldo; si no hay saldo, el último (adelanto)
    const sugerido = (dias > 0 && filas.find((f) => f.libres >= dias)) || filas.find((f) => f.libres > 0) || filas[filas.length - 1] || null;
    return {
      periodos: filas, sugeridoId: sugerido?.id ?? null, totalLibres,
      requiereAdelanto: dias > 0 && sugerido ? dias > sugerido.libres : false,
      periodosVencidos: filas.filter((f) => f.vencido).map((f) => f.numeroPeriodo),
    };
  } catch (err) {
    manejarError(err, 'consultar los periodos disponibles');
  }
};

const cambiarEstadoSuspension = async (id, estado, data = {}) => {
  try {
    const existente = await prisma.suspensionLaboral.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('Suspensión no encontrada');
    if (existente.estado === estado) return await obtenerSuspension(id);
    if (estado === 'ANULADA' && !String(data.motivoAnulacion || '').trim()) {
      throw new ValidationError('Indique el motivo de la anulación.');
    }
    const campos = camposSuspension({ estado, motivoAnulacion: estado === 'ANULADA' ? data.motivoAnulacion : null }, existente);
    await validarSuspension(campos, id);
    return await prisma.suspensionLaboral.update({
      where: { id },
      data: { estado: campos.estado, motivoAnulacion: campos.motivoAnulacion, actualizadoPor: data.actualizadoPor || null },
      include: incluirSuspension,
    });
  } catch (err) {
    manejarError(err, 'cambiar el estado de la suspensión');
  }
};

/**
 * Elimina un periodo vacacional solo si no tiene historia: ninguna vacación (programada, ejecutada ni anulada) lo usa.
 * Sirve para quitar periodos generados con una fecha de ingreso equivocada; luego se regeneran con "Generar periodos".
 */
const eliminarPeriodo = async (id) => {
  try {
    const periodo = await prisma.periodoVacacional.findUnique({ where: { id }, include: { personal: { select: { nombres: true, apellidos: true } } } });
    if (!periodo) throw new NotFoundError('Periodo vacacional no encontrado');
    const usos = await prisma.suspensionLaboral.count({ where: { periodoVacacionalId: id } });
    if (usos > 0) {
      throw new ConflictError(
        `El periodo ${periodo.numeroPeriodo} de ${nombreCompleto(periodo.personal)} tiene ${usos} vacación(es) registrada(s). Elimine o reasigne esas vacaciones primero; un periodo con historia no se elimina.`,
      );
    }
    await prisma.periodoVacacional.delete({ where: { id } });
    return { eliminado: true };
  } catch (err) {
    manejarError(err, 'eliminar el periodo vacacional');
  }
};

const eliminarSuspension = async (id) => {
  try {
    const existente = await prisma.suspensionLaboral.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('Suspensión no encontrada');
    if (existente.estado !== 'PROGRAMADA') {
      throw new ConflictError('Solo se pueden eliminar suspensiones PROGRAMADAS. Si ya se ejecutó, anúlela indicando el motivo para conservar el historial.');
    }
    await verificarSinBoleta(id);
    await prisma.suspensionLaboral.delete({ where: { id } });
    return true;
  } catch (err) {
    manejarError(err, 'eliminar la suspensión');
  }
};

// ════════════════════════════════════════════════════════════
// SALDOS Y REPORTES
// ════════════════════════════════════════════════════════════

const diasBaseMes = async (fecha) => {
  const vigentes = await parametroLegalService.obtenerVigentes(fecha, null);
  const parametro = vigentes.find((p) => p.clave === 'DIAS_BASE_MES');
  return parametro ? Number(parametro.valor) : DIAS_BASE_MES_POR_DEFECTO;
};

/** Remuneración mensual y diaria de cada trabajador según su contrato de planilla vigente (el diario se valora sobre el mes comercial) */
const remuneracionesVigentes = async (personalIds, fecha, divisor) => {
  const contratos = await prisma.contratoPersonal.findMany({
    where: {
      personalId: { in: personalIds },
      activo: true,
      esLocacionServicios: false,
      fechaInicio: { lte: fecha },
      OR: [{ fechaFin: null }, { fechaFin: { gte: fecha } }],
    },
    orderBy: [{ fechaInicio: 'asc' }],
  });
  const mapa = new Map();
  for (const c of contratos) mapa.set(Number(c.personalId), c); // el más reciente queda al final
  const resultado = new Map();
  for (const [id, c] of mapa) {
    const basica = Number(c.remuneracionBasica);
    resultado.set(id, c.esJornal ? { mensual: redondear(basica * divisor), diaria: redondear(basica) } : { mensual: basica, diaria: redondear(basica / divisor) });
  }
  return resultado;
};

/**
 * Situación vacacional de cada trabajador: periodos con sus tramos, días gozados, programados y pendientes, y su valorización.
 * Es la base de todos los reportes (saldos, control vacacional, calendario, proyección).
 */
const calcularSaldos = async (filtros = {}) => {
  try {
    const hoy = new Date();
    const wherePersonal = {};
    if (filtros.empresaId) wherePersonal.empresaId = Number(filtros.empresaId);
    if (filtros.personalId) wherePersonal.id = Number(filtros.personalId);
    if (!(filtros.incluirCesados === true || filtros.incluirCesados === 'true')) wherePersonal.cesado = false;
    // Los cancelatorios (intermitentes) cobran sus vacaciones en cada boleta: no tienen periodos ni saldo que controlar
    wherePersonal.NOT = { tipoContrato: { liquidaBeneficiosEnCadaPago: true } };

    const personales = await prisma.personal.findMany({
      where: wherePersonal,
      select: { id: true, nombres: true, apellidos: true, numeroDocumento: true, fechaIngreso: true, cesado: true, cargoId: true, empresaId: true },
      orderBy: [{ apellidos: 'asc' }, { nombres: 'asc' }],
    });
    const ids = personales.map((p) => Number(p.id));
    if (ids.length === 0) return [];

    const [cargos, periodos, suspensiones, divisor] = await Promise.all([
      prisma.cargosPersonal.findMany({ select: { id: true, descripcion: true } }),
      prisma.periodoVacacional.findMany({ where: { personalId: { in: ids }, activo: true }, orderBy: [{ personalId: 'asc' }, { numeroPeriodo: 'asc' }] }),
      prisma.suspensionLaboral.findMany({
        where: { personalId: { in: ids }, estado: { not: 'ANULADA' } },
        include: { tipoSuspensionLaboral: { select: { id: true, codigoPlame: true, descripcion: true, esDescansoVacacional: true, conGoceRemuneracion: true } } },
        orderBy: { fechaInicio: 'asc' },
      }),
      diasBaseMes(hoy),
    ]);
    const remuneraciones = await remuneracionesVigentes(ids, hoy, divisor);
    const cargoPorId = new Map(cargos.map((c) => [Number(c.id), c.descripcion]));
    // Ingreso de cada trabajador = inicio de su primer contrato de planilla (la ficha solo si no tiene contratos)
    const primerosContratos = ids.length
      ? await prisma.contratoPersonal.groupBy({ by: ['personalId'], where: { personalId: { in: ids }, ...CONTRATO_PLANILLA }, _min: { fechaInicio: true } })
      : [];
    const ingresoPorId = new Map(primerosContratos.map((c) => [Number(c.personalId), c._min.fechaInicio]));

    return personales.map((p) => {
      const id = Number(p.id);
      const rem = remuneraciones.get(id) || { mensual: 0, diaria: 0 };
      const susp = suspensiones.filter((s) => Number(s.personalId) === id);
      const tramosVacaciones = susp.filter((s) => s.tipoSuspensionLaboral.esDescansoVacacional);
      const periodosP = periodos
        .filter((x) => Number(x.personalId) === id)
        .map((x) => {
          const tramos = tramosVacaciones
            .filter((s) => Number(s.periodoVacacionalId) === Number(x.id))
            .map((s) => ({ id: Number(s.id), fechaInicio: s.fechaInicio, fechaFin: s.fechaFin, dias: s.dias, estado: s.estado }));
          const gozados = tramos.filter((t) => t.estado === 'EJECUTADA').reduce((a, t) => a + t.dias, 0);
          const programados = tramos.filter((t) => t.estado === 'PROGRAMADA').reduce((a, t) => a + t.dias, 0);
          const porGozar = x.diasDerecho - x.diasVendidos - gozados; // incluye lo ya programado
          let estado = 'PENDIENTE';
          // EN_CURSO: el año de servicios aún no termina; el derecho se devenga y no cuenta como pendiente ni como costo hasta completarse
          if (indiceDia(hoy) <= indiceDia(x.fechaFin)) estado = 'EN_CURSO';
          else if (porGozar <= 0) estado = 'COMPLETO';
          else if (indiceDia(hoy) > indiceDia(x.fechaLimiteGoce)) estado = 'VENCIDO';
          else if (gozados > 0 || programados > 0) estado = 'PARCIAL';
          return {
            id: Number(x.id),
            numeroPeriodo: x.numeroPeriodo,
            fechaInicio: x.fechaInicio,
            fechaFin: x.fechaFin,
            fechaLimiteGoce: x.fechaLimiteGoce,
            diasDerecho: x.diasDerecho,
            diasVendidos: x.diasVendidos,
            observaciones: x.observaciones,
            activo: x.activo,
            gozados,
            programados,
            pendientes: Math.max(0, porGozar),
            sinProgramar: Math.max(0, porGozar - programados),
            tramos,
            fraccionado: tramos.length > 1,
            estado,
          };
        });
      // Los totales y la situación solo cuentan los periodos ya devengados: el año en curso aún no genera días pendientes
      const devengados = periodosP.filter((x) => x.estado !== 'EN_CURSO');
      const sum = (campo) => devengados.reduce((a, x) => a + x[campo], 0);
      const pendientes = sum('pendientes');
      let situacion = 'SIN_PERIODOS';
      if (periodosP.length > 0) {
        situacion = devengados.length === 0 ? 'EN_CURSO'
          : devengados.some((x) => x.estado === 'VENCIDO') ? 'VENCIDA' : devengados.some((x) => x.estado !== 'COMPLETO') ? 'PENDIENTE' : 'AL_DIA';
      }
      return {
        personalId: id,
        trabajador: nombreCompleto(p),
        numeroDocumento: p.numeroDocumento,
        cargo: p.cargoId ? cargoPorId.get(Number(p.cargoId)) || null : null,
        fechaIngreso: ingresoPorId.get(id) ?? p.fechaIngreso,
        cesado: p.cesado,
        remuneracionMensual: rem.mensual,
        remuneracionDiaria: rem.diaria,
        periodos: periodosP,
        otrasSuspensiones: susp
          .filter((s) => !s.tipoSuspensionLaboral.esDescansoVacacional)
          .map((s) => ({ id: Number(s.id), tipo: s.tipoSuspensionLaboral.descripcion, fechaInicio: s.fechaInicio, fechaFin: s.fechaFin, dias: s.dias, estado: s.estado })),
        totales: {
          derecho: sum('diasDerecho'),
          vendidos: sum('diasVendidos'),
          gozados: sum('gozados'),
          programados: sum('programados'),
          pendientes,
          monetizacionGozada: redondear(sum('gozados') * rem.diaria),
          monetizacionPendiente: redondear(pendientes * rem.diaria),
        },
        situacion,
      };
    });
  } catch (err) {
    manejarError(err, 'calcular los saldos de vacaciones');
  }
};

/** Estadísticas generales: quiénes están al día, con pendientes o vencidos, y cuánto cuesta lo pendiente */
const resumenEstadistico = async (filtros = {}) => {
  const saldos = await calcularSaldos(filtros);
  const cuenta = (situacion) => saldos.filter((s) => s.situacion === situacion).length;
  const periodos = saldos.flatMap((s) => s.periodos);
  const gozadosPeriodos = periodos.filter((p) => p.tramos.some((t) => t.estado === 'EJECUTADA'));
  return {
    trabajadores: saldos.length,
    alDia: cuenta('AL_DIA'),
    conPendientes: cuenta('PENDIENTE'),
    vencidas: cuenta('VENCIDA'),
    sinPeriodos: cuenta('SIN_PERIODOS'),
    diasPendientes: saldos.reduce((a, s) => a + s.totales.pendientes, 0),
    diasProgramados: saldos.reduce((a, s) => a + s.totales.programados, 0),
    costoPendiente: redondear(saldos.reduce((a, s) => a + s.totales.monetizacionPendiente, 0)),
    periodosCompletos: periodos.filter((p) => p.estado === 'COMPLETO').length,
    periodosVencidos: periodos.filter((p) => p.estado === 'VENCIDO').length,
    periodosCompletosEnUnSoloTramo: gozadosPeriodos.filter((p) => p.estado === 'COMPLETO' && p.tramos.length === 1).length,
    periodosFraccionados: periodos.filter((p) => p.fraccionado).length,
    trabajadoresConMasPendientes: [...saldos]
      .sort((a, b) => b.totales.pendientes - a.totales.pendientes)
      .slice(0, 10)
      .map((s) => ({ personalId: s.personalId, trabajador: s.trabajador, pendientes: s.totales.pendientes, situacion: s.situacion })),
  };
};

/** Calendario anual: los tramos de cada trabajador recortados al año, con sus totales y valorización (equivale a la hoja EJECUTADO) */
const calendarioAnual = async (filtros = {}) => {
  const anio = Number(filtros.anio) || new Date().getFullYear();
  const desde = Date.UTC(anio, 0, 1);
  const hasta = Date.UTC(anio, 11, 31);
  const saldos = await calcularSaldos(filtros);
  return {
    anio,
    trabajadores: saldos.map((s) => {
      const vacaciones = s.periodos.flatMap((p) => p.tramos.map((t) => ({ ...t, tipo: 'VACACIONES' })));
      const otras = s.otrasSuspensiones.map((o) => ({ ...o, tipo: o.tipo }));
      const tramos = [...vacaciones, ...otras]
        .map((t) => ({ ...t, diasEnAnio: diasEnRango(t.fechaInicio, t.fechaFin, desde, hasta) }))
        .filter((t) => t.diasEnAnio > 0)
        .sort((a, b) => indiceDia(a.fechaInicio) - indiceDia(b.fechaInicio));
      const gozadosAnio = vacaciones
        .filter((t) => t.estado === 'EJECUTADA')
        .reduce((a, t) => a + diasEnRango(t.fechaInicio, t.fechaFin, desde, hasta), 0);
      const programadosAnio = vacaciones
        .filter((t) => t.estado === 'PROGRAMADA')
        .reduce((a, t) => a + diasEnRango(t.fechaInicio, t.fechaFin, desde, hasta), 0);
      return {
        personalId: s.personalId,
        trabajador: s.trabajador,
        cargo: s.cargo,
        fechaIngreso: s.fechaIngreso,
        remuneracionMensual: s.remuneracionMensual,
        remuneracionDiaria: s.remuneracionDiaria,
        tramos,
        diasGozados: gozadosAnio,
        diasProgramados: programadosAnio,
        monetizacionGozadas: redondear(gozadosAnio * s.remuneracionDiaria),
        diasPendientes: s.totales.pendientes,
        monetizacionPendientes: s.totales.monetizacionPendiente,
      };
    }),
  };
};

/** Proyección a una fecha de corte (equivale a la hoja PROYECCION): pendientes al corte, lo programado después y lo que queda (puede ser negativo) */
const proyeccion = async (filtros = {}) => {
  const corte = filtros.fechaCorte ? aFecha(filtros.fechaCorte, 'La fecha de corte') : new Date();
  const saldos = await calcularSaldos(filtros);
  const idxCorte = indiceDia(corte);
  return {
    fechaCorte: corte,
    trabajadores: saldos.map((s) => {
      const periodosAlCorte = s.periodos.filter((p) => indiceDia(p.fechaFin) <= idxCorte);
      const derecho = periodosAlCorte.reduce((a, p) => a + p.diasDerecho - p.diasVendidos, 0);
      const tramos = periodosAlCorte.flatMap((p) => p.tramos);
      const gozadosAlCorte = tramos.reduce((a, t) => a + diasEnRango(t.fechaInicio, t.fechaFin, 0, corte), 0);
      const programadosDespues = s.periodos
        .flatMap((p) => p.tramos)
        .reduce((a, t) => a + diasEnRango(t.fechaInicio, t.fechaFin, desdeIndice(idxCorte + 1), new Date(Date.UTC(9999, 0, 1))), 0);
      const pendientesAlCorte = Math.max(0, derecho - gozadosAlCorte);
      const pendientesFinales = pendientesAlCorte - programadosDespues;
      return {
        personalId: s.personalId,
        trabajador: s.trabajador,
        cargo: s.cargo,
        fechaIngreso: s.fechaIngreso,
        remuneracionMensual: s.remuneracionMensual,
        remuneracionDiaria: s.remuneracionDiaria,
        pendientesAlCorte,
        programadosDespues,
        pendientesFinales,
        monetizacion: redondear(pendientesFinales * s.remuneracionDiaria),
      };
    }),
  };
};

/** Vacaciones por mes del año: días y cantidad de trabajadores, por estado */
const vacacionesPorMes = async (filtros = {}) => {
  const anio = Number(filtros.anio) || new Date().getFullYear();
  const saldos = await calcularSaldos(filtros);
  const meses = Array.from({ length: 12 }, (_, i) => ({ mes: i + 1, diasEjecutados: 0, diasProgramados: 0, trabajadores: new Set() }));
  for (const s of saldos) {
    for (const t of s.periodos.flatMap((p) => p.tramos)) {
      for (let m = 0; m < 12; m++) {
        const dias = diasEnRango(t.fechaInicio, t.fechaFin, Date.UTC(anio, m, 1), Date.UTC(anio, m + 1, 0));
        if (dias === 0) continue;
        if (t.estado === 'EJECUTADA') meses[m].diasEjecutados += dias;
        else meses[m].diasProgramados += dias;
        meses[m].trabajadores.add(s.personalId);
      }
    }
  }
  return { anio, meses: meses.map((m) => ({ mes: m.mes, diasEjecutados: m.diasEjecutados, diasProgramados: m.diasProgramados, trabajadores: m.trabajadores.size })) };
};

/**
 * Suspensiones que caen dentro de un periodo de planilla, por trabajador (las usa el motor de planilla).
 * Cada elemento trae los días recortados al periodo y los indicadores del tipo.
 */
const suspensionesEnPeriodo = async (db, personalIds, fechaInicio, fechaFin) => {
  const filas = await db.suspensionLaboral.findMany({
    where: {
      personalId: { in: personalIds },
      estado: { not: 'ANULADA' },
      fechaInicio: { lte: new Date(new Date(fechaFin).getTime() + MS_DIA) },
      fechaFin: { gte: new Date(new Date(fechaInicio).getTime() - MS_DIA) },
    },
    include: { tipoSuspensionLaboral: true },
    orderBy: { fechaInicio: 'asc' },
  });
  const porPersonal = new Map();
  for (const s of filas) {
    const dias = diasEnRango(s.fechaInicio, s.fechaFin, fechaInicio, fechaFin);
    if (dias === 0) continue;
    const id = Number(s.personalId);
    if (!porPersonal.has(id)) porPersonal.set(id, []);
    porPersonal.get(id).push({
      suspensionLaboralId: Number(s.id),
      tipoSuspensionLaboralId: Number(s.tipoSuspensionLaboralId),
      tipo: s.tipoSuspensionLaboral,
      fechaInicio: desdeIndice(Math.max(indiceDia(s.fechaInicio), indiceDia(fechaInicio))),
      fechaFin: desdeIndice(Math.min(indiceDia(s.fechaFin), indiceDia(fechaFin))),
      dias,
    });
  }
  return porPersonal;
};

export default {
  listarTipos,
  crearTipo,
  actualizarTipo,
  eliminarTipo,
  generarPeriodos,
  generarPeriodosEmpresa,
  actualizarPeriodo,
  listarSuspensiones,
  obtenerSuspension,
  crearSuspension,
  actualizarSuspension,
  cambiarEstadoSuspension,
  aprobarAdelanto,
  periodosDisponibles,
  eliminarPeriodo,
  eliminarSuspension,
  calcularSaldos,
  resumenEstadistico,
  calendarioAnual,
  proyeccion,
  vacacionesPorMes,
  suspensionesEnPeriodo,
};
