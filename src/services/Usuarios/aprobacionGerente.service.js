import prisma from '../../config/prismaClient.js';
import bcrypt from 'bcrypt';
import { NotFoundError, ValidationError } from '../../utils/errors.js';

/**
 * APROBACIÓN CON CLAVE DEL GERENTE GENERAL.
 *
 * Las aprobaciones de gerencia (planillas, préstamos al personal) se firman con la clave del Gerente General de la empresa: el Personal
 * registrado como Representante Legal en la ficha de la empresa (Empresa.representantelegalId). La clave se valida SIEMPRE en el servidor
 * (la pantalla solo la pide): quien aprueba queda registrado como ese gerente, aunque la sesión sea de otra persona.
 */

const MAX_INTENTOS = 5;
const BLOQUEO_MS = 5 * 60 * 1000;
// Intentos fallidos por empresa (en memoria): frena la adivinanza de la clave desde una sesión abierta
const intentos = new Map();

const nombreDe = (personal) => `${personal.nombres} ${personal.apellidos}`.replace(/\s+/g, ' ').trim();

/** Gerente General de la empresa (datos para mostrar en el diálogo; nunca devuelve la clave). */
const obtenerGerente = async (empresaId) => {
  const empresa = await prisma.empresa.findUnique({ where: { id: BigInt(empresaId) }, select: { id: true, razonSocial: true, representantelegalId: true } });
  if (!empresa) throw new NotFoundError('La empresa no existe.');
  if (!empresa.representantelegalId) {
    throw new ValidationError(`La empresa ${empresa.razonSocial} no tiene Gerente General (Representante Legal) registrado en su ficha. Regístrelo en Empresas para poder aprobar.`);
  }
  const personal = await prisma.personal.findUnique({
    where: { id: empresa.representantelegalId },
    select: { id: true, nombres: true, apellidos: true, urlFotoPersona: true, tipoDocumentoId: true, numeroDocumento: true, usuario: { select: { id: true, passwordHash: true, activo: true } } },
  });
  if (!personal) throw new NotFoundError('El Representante Legal registrado en la ficha de la empresa ya no existe en Personal.');

  // Una misma persona puede tener una ficha de Personal por empresa, pero un solo usuario de acceso (el de la empresa donde más trabaja).
  // Si la ficha del Representante Legal no tiene usuario, se usa el de su otra ficha: misma persona = mismo tipo y número de documento.
  if (!personal.usuario && personal.numeroDocumento) {
    const otraFicha = await prisma.personal.findFirst({
      where: {
        id: { not: personal.id },
        numeroDocumento: personal.numeroDocumento,
        ...(personal.tipoDocumentoId ? { tipoDocumentoId: personal.tipoDocumentoId } : {}),
        usuario: { is: { activo: true } },
      },
      select: { usuario: { select: { id: true, passwordHash: true, activo: true } } },
    });
    if (otraFicha?.usuario) personal.usuario = otraFicha.usuario;
  }
  return { empresa, personal };
};

const infoGerente = async (empresaId) => {
  const { personal } = await obtenerGerente(empresaId);
  return { personalId: personal.id, nombre: nombreDe(personal), urlFotoPersona: personal.urlFotoPersona, tieneUsuario: Boolean(personal.usuario) };
};

/** Valida la clave del Gerente General. Devuelve { personalId, nombre } (quien queda como aprobador) o lanza un error específico. */
const verificarClave = async (empresaId, clave) => {
  if (!clave || !String(clave).trim()) throw new ValidationError('Ingrese la clave del Gerente General para aprobar.');
  const llave = String(empresaId);
  const registro = intentos.get(llave);
  if (registro?.bloqueadoHasta && registro.bloqueadoHasta > Date.now()) {
    const minutos = Math.ceil((registro.bloqueadoHasta - Date.now()) / 60000);
    throw new ValidationError(`Demasiados intentos fallidos con la clave del Gerente General. Espere ${minutos} minuto(s) e intente nuevamente.`);
  }

  const { personal } = await obtenerGerente(empresaId);
  if (!personal.usuario) {
    throw new ValidationError(`El Gerente General ${nombreDe(personal)} no tiene usuario de acceso al sistema, por lo que no puede firmar. Créele un usuario en Usuarios.`);
  }
  const correcta = await bcrypt.compare(String(clave), personal.usuario.passwordHash);
  if (!correcta) {
    const fallos = (registro?.fallos || 0) + 1;
    intentos.set(llave, fallos >= MAX_INTENTOS ? { fallos: 0, bloqueadoHasta: Date.now() + BLOQUEO_MS } : { fallos });
    const restantes = Math.max(0, MAX_INTENTOS - fallos);
    throw new ValidationError(`La clave no corresponde al Gerente General ${nombreDe(personal)}. ${restantes > 0 ? `Intentos restantes: ${restantes}.` : `Se bloqueó la aprobación por ${BLOQUEO_MS / 60000} minutos.`}`);
  }
  intentos.delete(llave);
  return { personalId: Number(personal.id), nombre: nombreDe(personal) };
};

export default { infoGerente, verificarClave };
