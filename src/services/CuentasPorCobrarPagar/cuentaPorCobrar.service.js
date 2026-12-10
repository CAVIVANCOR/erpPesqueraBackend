import prisma from "../../config/prismaClient.js";
import {
  NotFoundError,
  DatabaseError,
  ValidationError,
  ConflictError,
} from "../../utils/errors.js";

/**
 * Servicio CRUD para CuentaPorCobrar
 * Gestiona las cuentas por cobrar a clientes.
 * Documentado en español.
 */

async function validarCuentaPorCobrar(data) {
  if (data.empresaId) {
    const empresa = await prisma.empresa.findUnique({
      where: { id: data.empresaId },
    });
    if (!empresa)
      throw new ValidationError("La empresa referenciada no existe.");
  }

  if (data.clienteId) {
    const cliente = await prisma.entidadComercial.findUnique({
      where: { id: data.clienteId },
    });
    if (!cliente)
      throw new ValidationError("El cliente referenciado no existe.");
  }

  if (data.comprobanteElectronicoId) {
    const comprobante = await prisma.comprobanteElectronico.findUnique({
      where: { id: data.comprobanteElectronicoId },
    });
    if (!comprobante)
      throw new ValidationError(
        "El comprobante electrónico referenciado no existe.",
      );
  }

  if (data.monedaId) {
    const moneda = await prisma.moneda.findUnique({
      where: { id: data.monedaId },
    });
    if (!moneda) throw new ValidationError("La moneda referenciada no existe.");
  }

  if (data.estadoId) {
    const estado = await prisma.estadoMultiFuncion.findUnique({
      where: { id: data.estadoId },
    });
    if (!estado) throw new ValidationError("El estado referenciado no existe.");
  }

  if (data.montoTotal !== undefined && data.montoTotal < 0) {
    throw new ValidationError("El monto total no puede ser negativo.");
  }

  if (data.montoPagado !== undefined && data.montoPagado < 0) {
    throw new ValidationError("El monto pagado no puede ser negativo.");
  }

  if (
    data.montoPagado !== undefined &&
    data.montoTotal !== undefined &&
    data.montoPagado > data.montoTotal
  ) {
    throw new ValidationError(
      "El monto pagado no puede ser mayor al monto total.",
    );
  }

  if (
    data.montoDetraccionTotal !== undefined &&
    data.montoDetraccionTotal < 0
  ) {
    throw new ValidationError(
      "El monto total de detracción no puede ser negativo.",
    );
  }

  if (data.montoRetencionTotal !== undefined && data.montoRetencionTotal < 0) {
    throw new ValidationError(
      "El monto total de retención no puede ser negativo.",
    );
  }

  if (
    data.montoPercepcionTotal !== undefined &&
    data.montoPercepcionTotal < 0
  ) {
    throw new ValidationError(
      "El monto total de percepción no puede ser negativo.",
    );
  }

  if (
    data.porcentajeDetraccion !== undefined &&
    (data.porcentajeDetraccion < 0 || data.porcentajeDetraccion > 100)
  ) {
    throw new ValidationError(
      "El porcentaje de detracción debe estar entre 0 y 100.",
    );
  }

  if (
    data.porcentajePercepcion !== undefined &&
    (data.porcentajePercepcion < 0 || data.porcentajePercepcion > 100)
  ) {
    throw new ValidationError(
      "El porcentaje de percepción debe estar entre 0 y 100.",
    );
  }

  if (
    data.porcentajeRetencion !== undefined &&
    (data.porcentajeRetencion < 0 || data.porcentajeRetencion > 100)
  ) {
    throw new ValidationError(
      "El porcentaje de retención debe estar entre 0 y 100.",
    );
  }
}

/**
 * Calcula el estado automático de una Cuenta por Cobrar
 * Estados automáticos: 100, 101, 102, 103
 * Estados manuales (se respetan): 104 (ANULADO), 105 (CANJEADO)
 */
