import prisma from '../../config/prismaClient.js';
import { NotFoundError, DatabaseError, ValidationError, ConflictError } from '../../utils/errors.js';

/**
 * Servicio CRUD para TipoDeudaPersonal
 * Gestiona el catálogo de tipos de deuda con personal (Sueldos, Comisiones, CTS, etc.)
 * Documentado en español.
 */

async function validarTipoDeudaPersonal(data) {
  if (data.nombre && data.nombre.trim().length === 0) {
    throw new ValidationError('El nombre no puede estar vacío.');
  }

  if (data.nombre && data.nombre.length > 100) {
    throw new ValidationError('El nombre no puede exceder 100 caracteres.');
  }

  if (data.cuentaContableId) {
    const cuenta = await prisma.planCuentasContable.findUnique({ where: { id: data.cuentaContableId } });
    if (!cuenta) throw new ValidationError('La cuenta contable referenciada no existe.');
  }

  if (data.cuentaProvisionId) {
    const cuenta = await prisma.planCuentasContable.findUnique({ where: { id: data.cuentaProvisionId } });
    if (!cuenta) throw new ValidationError('La cuenta contable de provisión referenciada no existe.');
  }
}

const listar = async () => {
  try {
    return await prisma.tipoDeudaPersonal.findMany({
      include: {
        categoria: true,
        cuentaContable: true,
        cuentaProvision: true
      },
      orderBy: { nombre: 'asc' }
    });
  } catch (err) {
    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos', err.message);
    }
    throw err;
  }
};

const listarActivos = async () => {
  try {
    return await prisma.tipoDeudaPersonal.findMany({
      where: { activo: true },
      include: {
        categoria: true,
        cuentaContable: true,
        cuentaProvision: true
      },
      orderBy: { nombre: 'asc' }
    });
  } catch (err) {
    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos', err.message);
    }
    throw err;
  }
};

const obtenerPorId = async (id) => {
  try {
    const tipo = await prisma.tipoDeudaPersonal.findUnique({
      where: { id },
      include: {
        categoria: true,
        cuentaContable: true,
        cuentaProvision: true,
        deudas: {
          include: {
            personal: true,
            empresa: true,
            estado: true
          },
          take: 10,
          orderBy: { fecha: 'desc' }
        }
      }
    });
    if (!tipo) throw new NotFoundError('Tipo de deuda personal no encontrado');
    return tipo;
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos', err.message);
    }
    throw err;
  }
};

// Beneficio social que respalda el tipo de deuda (lo usan los saldos iniciales de provisión y las liquidaciones de planilla)
const BENEFICIOS_PROVISION = ['CTS', 'VACACIONES', 'GRATIFICACION', 'BONIFICACION'];
const validarTipoBeneficioProvision = (valor) => {
  if (valor && !BENEFICIOS_PROVISION.includes(valor)) {
    throw new ValidationError(`El beneficio de provisión "${valor}" no es válido. Use uno de: ${BENEFICIOS_PROVISION.join(', ')}, o déjelo vacío.`);
  }
};

const crear = async (data) => {
  try {
    if (!data.nombre) {
      throw new ValidationError('El nombre es obligatorio.');
    }

    // Convertir 0 a null para cuenta contable ANTES de validar (0 significa "limpiar campo")
    let cuentaContableId = data.cuentaContableId;
    if (cuentaContableId === 0) {
      cuentaContableId = null;
    } else if (cuentaContableId) {
      cuentaContableId = Number(cuentaContableId);
    } else {
      cuentaContableId = null;
    }

    // Misma regla para la cuenta de provisión: 0 o vacío significa "sin cuenta"
    const cuentaProvisionId = data.cuentaProvisionId ? Number(data.cuentaProvisionId) : null;

    const tipoData = {
      nombre: data.nombre,
      descripcion: data.descripcion || null,
      categoriaId: data.categoriaId ? Number(data.categoriaId) : null,
      cuentaContableId: cuentaContableId,
      cuentaProvisionId: cuentaProvisionId,
      periodicidad: data.periodicidad || null,
      tipoBeneficioProvision: data.tipoBeneficioProvision || null,
      activo: data.activo !== undefined ? data.activo : true,
      creadoPor: data.creadoPor || null
    };
    validarTipoBeneficioProvision(tipoData.tipoBeneficioProvision);
    
    await validarTipoDeudaPersonal(tipoData);
    
    return await prisma.tipoDeudaPersonal.create({ data: tipoData });
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos', err.message);
    }
    throw err;
  }
};

const actualizar = async (id, data) => {
  try {
    const existente = await prisma.tipoDeudaPersonal.findUnique({ where: { id } });
    if (!existente) throw new NotFoundError('Tipo de deuda personal no encontrado');

    // Convertir 0 a null para cuenta contable ANTES de validar (0 significa "limpiar campo")
    const tipoData = { ...data };
    if (tipoData.cuentaContableId === 0) {
      tipoData.cuentaContableId = null;
    }
    if (tipoData.cuentaProvisionId === 0) {
      tipoData.cuentaProvisionId = null;
    }
    if ('tipoBeneficioProvision' in tipoData) {
      tipoData.tipoBeneficioProvision = tipoData.tipoBeneficioProvision || null;
      validarTipoBeneficioProvision(tipoData.tipoBeneficioProvision);
    }
    
    tipoData.actualizadoPor = data.actualizadoPor || null;

    await validarTipoDeudaPersonal(tipoData);

    return await prisma.tipoDeudaPersonal.update({
      where: { id },
      data: tipoData
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos', err.message);
    }
    throw err;
  }
};

const eliminar = async (id) => {
  try {
    const existente = await prisma.tipoDeudaPersonal.findUnique({
      where: { id },
      include: { deudas: true }
    });

    if (!existente) throw new NotFoundError('Tipo de deuda personal no encontrado');

    if (existente.deudas && existente.deudas.length > 0) {
      throw new ConflictError('No se puede eliminar el tipo porque tiene deudas asociadas.');
    }

    await prisma.tipoDeudaPersonal.delete({ where: { id } });
    return true;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ConflictError) throw err;
    if (err.code && err.code.startsWith('P')) {
      throw new DatabaseError('Error de base de datos', err.message);
    }
    throw err;
  }
};

export default {
  listar,
  listarActivos,
  obtenerPorId,
  crear,
  actualizar,
  eliminar
};