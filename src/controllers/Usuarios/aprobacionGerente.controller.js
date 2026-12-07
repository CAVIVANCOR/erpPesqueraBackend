import aprobacionGerenteService from '../../services/Usuarios/aprobacionGerente.service.js';
import toJSONBigInt from '../../utils/toJSONBigInt.js';

/** Datos del Gerente General de la empresa (nombre y foto) para el diálogo de aprobación. */
export async function obtenerGerenteEmpresa(req, res, next) {
  try {
    res.json(toJSONBigInt(await aprobacionGerenteService.infoGerente(Number(req.params.empresaId))));
  } catch (err) {
    next(err);
  }
}
