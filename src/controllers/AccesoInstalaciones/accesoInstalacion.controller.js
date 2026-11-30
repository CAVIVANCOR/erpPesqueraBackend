import accesoInstalacionService from '../../services/AccesoInstalaciones/accesoInstalacion.service.js';
import importacionRelojcontrolService from '../../services/AccesoInstalaciones/importacionRelojcontrol.service.js';
import toJSONBigInt from '../../utils/toJSONBigInt.js';

/**
 * Importa (o simula) las marcaciones de Relojcontrol de un rango de fechas como accesos del personal.
 * Body: { desde, hasta, simular }
 */
export async function importarRelojcontrol(req, res, next) {
  try {
    const { desde, hasta, simular } = req.body;
    res.json(toJSONBigInt(await importacionRelojcontrolService.importar({ desde, hasta, simular: Boolean(simular) })));
  } catch (err) {
    next(err);
  }
}

/**
 * Controlador para AccesoInstalacion
 * Documentado en español.
 */
export async function listar(req, res, next) {
  try {
    const accesos = await accesoInstalacionService.listar();
    res.json(toJSONBigInt(accesos));
  } catch (err) {
    next(err);
  }
}

export async function obtenerPorId(req, res, next) {
  try {
    const id = Number(req.params.id);
    const acceso = await accesoInstalacionService.obtenerPorId(id);
    res.json(toJSONBigInt(acceso));
  } catch (err) {
    next(err);
  }
}

export async function crear(req, res, next) {
  try {
    const nuevo = await accesoInstalacionService.crear(req.body);
    res.status(201).json(toJSONBigInt(nuevo));
  } catch (err) {
    next(err);
  }
}

export async function actualizar(req, res, next) {
  try {
    const id = Number(req.params.id);
    const actualizado = await accesoInstalacionService.actualizar(id, req.body);
    res.json(toJSONBigInt(actualizado));
  } catch (err) {
    next(err);
  }
}

export async function eliminar(req, res, next) {
  try {
    const id = Number(req.params.id);
    await accesoInstalacionService.eliminar(id);
    res.status(200).json(toJSONBigInt({ eliminado: true, id }));
  } catch (err) {
    next(err);
  }
}

/**
 * Busca una persona por número de documento en registros de AccesoInstalacion.
 * Endpoint: GET /api/acceso-instalacion/buscar-persona/:numeroDocumento
 */
export async function buscarPersonaPorDocumento(req, res, next) {
  try {
    const { numeroDocumento } = req.params;
    const persona = await accesoInstalacionService.buscarPersonaPorDocumento(numeroDocumento);
    
    if (!persona) {
      return res.status(404).json({ 
        encontrada: false, 
        mensaje: 'No se encontró ninguna persona con ese número de documento' 
      });
    }
    
    res.json(toJSONBigInt(persona));
  } catch (err) {
    next(err);
  }
}

/**
 * Busca datos de vehículo por número de placa en registros de AccesoInstalacion.
 * Endpoint: GET /api/acceso-instalacion/buscar-vehiculo/:numeroPlaca
 */
export async function buscarVehiculoPorPlaca(req, res, next) {
  try {
    const { numeroPlaca } = req.params;
    const vehiculo = await accesoInstalacionService.buscarVehiculoPorPlaca(numeroPlaca);
    
    if (!vehiculo) {
      return res.status(404).json({ 
        encontrado: false, 
        mensaje: 'No se encontró ningún vehículo con esa placa o no tiene datos completos' 
      });
    }
    
    res.json(toJSONBigInt(vehiculo));
  } catch (err) {
    next(err);
  }
}

/**
 * Procesa la salida definitiva de un acceso a instalación
 * Actualiza fechaHoraSalidaDefinitiva y marca accesoSellado como true
 * Endpoint: PUT /api/acceso-instalacion/:id/salida-definitiva
 */
export async function procesarSalidaDefinitiva(req, res, next) {
  try {
    const id = Number(req.params.id);
    // fechaHora es opcional: RRHH la indica al completar una jornada importada del reloj; sin ella se usa la hora actual (portería).
    const accesoActualizado = await accesoInstalacionService.procesarSalidaDefinitiva(id, req.body?.fechaHora || null);
    res.json(toJSONBigInt(accesoActualizado));
  } catch (err) {
    next(err);
  }
}

/**
 * Busca persona por DNI en múltiples fuentes (cascada optimizada).
 * Prioridad: Personal → Histórico → RENIEC
 * Endpoint: GET /api/acceso-instalacion/buscar-dni/:dni
 */
export async function buscarPersonaPorDNI(req, res, next) {
  try {
    const { dni } = req.params;
    const resultado = await accesoInstalacionService.buscarPersonaPorDNI(dni);
    
    if (!resultado.encontrado) {
      return res.status(404).json(resultado);
    }
    
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
}
