import cierrePlanillaService from '../../services/RecursosHumanos/cierrePlanilla.service.js';
import cronogramaVencimientoService from '../../services/RecursosHumanos/cronogramaVencimiento.service.js';
import provisionBeneficioService from '../../services/RecursosHumanos/provisionBeneficio.service.js';
import toJSONBigInt from '../../utils/toJSONBigInt.js';
import { ValidationError } from '../../utils/errors.js';

/**
 * Controlador del cierre mensual de planillas y de los vencimientos tributarios de la empresa.
 *
 * QUIÉN realiza la acción (auditoría) sale SIEMPRE del usuario autenticado (token), nunca del cuerpo de la petición:
 * así creadoPor/actualizadoPor no dependen del formulario. Si el usuario no está asociado a un personal no se hace nada,
 * para no dejar registros sin autor.
 */
const personalDelUsuario = (req) => {
  const personalId = req.user?.personalId ? Number(req.user.personalId) : null;
  if (!personalId) {
    throw new ValidationError('Su usuario no está asociado a un personal: no se puede registrar quién realiza el cambio. Asocie su usuario a un personal antes de continuar.');
  }
  return personalId;
};

const mesDe = (origen) => ({ empresaId: Number(origen.empresaId), anio: Number(origen.anio), mes: Number(origen.mes) });

/** Vista previa del cierre del mes. Query: empresaId, anio, mes */
export async function vistaPrevia(req, res, next) {
  try {
    res.json(toJSONBigInt(await cierrePlanillaService.vistaPrevia(mesDe(req.query))));
  } catch (err) {
    next(err);
  }
}

/** Contabiliza el mes. Body: empresaId, anio, mes */
export async function contabilizar(req, res, next) {
  try {
    const personalId = personalDelUsuario(req);
    res.status(201).json(toJSONBigInt(await cierrePlanillaService.contabilizar(mesDe(req.body), personalId)));
  } catch (err) {
    next(err);
  }
}

/** Revierte un cierre mensual */
export async function revertir(req, res, next) {
  try {
    const personalId = personalDelUsuario(req);
    res.json(toJSONBigInt(await cierrePlanillaService.revertir(Number(req.params.id), personalId)));
  } catch (err) {
    next(err);
  }
}

/** Cierres de una empresa. Query: empresaId */
export async function listar(req, res, next) {
  try {
    res.json(toJSONBigInt(await cierrePlanillaService.listar({ empresaId: Number(req.query.empresaId) })));
  } catch (err) {
    next(err);
  }
}

/** Carga la provisión acumulada de años anteriores como saldo inicial. Body: empresaId, anio, saldos[{ personalId, tipoBeneficio, monto }] */
export async function cargarSaldosIniciales(req, res, next) {
  try {
    const { empresaId, anio, saldos } = req.body;
    res.json(toJSONBigInt(await provisionBeneficioService.cargarSaldosIniciales({ empresaId: Number(empresaId), anio: Number(anio), saldos }, personalDelUsuario(req))));
  } catch (err) {
    next(err);
  }
}

/** Carga como saldo inicial de provisión lo registrado como deuda inicial de CTS y vacaciones. Body: empresaId, anio */
export async function cargarSaldosInicialesDesdeDeudas(req, res, next) {
  try {
    const { empresaId, anio } = req.body;
    res.json(toJSONBigInt(await provisionBeneficioService.cargarSaldosInicialesDesdeDeudas({ empresaId: Number(empresaId), anio: Number(anio) }, personalDelUsuario(req))));
  } catch (err) {
    next(err);
  }
}

/** Provisiones acumuladas y saldos iniciales de una empresa. Query: empresaId, anio */
export async function listarProvisiones(req, res, next) {
  try {
    res.json(toJSONBigInt(await provisionBeneficioService.listar({ empresaId: Number(req.query.empresaId), anio: Number(req.query.anio) })));
  } catch (err) {
    next(err);
  }
}

// ---- Vencimientos tributarios de la empresa ----

/** Query: empresaId, anio. Devuelve los 12 meses del año con su fecha (o null si falta) */
export async function obtenerVencimientos(req, res, next) {
  try {
    res.json(toJSONBigInt(await cronogramaVencimientoService.obtenerAnio({ empresaId: Number(req.query.empresaId), anio: Number(req.query.anio) })));
  } catch (err) {
    next(err);
  }
}

/** Body: empresaId, anio, meses[{ mes, fechaVencimiento (toISOString) | null }] */
export async function guardarVencimientos(req, res, next) {
  try {
    const { empresaId, anio, meses } = req.body;
    res.json(toJSONBigInt(await cronogramaVencimientoService.guardarAnio({ empresaId: Number(empresaId), anio: Number(anio), meses }, personalDelUsuario(req))));
  } catch (err) {
    next(err);
  }
}

/** Body: desdeEmpresaId, haciaEmpresaId, anio */
export async function copiarVencimientos(req, res, next) {
  try {
    const { desdeEmpresaId, haciaEmpresaId, anio } = req.body;
    res.json(toJSONBigInt(await cronogramaVencimientoService.copiarAnio(
      { desdeEmpresaId: Number(desdeEmpresaId), haciaEmpresaId: Number(haciaEmpresaId), anio: Number(anio) }, personalDelUsuario(req)
    )));
  } catch (err) {
    next(err);
  }
}
