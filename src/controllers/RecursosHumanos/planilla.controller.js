import planillaService from '../../services/RecursosHumanos/planilla.service.js';
import planillaMarcacionesService from '../../services/RecursosHumanos/planillaMarcaciones.service.js';
import diasLaboradosService from '../../services/RecursosHumanos/diasLaborados.service.js';
import tardanzasService from '../../services/RecursosHumanos/tardanzas.service.js';
import turnoAdicionalService from '../../services/RecursosHumanos/turnoAdicional.service.js';

/** Trabajadores hábiles del periodo con sus días laborados. Query: empresaId, fechaInicio, fechaFin, periodicidadDias */
export async function diasLaborados(req, res, next) {
  try {
    res.json(toJSONBigInt(await diasLaboradosService.listar(req.query)));
  } catch (err) {
    next(err);
  }
}

/** Agrega o quita jornadas manuales de un trabajador. Body: personalId, fechaInicio, fechaFin, agregar, quitar, horaEntrada, horaSalida, usuarioId */
export async function guardarDiasLaborados(req, res, next) {
  try {
    res.json(toJSONBigInt(await diasLaboradosService.guardar(req.body)));
  } catch (err) {
    next(err);
  }
}
import toJSONBigInt from '../../utils/toJSONBigInt.js';

/** Reporte de tardanzas (historial de puntualidad). Query: empresaId, desde, hasta (yyyy-MM-dd), personalId (opcional) */
export async function reporteTardanzas(req, res, next) {
  try {
    const { empresaId, desde, hasta, personalId } = req.query;
    res.json(toJSONBigInt(await tardanzasService.reporte({ empresaId: Number(empresaId), desde, hasta, personalId: personalId ? Number(personalId) : undefined })));
  } catch (err) {
    next(err);
  }
}

/** Marcaciones de los trabajadores de la planilla dentro de su periodo (solo lectura) */
export async function marcaciones(req, res, next) {
  try {
    res.json(toJSONBigInt(await planillaMarcacionesService.obtener(Number(req.params.id))));
  } catch (err) {
    next(err);
  }
}

// El personal que ejecuta la acción sale del usuario autenticado (token), para que la auditoría no dependa del formulario;
// solo si el token no lo trae se acepta el usuarioId del cuerpo (Personal.id), como antes.
const usuarioDe = (req) => (req.user?.personalId ? Number(req.user.personalId) : req.body?.usuarioId ? Number(req.body.usuarioId) : null);

export async function listar(req, res, next) {
  try {
    res.json(toJSONBigInt(await planillaService.listar(req.query)));
  } catch (err) {
    next(err);
  }
}

export async function boletaMensual(req, res, next) {
  try {
    res.json(toJSONBigInt(await planillaService.boletaMensual(req.query)));
  } catch (err) {
    next(err);
  }
}

export async function obtenerPorId(req, res, next) {
  try {
    res.json(toJSONBigInt(await planillaService.obtenerPorId(Number(req.params.id))));
  } catch (err) {
    next(err);
  }
}

export async function generar(req, res, next) {
  try {
    res.status(201).json(toJSONBigInt(await planillaService.generar({ ...req.body, creadoPor: usuarioDe(req) })));
  } catch (err) {
    next(err);
  }
}

/** Planilla de liquidación de un trabajador cesado. Body: empresaId, personalId, fechaPago (opcional) */
export async function generarLiquidacion(req, res, next) {
  try {
    res.status(201).json(toJSONBigInt(await planillaService.generarLiquidacion({ ...req.body, creadoPor: usuarioDe(req) })));
  } catch (err) {
    next(err);
  }
}

export async function regenerar(req, res, next) {
  try {
    res.json(toJSONBigInt(await planillaService.regenerar(Number(req.params.id), usuarioDe(req))));
  } catch (err) {
    next(err);
  }
}

export async function cargarAjustes(req, res, next) {
  try {
    res.status(201).json(toJSONBigInt(await planillaService.cargarAjustes(Number(req.params.id), { ...req.body, corregidoPor: usuarioDe(req) })));
  } catch (err) {
    next(err);
  }
}

export async function corregirConcepto(req, res, next) {
  try {
    res.json(toJSONBigInt(await planillaService.corregirConcepto(Number(req.params.conceptoId), { ...req.body, corregidoPor: usuarioDe(req) })));
  } catch (err) {
    next(err);
  }
}

export async function aprobarJefePersonal(req, res, next) {
  try {
    res.json(toJSONBigInt(await planillaService.aprobarJefePersonal(Number(req.params.id), usuarioDe(req))));
  } catch (err) {
    next(err);
  }
}

export async function aprobarGerencia(req, res, next) {
  try {
    res.json(toJSONBigInt(await planillaService.aprobarGerencia(Number(req.params.id), usuarioDe(req), req.body?.claveGerente)));
  } catch (err) {
    next(err);
  }
}

export async function revertirAprobacionGerencia(req, res, next) {
  try {
    res.json(toJSONBigInt(await planillaService.revertirAprobacionGerencia(Number(req.params.id), usuarioDe(req))));
  } catch (err) {
    next(err);
  }
}

export async function obtenerDatosAfpnet(req, res, next) {
  try {
    const { empresaId, anio, mes } = req.query;
    res.json(toJSONBigInt(await planillaService.obtenerDatosAfpnet(empresaId, anio, mes)));
  } catch (err) {
    next(err);
  }
}

export async function obtenerDatosPlame(req, res, next) {
  try {
    const { empresaId, anio, mes } = req.query;
    res.json(toJSONBigInt(await planillaService.obtenerDatosPlame(empresaId, anio, mes)));
  } catch (err) {
    next(err);
  }
}

export async function reabrir(req, res, next) {
  try {
    res.json(toJSONBigInt(await planillaService.reabrir(Number(req.params.id), usuarioDe(req))));
  } catch (err) {
    next(err);
  }
}

export async function eliminar(req, res, next) {
  try {
    const id = Number(req.params.id);
    await planillaService.eliminar(id);
    res.status(200).json(toJSONBigInt({ eliminado: true, id }));
  } catch (err) {
    next(err);
  }
}

/** Agrega o quita turnos adicionales (doble turno) de un trabajador. Body: personalId, fechaInicio, fechaFin, agregar, quitar, observaciones, usuarioId */
export async function guardarTurnosAdicionales(req, res, next) {
  try {
    res.json(toJSONBigInt(await turnoAdicionalService.guardar(req.body)));
  } catch (err) {
    next(err);
  }
}
