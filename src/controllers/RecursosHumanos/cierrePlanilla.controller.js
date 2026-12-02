import cierrePlanillaService from '../../services/RecursosHumanos/cierrePlanilla.service.js';
import cronogramaVencimientoService from '../../services/RecursosHumanos/cronogramaVencimiento.service.js';
import toJSONBigInt from '../../utils/toJSONBigInt.js';
import { ValidationError } from '../../utils/errors.js';

/**
 * Controlador del cierre mensual de planillas y del cronograma de vencimientos.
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

// ---- Cronograma de vencimientos ----

/** Query: anio, entidadRecaudadoraId */
export async function listarCronograma(req, res, next) {
  try {
    res.json(toJSONBigInt(await cronogramaVencimientoService.listar(req.query)));
  } catch (err) {
    next(err);
  }
}

export async function guardarVencimiento(req, res, next) {
  try {
    res.json(toJSONBigInt(await cronogramaVencimientoService.guardar(req.body, personalDelUsuario(req))));
  } catch (err) {
    next(err);
  }
}

/** Body: anio, filas[{ entidadRecaudadoraId, mes, ultimoDigitoRuc, fechaVencimiento }] */
export async function importarCronograma(req, res, next) {
  try {
    res.json(toJSONBigInt(await cronogramaVencimientoService.importar(req.body, personalDelUsuario(req))));
  } catch (err) {
    next(err);
  }
}

export async function eliminarVencimiento(req, res, next) {
  try {
    res.json(toJSONBigInt(await cronogramaVencimientoService.eliminar(Number(req.params.id))));
  } catch (err) {
    next(err);
  }
}