export const calcularEstadoCxC = (
  montoTotal,
  montoPagado,
  saldoPendiente,
  fechaVencimiento,
  estadoActual = null,
) => {
  // Si el estado actual es ANULADO (104) o CANJEADO (105), NO recalcular
  if (
    estadoActual &&
    (Number(estadoActual) === 104 || Number(estadoActual) === 105)
  ) {
    return estadoActual;
  }

  const total = Number(montoTotal || 0);
  const pagado = Number(montoPagado || 0);
  const saldo = Number(saldoPendiente || 0);
  const hoy = new Date();
  const vencimiento = fechaVencimiento ? new Date(fechaVencimiento) : null;

  // 103 - VENCIDO: Ya pasó la fecha de vencimiento y aún hay saldo pendiente
  if (vencimiento && vencimiento < hoy && saldo > 0) {
    return BigInt(103);
  }

  // 102 - PAGADO: Saldo pendiente es 0 y se pagó al menos el total
  if (saldo === 0 && pagado >= total) {
    return BigInt(102);
  }

  // 101 - PAGO PARCIAL: Hay al menos un pago pero aún queda saldo
  if (pagado > 0 && saldo > 0) {
    return BigInt(101);
  }

  // 100 - PENDIENTE DE PAGO: No hay ningún pago (estado por defecto)
  return BigInt(100);
};

/**
 * Etiqueta del documento de una CxC a partir de su pre-factura: "{tipo documento final} - {número final}".
 * Es el mismo formato con el que se genera la CxC (preFactura.service.js), para que ambas coincidan.
 */
export const etiquetaDocumentoCxC = (preFactura) =>
  `${preFactura?.tipoDocumentoFinal?.codigo || ""} - ${preFactura?.numeroDocumentoFinal || ""}`;

