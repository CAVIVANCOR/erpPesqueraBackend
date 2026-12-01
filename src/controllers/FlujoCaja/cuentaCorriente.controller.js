import cuentaCorrienteService from '../../services/FlujoCaja/cuentaCorriente.service.js';
import toJSONBigInt from '../../utils/toJSONBigInt.js';
import { ForbiddenError, ValidationError } from '../../utils/errors.js';

const listar = async (req, res, next) => {
  try {
    const cuentas = await cuentaCorrienteService.listar();
    res.json(toJSONBigInt(cuentas));
  } catch (err) {
    next(err);
  }
};

const obtenerPorId = async (req, res, next) => {
  try {
    const cuenta = await cuentaCorrienteService.obtenerPorId(Number(req.params.id));
    res.json(toJSONBigInt(cuenta));
  } catch (err) {
    next(err);
  }
};

/**
 * Quién crea o modifica sale SIEMPRE del usuario autenticado (token), nunca de lo que envíe el navegador: así la auditoría no depende
 * del formulario. Si el usuario no está asociado a un personal no se guarda nada, para no dejar la auditoría vacía.
 */
const personalDelUsuario = (req) => {
  const personalId = req.user?.personalId ? Number(req.user.personalId) : null;
  if (!personalId) {
    throw new ValidationError('Su usuario no está asociado a un personal: no se puede registrar quién realiza el cambio. Asocie su usuario a un personal antes de continuar.');
  }
  return personalId;
};

// Quita del cuerpo los datos de auditoría que pudiera enviar el cliente
const sinAuditoria = ({ creadoPorId, actualizadoPorId, creadoEn, actualizadoEn, ...resto }) => resto;

const crear = async (req, res, next) => {
  try {
    const personalId = personalDelUsuario(req);
    const nueva = await cuentaCorrienteService.crear({ ...sinAuditoria(req.body), creadoPorId: personalId, actualizadoPorId: personalId });
    res.status(201).json(toJSONBigInt(nueva));
  } catch (err) {
    next(err);
  }
};

const actualizar = async (req, res, next) => {
  try {
    const personalId = personalDelUsuario(req);
    const actualizada = await cuentaCorrienteService.actualizar(Number(req.params.id), { ...sinAuditoria(req.body), actualizadoPorId: personalId });
    res.json(toJSONBigInt(actualizada));
  } catch (err) {
    next(err);
  }
};

/** Corrige los datos de auditoría de la cuenta: solo superusuario */
const corregirAuditoria = async (req, res, next) => {
  try {
    if (!req.acceso?.esSuperUsuario) {
      throw new ForbiddenError('Solo un superusuario puede corregir los datos de auditoría');
    }
    const corregida = await cuentaCorrienteService.corregirAuditoria(Number(req.params.id), req.body);
    res.json(toJSONBigInt(corregida));
  } catch (err) {
    next(err);
  }
};

const referencias = async (req, res, next) => {
  try {
    const resultado = await cuentaCorrienteService.obtenerReferencias(Number(req.params.id));
    res.json(toJSONBigInt(resultado));
  } catch (err) {
    next(err);
  }
};

const eliminar = async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    await cuentaCorrienteService.eliminar(id);
    res.status(200).json(toJSONBigInt({ eliminado: true, id }));
  } catch (err) {
    next(err);
  }
};

export default {
  listar,
  obtenerPorId,
  crear,
  actualizar,
  corregirAuditoria,
  eliminar,
  referencias
};