const listar = async () => {
  try {
    const cuentas = await prisma.cuentaPorCobrar.findMany({
      include: {
        empresa: true,
        cliente: true,
        comprobanteElectronico: true,
        moneda: true,
        estado: true,
        pagos: true,
        periodoContable: true,
        preFactura: {
          include: {
            tipoDocumento: true,
            tipoDocumentoFinal: { select: { codigo: true } },
          },
        },
      },
      orderBy: { fechaEmision: "desc" },
    });
    // La pre-factura es la fuente de verdad: si su número final cambió después de generar la CxC, se muestra el vigente
    return cuentas.map((c) =>
      c.preFactura?.numeroDocumentoFinal ? { ...c, numeroPreFactura: etiquetaDocumentoCxC(c.preFactura) } : c,
    );
  } catch (err) {
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

const obtenerPorId = async (id) => {
  try {
    const cuenta = await prisma.cuentaPorCobrar.findUnique({
      where: { id },
      include: {
        empresa: true,
        cliente: true,
        comprobanteElectronico: true,
        moneda: true,
        estado: true,
        periodoContable: true,
        preFactura: {
          include: {
            tipoDocumento: true,
            tipoProducto: true,
            tipoDocumentoFinal: { select: { codigo: true } },
            // ✅ AGREGAR: Incluir registros de impuestos tributarios
            detraccion: {
              include: {
                tipoDetraccion: true,
                tipoDocumento: true,
                moneda: true,
                estadoPago: true,
                cuentaBNSunatPropia: {
                  include: {
                    banco: true,
                    moneda: true,
                  },
                },
                periodoContable: true,
              },
            },
            retencion: {
              include: {
                tipoRetencion: true,
                tipoDocumento: true,
                moneda: true,
                estadoPago: true,
                periodoContable: true,
              },
            },
            percepcion: {
              include: {
                tipoPercepcion: true,
                tipoDocumento: true,
                moneda: true,
                estadoPago: true,
                periodoContable: true,
              },
            },
          },
        },
        pagos: {
          include: {
            medioPago: true,
            monedaPago: true,
            monedaDeuda: true,
            banco: true,
            cuentaBancaria: {
              include: {
                banco: true,
                moneda: true
              }
            }
          },
          orderBy: { fechaPago: "desc" },
        },
      },
    });
    
    if (!cuenta) throw new NotFoundError("Cuenta por cobrar no encontrada");
    // La pre-factura es la fuente de verdad del documento: se muestra su número vigente
    if (cuenta.preFactura?.numeroDocumentoFinal) cuenta.numeroPreFactura = etiquetaDocumentoCxC(cuenta.preFactura);
    // Cargar datos del personal que creó/actualizó los impuestos
    if (cuenta.preFactura?.detraccion?.creadoPor) {
      const personalCreador = await prisma.personal.findUnique({
        where: { id: cuenta.preFactura.detraccion.creadoPor },
        select: { id: true, nombres: true, apellidos: true }
      });
      if (personalCreador) {
        cuenta.preFactura.detraccion.personalCreador = personalCreador;
      }
    }

    if (cuenta.preFactura?.retencion?.creadoPor) {
      const personalCreador = await prisma.personal.findUnique({
        where: { id: cuenta.preFactura.retencion.creadoPor },
        select: { id: true, nombres: true, apellidos: true }
      });
      if (personalCreador) {
        cuenta.preFactura.retencion.personalCreador = personalCreador;
      }
    }

    if (cuenta.preFactura?.percepcion?.creadoPor) {
      const personalCreador = await prisma.personal.findUnique({
        where: { id: cuenta.preFactura.percepcion.creadoPor },
        select: { id: true, nombres: true, apellidos: true }
      });
      if (personalCreador) {
        cuenta.preFactura.percepcion.personalCreador = personalCreador;
      }
    }

    // Cargar datos del personal que creó/actualizó la CxC
    if (cuenta.creadoPor) {
      const usuario = await prisma.usuario.findUnique({
        where: { id: cuenta.creadoPor },
        select: { personalId: true }
      });
      if (usuario?.personalId) {
        const personalCreador = await prisma.personal.findUnique({
          where: { id: usuario.personalId },
          select: { id: true, nombres: true, apellidos: true }
        });
        if (personalCreador) {
          cuenta.personalCreador = personalCreador;
        }
      }
    }

    if (cuenta.actualizadoPor) {
      const usuario = await prisma.usuario.findUnique({
        where: { id: cuenta.actualizadoPor },
        select: { personalId: true }
      });
      if (usuario?.personalId) {
        const personalActualizador = await prisma.personal.findUnique({
          where: { id: usuario.personalId },
          select: { id: true, nombres: true, apellidos: true }
        });
        if (personalActualizador) {
          cuenta.personalActualizador = personalActualizador;
        }
      }
    }
    
    return cuenta;
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

const crear = async (data) => {
  try {
    if (
      !data.empresaId ||
      !data.clienteId ||
      !data.fechaEmision ||
      !data.montoTotal ||
      !data.monedaId
    ) {
      throw new ValidationError("Faltan campos obligatorios.");
    }

    await validarCuentaPorCobrar(data);

    const montoPagado = data.montoPagado || 0;
    const saldoPendiente = (data.montoTotal || 0) - montoPagado;

    // Calcular estado automáticamente (solo si no es ANULADO o CANJEADO)
    const estadoCalculado = calcularEstadoCxC(
      data.montoTotal,
      montoPagado,
      saldoPendiente,
      data.fechaVencimiento,
      data.estadoId,
    );

    const cuentaData = {
      ...data,
      montoPagado,
      saldoPendiente,
      estadoId: estadoCalculado,
      tieneDetraccion: data.tieneDetraccion || false,
      montoDetraccionTotal: data.montoDetraccionTotal || 0,
      tieneRetencion: data.tieneRetencion || false,
      montoRetencionTotal: data.montoRetencionTotal || 0,
      porcentajeRetencion: data.porcentajeRetencion || null,
      tienePercepcion: data.tienePercepcion || false,
      montoPercepcionTotal: data.montoPercepcionTotal || 0,
      fechaContable: data.fechaContable || new Date(),
      periodoContableId: data.periodoContableId || null,
      creadoPor: data.creadoPor || null,
      fechaCreacion: new Date(),
      fechaActualizacion: new Date(),
    };

    return await prisma.cuentaPorCobrar.create({ data: cuentaData });
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

const actualizar = async (id, data) => {
  try {
    const existente = await prisma.cuentaPorCobrar.findUnique({
      where: { id },
    });
    if (!existente) throw new NotFoundError("Cuenta por cobrar no encontrada");

    await validarCuentaPorCobrar({ ...data, id });

    // ✅ RECALCULAR montoPagado desde los pagos reales
    const pagos = await prisma.pagoCuentaPorCobrar.findMany({
      where: { cuentaPorCobrarId: id },
    });

    const montoPagadoRecalculado = pagos.reduce(
      (sum, pago) => sum + Number(pago.montoAplicadoDeuda || 0),
      0
    );

    // Calcular saldo pendiente
    const montoTotal =
      data.montoTotal !== undefined ? data.montoTotal : existente.montoTotal;

    // ✅ USAR montoPagado recalculado, NO el que viene en data
    const montoPagado = montoPagadoRecalculado;

    const saldoPendiente = Number(montoTotal) - Number(montoPagado);
    const fechaVencimiento =
      data.fechaVencimiento !== undefined
        ? data.fechaVencimiento
        : existente.fechaVencimiento;

    // Calcular estado automáticamente (respetando ANULADO y CANJEADO)
    const estadoActual =
      data.estadoId !== undefined ? data.estadoId : existente.estadoId;
    const estadoCalculado = calcularEstadoCxC(
      montoTotal,
      montoPagado,
      saldoPendiente,
      fechaVencimiento,
      estadoActual,
    );

    const cuentaData = {
      ...data,
      montoPagado, // ✅ Forzar el montoPagado recalculado
      saldoPendiente,
      estadoId: estadoCalculado,
      actualizadoPor: data.actualizadoPor || null,
      fechaActualizacion: new Date(),
    };

    // Con pre-factura de origen, la pre-factura manda: el número y la emisión no se editan desde la CxC y el vencimiento se refleja en ella
    if (existente.preFacturaId) {
      delete cuentaData.numeroPreFactura;
      delete cuentaData.fechaEmision;
    }

    return await prisma.$transaction(async (tx) => {
      const actualizada = await tx.cuentaPorCobrar.update({
        where: { id },
        data: cuentaData,
      });
      if (
        existente.preFacturaId &&
        data.fechaVencimiento !== undefined &&
        new Date(data.fechaVencimiento).getTime() !== new Date(existente.fechaVencimiento).getTime()
      ) {
        await tx.preFactura.update({
          where: { id: existente.preFacturaId },
          data: { fechaVencimiento: data.fechaVencimiento },
        });
      }
      return actualizada;
    });
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

const eliminar = async (id) => {
  try {
    const existente = await prisma.cuentaPorCobrar.findUnique({
      where: { id },
      include: { pagos: true },
    });

    if (!existente) throw new NotFoundError("Cuenta por cobrar no encontrada");

    if (existente.pagos && existente.pagos.length > 0) {
      throw new ConflictError(
        "No se puede eliminar la cuenta porque tiene pagos asociados.",
      );
    }

    await prisma.cuentaPorCobrar.delete({ where: { id } });
    return true;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ConflictError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Lista CxC con el número de documento vigente de su pre-factura (fuente de verdad), no la copia guardada en la CxC.
 * Se agrega el dato mínimo de la pre-factura sobre el include que pida cada listado.
 */
const listarConDocumentoVigente = async (args) => {
  const cuentas = await prisma.cuentaPorCobrar.findMany({
    ...args,
    include: {
      ...args.include,
      preFactura: { select: { numeroDocumentoFinal: true, tipoDocumentoFinal: { select: { codigo: true } } } },
    },
  });
  return cuentas.map((cuenta) =>
    cuenta.preFactura?.numeroDocumentoFinal ? { ...cuenta, numeroPreFactura: etiquetaDocumentoCxC(cuenta.preFactura) } : cuenta,
  );
};

const listarPorEmpresa = async (empresaId) => {
  try {
    return await listarConDocumentoVigente({
      where: { empresaId },
      include: {
        cliente: true,
        moneda: true,
        estado: true,
        pagos: true,
        periodoContable: true, // ✅ AGREGADO
      },
      orderBy: { fechaEmision: "desc" },
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

const listarPorCliente = async (clienteId) => {
  try {
    return await listarConDocumentoVigente({
      where: { clienteId },
      include: {
        empresa: true,
        moneda: true,
        estado: true,
        pagos: true,
        periodoContable: true, // ✅ AGREGADO
      },
      orderBy: { fechaEmision: "desc" },
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

const listarPendientes = async (empresaId) => {
  try {
    return await listarConDocumentoVigente({
      where: {
        empresaId,
        saldoPendiente: { gt: 0 },
      },
      include: {
        cliente: true,
        moneda: true,
        estado: true,
        periodoContable: true, // ✅ AGREGADO
      },
      orderBy: { fechaVencimiento: "asc" },
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

const listarVencidas = async (empresaId) => {
  try {
    const hoy = new Date();
    return await listarConDocumentoVigente({
      where: {
        empresaId,
        fechaVencimiento: { lt: hoy },
        saldoPendiente: { gt: 0 },
      },
      include: {
        cliente: true,
        moneda: true,
        estado: true,
        periodoContable: true, // ✅ AGREGADO
      },
      orderBy: { fechaVencimiento: "asc" },
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

const obtenerPorPreFacturaId = async (preFacturaId) => {
  try {    
    const cuenta = await prisma.cuentaPorCobrar.findUnique({
      where: { preFacturaId },
      include: {
        empresa: true,
        cliente: true,
        comprobanteElectronico: true,
        moneda: true,
        estado: true,
        periodoContable: true,
        preFactura: {
          include: {
            tipoDocumento: true,
            tipoProducto: true,
            tipoDocumentoFinal: { select: { codigo: true } },
            // ✅ AGREGAR: Incluir registros de impuestos tributarios
            detraccion: {
              include: {
                tipoDetraccion: true,
                tipoDocumento: true,
                moneda: true,
                estadoPago: true,
                cuentaBNSunatPropia: {
                  include: {
                    banco: true,
                    moneda: true,
                  },
                },
                periodoContable: true,
              },
            },
            retencion: {
              include: {
                tipoRetencion: true,
                tipoDocumento: true,
                moneda: true,
                estadoPago: true,
                periodoContable: true,
              },
            },
            percepcion: {
              include: {
                tipoPercepcion: true,
                tipoDocumento: true,
                moneda: true,
                estadoPago: true,
                periodoContable: true,
              },
            },
          },
        },
        pagos: {
          include: {
            medioPago: true,
            monedaPago: true,
            monedaDeuda: true,
            banco: true,
            cuentaBancaria: {
              include: {
                banco: true,
                moneda: true
              }
            }
          },
          orderBy: { fechaPago: "desc" },
        },
      },
    });

    if (!cuenta) {
      throw new NotFoundError(
        `No se encontró una Cuenta por Cobrar asociada a la PreFactura con ID ${preFacturaId}`,
      );
    }
    // La pre-factura es la fuente de verdad del documento: se muestra su número vigente
    if (cuenta.preFactura?.numeroDocumentoFinal) cuenta.numeroPreFactura = etiquetaDocumentoCxC(cuenta.preFactura);
    // Cargar datos del personal que creó/actualizó los impuestos
    if (cuenta.preFactura?.detraccion?.creadoPor) {
      const personalCreador = await prisma.personal.findUnique({
        where: { id: cuenta.preFactura.detraccion.creadoPor },
        select: { id: true, nombres: true, apellidos: true }
      });
      if (personalCreador) {
        cuenta.preFactura.detraccion.personalCreador = personalCreador;
      }
    }
    if (cuenta.preFactura?.retencion?.creadoPor) {
      const personalCreador = await prisma.personal.findUnique({
        where: { id: cuenta.preFactura.retencion.creadoPor },
        select: { id: true, nombres: true, apellidos: true }
      });
      if (personalCreador) {
        cuenta.preFactura.retencion.personalCreador = personalCreador;
      }
    }
    if (cuenta.preFactura?.percepcion?.creadoPor) {
      const personalCreador = await prisma.personal.findUnique({
        where: { id: cuenta.preFactura.percepcion.creadoPor },
        select: { id: true, nombres: true, apellidos: true }
      });
      if (personalCreador) {
        cuenta.preFactura.percepcion.personalCreador = personalCreador;
      }
    }

    // Cargar datos del personal que creó/actualizó la CxC
    if (cuenta.creadoPor) {
      const usuario = await prisma.usuario.findUnique({
        where: { id: cuenta.creadoPor },
        select: { personalId: true }
      });
      if (usuario?.personalId) {
        const personalCreador = await prisma.personal.findUnique({
          where: { id: usuario.personalId },
          select: { id: true, nombres: true, apellidos: true }
        });
        if (personalCreador) {
          cuenta.personalCreador = personalCreador;
        }
      }
    }

    if (cuenta.actualizadoPor) {
      const usuario = await prisma.usuario.findUnique({
        where: { id: cuenta.actualizadoPor },
        select: { personalId: true }
      });
      if (usuario?.personalId) {
        const personalActualizador = await prisma.personal.findUnique({
          where: { id: usuario.personalId },
          select: { id: true, nombres: true, apellidos: true }
        });
        if (personalActualizador) {
          cuenta.personalActualizador = personalActualizador;
        }
      }
    }

    return cuenta;
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};


export default {
  listar,
  obtenerPorId,
  crear,
  actualizar,
  eliminar,
  listarPorEmpresa,
  listarPorCliente,
  listarPendientes,
  listarVencidas,
  obtenerPorPreFacturaId,
};
