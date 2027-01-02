import prisma from '../../config/prismaClient.js';
import { obtenerIdTipoPorRolSinValidar, tipoTieneCategoriaConRol, validarReasignacionTipoMasiva } from '../Tesoreria/tipoMovimientoSistema.service.js';
import {
  ESTADO_ORDEN_COMPRA,
  ESTADO_CUENTA_POR_PAGAR,
  ESTADO_ASIENTO_CONTABLE,
} from '../../utils/estados.constants.js';
import {
  NotFoundError,
  DatabaseError,
  ValidationError,
} from "../../utils/errors.js";
import { puedeEditarRegistroCerrado } from "../../utils/checkSuperUsuario.js";
import { validarTipoCambio } from '../../utils/tipoCambio.util.js';
import { TIPO_DOC_ID } from '../../utils/tiposDocumento.constants.js';
import { detraccionesDeProductos } from '../../utils/detraccionLinea.js';

/**
 * Servicio CRUD para DetMovsEntregaRendir
 * Valida existencia de claves foráneas y campos obligatorios.
 * Documentado en español.
 */

async function validarClavesForaneas(data) {
  const validaciones = [
    prisma.personal.findUnique({ where: { id: data.responsableId } }),
    prisma.tipoMovEntregaRendir.findUnique({
      where: { id: data.tipoMovimientoId },
    }),
    prisma.centroCosto.findUnique({ where: { id: data.centroCostoId } }),
  ];

  // Cada validación opcional ocupa SIEMPRE su posición (null si el dato no viene): el resultado se lee por orden
  validaciones.push(
    data.empresaId ? prisma.empresa.findUnique({ where: { id: data.empresaId } }) : Promise.resolve(null),
    data.moduloOrigenId ? prisma.moduloSistema.findUnique({ where: { id: data.moduloOrigenId } }) : Promise.resolve(null),
    data.moduloOrigenMovCajaId ? prisma.moduloSistema.findUnique({ where: { id: data.moduloOrigenMovCajaId } }) : Promise.resolve(null),
    data.entidadComercialId ? prisma.entidadComercial.findUnique({ where: { id: data.entidadComercialId } }) : Promise.resolve(null),
  );

  const [
    responsable,
    tipoMovimiento,
    centroCosto,
    empresa,
    moduloSistema,
    moduloSistemaMovCaja,
    entidadComercial,
  ] = await Promise.all(validaciones);

  if (!responsable) throw new ValidationError("El responsableId no existe.");
  if (!tipoMovimiento)
    throw new ValidationError("El tipoMovimientoId no existe.");
  if (!centroCosto) throw new ValidationError("El centroCostoId no existe.");
  if (data.empresaId && !empresa)
    throw new ValidationError("El empresaId no existe.");
  if (data.moduloOrigenId && !moduloSistema)
    throw new ValidationError("El moduloOrigenId no existe.");
  if (data.moduloOrigenMovCajaId && !moduloSistemaMovCaja)
    throw new ValidationError("El moduloOrigenMovCajaId no existe.");
  if (data.entidadComercialId && !entidadComercial)
    throw new ValidationError("El entidadComercialId no existe.");
}

const listar = async () => {
  try {
    const movimientos = await prisma.detMovsEntregaRendir.findMany({
      include: {
        tipoMovimiento: {
          include: {
            categoria: true,
          },
        },
        responsable: true,
        entidadComercial: true,
        centroCosto: {
          include: {
            categoria: true,
          }
        },
        moneda: true,
        producto: true,
        tipoDocumento: true,
        empresa: true,
        moduloOrigen: true,
        // ⭐ Incluir activo afecto con tipo para trazabilidad de gastos
        activoAfecto: {
          include: {
            tipo: true,
          },
        },
        // ⭐ AGREGADO: Incluir embarcación con su activo para mostrar nombre en filtros
        embarcacion: {
          include: {
            activo: true,
          },
        },
        enlaceGastoPlanificado: {
          include: {
            producto: true,
            moneda: true,
          },
        },
      },
    });

    return movimientos;
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Resuelve la unidad de negocio del gasto a partir de su documento de origen:
 * ModuloSistema.modeloDocumentoOrigen indica el modelo (p. ej. TemporadaPesca,
 * NovedadPescaConsumo) y documentoOrigenId el registro. Nunca lanza error:
 * devuelve el motivo cuando no se puede determinar para mostrarlo al usuario.
 */
const resolverUnidadNegocioOrigen = async (detMov) => {
  const sinUnidad = (motivo) => ({ unidadNegocioId: null, nombre: null, motivo });
  try {
    const moduloOrigen = await prisma.moduloSistema.findUnique({
      where: { id: detMov.moduloOrigenId },
      select: { nombre: true, modeloDocumentoOrigen: true },
    });
    const nombreModelo = moduloOrigen?.modeloDocumentoOrigen;
    if (!nombreModelo) return sinUnidad(`El módulo de origen (${moduloOrigen?.nombre || detMov.moduloOrigenId}) no tiene modelo de documento asociado`);

    // Origen propio (gasto sin proceso, p. ej. gerencia): no hay documento con unidad de negocio; la unidad es siempre
    // la marcada como "de gastos generales" (ej. ADMINISTRACION GENERAL), sin importar el centro de costo elegido
    if (nombreModelo === "DetMovsEntregaRendir") {
      const unidadPropia = await prisma.unidadNegocio.findFirst({
        where: { esGastosGenerales: true, activo: true },
        select: { id: true, nombre: true },
      });
      if (!unidadPropia) {
        return sinUnidad("No hay una unidad de negocio activa marcada como de gastos generales: márquela en Unidades de Negocio");
      }
      return { unidadNegocioId: unidadPropia.id, nombre: unidadPropia.nombre, motivo: null };
    }

    const delegado = prisma[nombreModelo.charAt(0).toLowerCase() + nombreModelo.slice(1)];
    if (!delegado?.findUnique) return sinUnidad(`El modelo ${nombreModelo} no existe`);

    // Verificar si el modelo tiene el campo unidadNegocioId antes de consultarlo
    let documentoOrigen;
    try {
      documentoOrigen = await delegado.findUnique({
        where: { id: detMov.documentoOrigenId },
        select: { unidadNegocioId: true },
      });
    } catch (selectErr) {
      // El modelo no tiene campo unidadNegocioId (ej. OTMantenimiento)
      return sinUnidad(`El módulo ${nombreModelo} no maneja unidad de negocio`);
    }
    if (!documentoOrigen) return sinUnidad(`No se encontró el documento de origen ${nombreModelo} #${detMov.documentoOrigenId}`);
    if (!documentoOrigen.unidadNegocioId) return sinUnidad(`El documento de origen ${nombreModelo} #${detMov.documentoOrigenId} no tiene unidad de negocio asignada`);

    const unidad = await prisma.unidadNegocio.findUnique({
      where: { id: documentoOrigen.unidadNegocioId },
      select: { nombre: true },
    });
    return { unidadNegocioId: documentoOrigen.unidadNegocioId, nombre: unidad?.nombre || null, motivo: null };
  } catch (err) {
    return sinUnidad(`No se encontró Unidad de Negocio en el origen`);
  }
};

const obtenerPorId = async (id) => {
  try {
    const mov = await prisma.detMovsEntregaRendir.findUnique({
      where: { id },
      include: {
        tipoMovimiento: {
          include: {
            categoria: true,
          },
        },
        responsable: true,
        centroCosto: true,
        asignacionOrigen: true,
        entidadComercial: true,
        moneda: true,
        producto: true,
        tipoDocumento: true,
        empresa: true,
        moduloOrigen: true,
        activoAfecto: {
          include: {
            tipo: true,
          },
        },
      },
    });

    if (!mov) throw new NotFoundError("DetMovsEntregaRendir no encontrado");

    return { ...mov, unidadNegocioOrigen: await resolverUnidadNegocioOrigen(mov) };
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

const crear = async (data, usuarioId = null) => {
  try {
    const obligatorios = [
      "responsableId",
      "fechaMovimiento",
      "tipoMovimientoId",
      "centroCostoId",
      "monto",
      "monedaId",
    ];
    for (const campo of obligatorios) {
      if (typeof data[campo] === "undefined" || data[campo] === null) {
        throw new ValidationError(`El campo ${campo} es obligatorio.`);
      }
    }

    // Asignar defaults si no vienen
    data.empresaId = data.empresaId || 1; // MEGUI
    data.moduloOrigenId = data.moduloOrigenId || 2; // Pesca Industrial
    // Origen pendiente (documento 0):
    //  - COMPRAS (modelo OrdenCompra): gasto urgente, se completa con la Orden de Compra al generarla.
    //  - TESORERÍA (modelo DetMovsEntregaRendir): asignación o gasto sin proceso (p. ej. gerencia); el origen es el propio
    //    movimiento y se completa con su id apenas se crea. Al generar la compra pasa a COMPRAS + la OC.
    const moduloOrigenCreacion = await prisma.moduloSistema.findUnique({
      where: { id: BigInt(data.moduloOrigenId) },
      select: { modeloDocumentoOrigen: true },
    });
    const documentoPendiente =
      data.documentoOrigenId !== null && data.documentoOrigenId !== undefined && Number(data.documentoOrigenId) === 0;
    const origenPropioPendiente = documentoPendiente && moduloOrigenCreacion?.modeloDocumentoOrigen === "DetMovsEntregaRendir";
    const origenPendienteOrdenCompra = documentoPendiente && moduloOrigenCreacion?.modeloDocumentoOrigen === "OrdenCompra";
    if (!origenPendienteOrdenCompra && !origenPropioPendiente) {
      data.documentoOrigenId = data.documentoOrigenId || 37; // Temporada actual
    }

    // Campos de auditoría
    if (usuarioId) {
      data.creadoPorId = usuarioId;
      data.actualizadoPorId = usuarioId;
    }

    // Obtener el tipo de movimiento para validar si es asignación
    const tipoMovimiento = await prisma.tipoMovEntregaRendir.findUnique({
      where: { id: Number(data.tipoMovimientoId) },
      select: { categoria: { select: { codigoSistema: true } } },
    });

    // Es asignación si el tipo pertenece a la categoría con el rol GASTOS_A_RENDIR (no se usa el id de la categoría)
    const esAsignacion = tipoTieneCategoriaConRol(tipoMovimiento, 'GASTOS_A_RENDIR');

    // Validación de regla de negocio: Asignaciones deben tener formaParteCalculoEntregaARendir=true
    if (esAsignacion) {
      data.formaParteCalculoEntregaARendir = true;
    }

    // Validación: Si NO es asignación Y formaParteCalculoEntregaARendir=true → asignacionOrigenId es obligatorio
    if (
      !esAsignacion &&
      data.formaParteCalculoEntregaARendir === true &&
      (data.asignacionOrigenId === null ||
        data.asignacionOrigenId === undefined)
    ) {
      throw new ValidationError(
        "Debe especificar una asignación origen cuando el movimiento forma parte del cálculo de entrega a rendir.",
      );
    }

    await validarClavesForaneas(data);

    // Si es asignación principal, calcular saldo inicial automáticamente
    if (
      esAsignacion &&
      data.formaParteCalculoEntregaARendir === true &&
      (data.asignacionOrigenId === null || data.asignacionOrigenId === 0)
    ) {
      const saldoInicial = await obtenerSaldoInicialAsignacion(
        data.empresaId,
        data.moduloOrigenId,
        data.documentoOrigenId,
        data.responsableId,
        data.fechaMovimiento,
      );
      data.saldoInicialAsignacion = saldoInicial;
      data.saldoFinalAsignacion = null; // Se calculará al liquidar
    } else {
      // Para gastos asociados y gastos directos, los saldos son null
      data.saldoInicialAsignacion = null;
      data.saldoFinalAsignacion = null;
    }

    // Convertir asignacionOrigenId=0 a null para Prisma (0 es solo indicador lógico, no FK)
    if (data.asignacionOrigenId === 0) {
      data.asignacionOrigenId = null;
    }

    // Convertir IDs opcionales a BigInt si existen
    if (data.embarcacionId) {
      data.embarcacionId = BigInt(data.embarcacionId);
    }
    if (data.activoAfectoId) {
      data.activoAfectoId = BigInt(data.activoAfectoId);
    }

    let movimientoCreado = await prisma.detMovsEntregaRendir.create({ data });

    // Origen propio: el documento de origen es el id del propio movimiento, que solo existe después de crearlo
    if (origenPropioPendiente) {
      movimientoCreado = await prisma.detMovsEntregaRendir.update({
        where: { id: movimientoCreado.id },
        data: { documentoOrigenId: movimientoCreado.id },
      });
    }

    // Recalcular saldos automáticamente si forma parte del cálculo
    if (data.formaParteCalculoEntregaARendir === true && data.responsableId) {
      await recalcularSaldosAutomatico(data.responsableId);
    }

    return movimientoCreado;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

const actualizar = async (id, data, usuarioId = null) => {
  try {
    const existente = await prisma.detMovsEntregaRendir.findUnique({
      where: { id },
      include: {
        tipoMovimiento: {
          select: { categoria: { select: { codigoSistema: true } } },
        },
      },
    });
    if (!existente)
      throw new NotFoundError("DetMovsEntregaRendir no encontrado");

    // Campos de auditoría
    if (usuarioId) {
      data.actualizadoPorId = usuarioId;
    }

    // Determinar si el tipo de movimiento final es una asignación
    let esAsignacion = tipoTieneCategoriaConRol(existente.tipoMovimiento, 'GASTOS_A_RENDIR');

    // Si se está cambiando el tipo de movimiento, verificar el nuevo tipo
    if (
      data.tipoMovimientoId &&
      data.tipoMovimientoId !== existente.tipoMovimientoId
    ) {
      const nuevoTipoMovimiento = await prisma.tipoMovEntregaRendir.findUnique({
        where: { id: Number(data.tipoMovimientoId) },
        select: { categoria: { select: { codigoSistema: true } } },
      });
      esAsignacion = tipoTieneCategoriaConRol(nuevoTipoMovimiento, 'GASTOS_A_RENDIR');
    }

    // Validación de regla de negocio: Asignaciones deben tener formaParteCalculoEntregaARendir=true
    if (esAsignacion) {
      data.formaParteCalculoEntregaARendir = true;
    }

    const formaParteCalculo =
      data.formaParteCalculoEntregaARendir !== undefined
        ? data.formaParteCalculoEntregaARendir
        : existente.formaParteCalculoEntregaARendir;
    const asignacionOrigen =
      data.asignacionOrigenId !== undefined
        ? data.asignacionOrigenId
        : existente.asignacionOrigenId;

    // Validación: Si NO es asignación Y formaParteCalculo=true
    // IMPORTANTE: Solo validar si se está modificando explícitamente asignacionOrigenId
    // Si solo se actualizan saldos, NO validar
    const estaModificandoAsignacionOrigen = data.hasOwnProperty('asignacionOrigenId') &&
      data.asignacionOrigenId !== existente.asignacionOrigenId;

    if (
      !esAsignacion &&
      formaParteCalculo === true &&
      estaModificandoAsignacionOrigen &&
      (asignacionOrigen === null || asignacionOrigen === undefined)
    ) {
      throw new ValidationError(
        "Debe especificar una asignación origen cuando el movimiento forma parte del cálculo de entrega a rendir.",
      );
    }

    // Validar claves foráneas si cambian
    const claves = [
      "responsableId",
      "tipoMovimientoId",
      "centroCostoId",
      "empresaId",
      "moduloOrigenId",
      "moduloOrigenMovCajaId",
      "entidadComercialId",
      "monedaId",
    ];
    if (claves.some((k) => data[k] && data[k] !== existente[k])) {
      await validarClavesForaneas({ ...existente, ...data });
    }

    // Preparar datos con SOLO campos escalares permitidos
    const datosActualizacion = {
      responsableId: data.responsableId,
      fechaMovimiento: data.fechaMovimiento,
      tipoMovimientoId: data.tipoMovimientoId,
      productoId: data.productoId,
      monto: data.monto,
      descripcion: data.descripcion,
      creadoEn: data.creadoEn,
      actualizadoEn: new Date(),
      centroCostoId: data.centroCostoId,
      empresaId: data.empresaId,
      moduloOrigenId: data.moduloOrigenId,
      documentoOrigenId: data.documentoOrigenId,
      creadoPorId: data.creadoPorId,
      actualizadoPorId: data.actualizadoPorId,
      urlComprobanteMovimiento: data.urlComprobanteMovimiento,
      validadoTesoreria: data.validadoTesoreria,
      fechaValidacionTesoreria: data.fechaValidacionTesoreria,
      operacionSinFactura: data.operacionSinFactura,
      fechaOperacionMovCaja: data.fechaOperacionMovCaja,
      operacionMovCajaId: data.operacionMovCajaId,
      moduloOrigenMovCajaId: data.moduloOrigenMovCajaId,
      entidadComercialId: data.entidadComercialId,
      monedaId: data.monedaId,
      urlComprobanteOperacionMovCaja: data.urlComprobanteOperacionMovCaja,
      tipoDocumentoId: data.tipoDocumentoId,
      numeroSerieComprobante: data.numeroSerieComprobante,
      numeroCorrelativoComprobante: data.numeroCorrelativoComprobante,
      formaParteCalculoLiquidacionTripulantes:
        data.formaParteCalculoLiquidacionTripulantes,
      formaParteCalculoEntregaARendir: data.formaParteCalculoEntregaARendir,
      formaParteCalculoLiqAlquilerCuota: data.formaParteCalculoLiqAlquilerCuota,
      detalleGastosPlanificados: data.detalleGastosPlanificados,
      asignacionOrigenId: data.asignacionOrigenId,
      entregaARendirLiquidada: data.entregaARendirLiquidada,
      fechaLiquidacionEntregaARendir: data.fechaLiquidacionEntregaARendir,
      urlLiquidacionEntregaARendir: data.urlLiquidacionEntregaARendir,
      enlaceAOtroDetalleGastoId: data.enlaceAOtroDetalleGastoId,
      embarcacionId: data.embarcacionId,
      activoAfectoId: data.activoAfectoId,
      saldoInicialAsignacion: data.saldoInicialAsignacion,
      saldoFinalAsignacion: data.saldoFinalAsignacion,
      enlaceGastosPlanificadosId: data.enlaceGastosPlanificadosId,
    };

    // Convertir asignacionOrigenId=0 a null para Prisma (0 es solo indicador lógico, no FK)
    if (datosActualizacion.asignacionOrigenId === 0) {
      datosActualizacion.asignacionOrigenId = null;
    }

    // Convertir IDs opcionales a BigInt si existen
    if (datosActualizacion.embarcacionId) {
      datosActualizacion.embarcacionId = BigInt(datosActualizacion.embarcacionId);
    }
    if (datosActualizacion.activoAfectoId) {
      datosActualizacion.activoAfectoId = BigInt(datosActualizacion.activoAfectoId);
    }

    const movimientoActualizado = await prisma.detMovsEntregaRendir.update({
      where: { id },
      data: datosActualizacion,
    });

    // Recalcular saldos automáticamente si forma parte del cálculo
    const responsableId = movimientoActualizado.responsableId || existente.responsableId;
    const formaParteFinal = movimientoActualizado.formaParteCalculoEntregaARendir ?? existente.formaParteCalculoEntregaARendir;

    if (formaParteFinal === true && responsableId) {
      await recalcularSaldosAutomatico(responsableId);
    }

    return movimientoActualizado;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

const eliminar = async (id) => {
  try {
    const existente = await prisma.detMovsEntregaRendir.findUnique({
      where: { id },
    });
    if (!existente)
      throw new NotFoundError("DetMovsEntregaRendir no encontrado");

    // Guardar datos antes de eliminar
    const responsableId = existente.responsableId;
    const formaParteCalculo = existente.formaParteCalculoEntregaARendir;

    await prisma.detMovsEntregaRendir.delete({ where: { id } });

    // Recalcular saldos automáticamente si formaba parte del cálculo
    if (formaParteCalculo === true && responsableId) {
      await recalcularSaldosAutomatico(responsableId);
    }

    return true;
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

const obtenerConGastosAsociados = async (id) => {
  try {
    const mov = await prisma.detMovsEntregaRendir.findUnique({
      where: { id },
      include: {
        tipoMovimiento: {
          include: {
            categoria: true,
          },
        },
        entidadComercial: true,
        moneda: true,
        producto: true,
        tipoDocumento: true,
        empresa: true,
        moduloOrigen: true,
        activoAfecto: {
          include: {
            tipo: true,
          },
        },
        embarcacion: {
          include: {
            activo: true,
          },
        },
        gastosAsociados: {
          include: {
            tipoMovimiento: {
              include: {
                categoria: true,
              },
            },
            moneda: true,
            producto: true,
            tipoDocumento: true,
            // Activo afecto del gasto: reemplaza a la embarcación (deprecada) en el PDF de liquidación
            activoAfecto: true,
            embarcacion: {
              include: {
                activo: true,
              },
            },
            gastosPlanificados: {
              include: {
                producto: true,
                moneda: true,
              },
            },
          },
        },
        gastosPlanificados: {
          include: {
            producto: true,
            moneda: true,
          },
        },
      },
    });

    if (!mov) throw new NotFoundError("DetMovsEntregaRendir no encontrado");

    // Obtener responsable manualmente
    const responsable = await prisma.personal.findUnique({
      where: { id: mov.responsableId },
      select: {
        id: true,
        nombres: true,
        apellidos: true,
        numeroDocumento: true,
      },
    });

    // Obtener centro de costo manualmente
    const centroCosto = await prisma.centroCosto.findUnique({
      where: { id: mov.centroCostoId },
      select: {
        id: true,
        Nombre: true,
        Codigo: true,
      },
    });

    // Agregar datos al objeto
    mov.responsable = responsable;
    mov.centroCosto = centroCosto;

    return mov;
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Obtener el label formateado de un enlace a otro detalle de gasto
 */
const obtenerLabelEnlace = async (enlaceId) => {
  try {
    if (!enlaceId) return null;

    // Buscar en todas las tablas de entregas a rendir
    const [
      pescaConsumo,
      ventas,
      compras,
      movAlmacen,
      contratos,
      otMantenimiento,
    ] = await Promise.all([
      prisma.entregaARendirPescaConsumo.findUnique({
        where: { id: Number(enlaceId) },
        select: {
          novedadPescaConsumo: {
            select: {
              nombre: true,
              empresa: { select: { razonSocial: true } },
            },
          },
        },
      }),
      prisma.entregaARendirPVentas.findUnique({
        where: { id: Number(enlaceId) },
        select: {
          cotizacionVentas: {
            select: {
              numeroDocumento: true,
              fechaDocumento: true,
              cliente: { select: { razonSocial: true } },
              empresa: { select: { razonSocial: true } },
            },
          },
        },
      }),
      prisma.entregaARendirPCompras.findUnique({
        where: { id: Number(enlaceId) },
        select: {
          requerimientoCompra: {
            select: {
              numeroDocumento: true,
              fechaDocumento: true,
              proveedor: { select: { razonSocial: true } },
              empresa: { select: { razonSocial: true } },
            },
          },
        },
      }),
      prisma.entregaARendirMovAlmacen.findUnique({
        where: { id: Number(enlaceId) },
        select: {
          movimientoAlmacen: {
            select: {
              numeroDocumento: true,
              fechaDocumento: true,
              entidadComercial: { select: { razonSocial: true } },
              empresa: { select: { razonSocial: true } },
            },
          },
        },
      }),
      prisma.entregaARendirContratoServicios.findUnique({
        where: { id: Number(enlaceId) },
        select: {
          contratoServicio: {
            select: {
              numeroCompleto: true,
              fechaCelebracion: true,
              cliente: { select: { razonSocial: true } },
              empresa: { select: { razonSocial: true } },
            },
          },
        },
      }),
      prisma.entregaARendirOTMantenimiento.findUnique({
        where: { id: Number(enlaceId) },
        select: {
          otMantenimiento: {
            select: {
              numeroCompleto: true,
              fechaDocumento: true,
              descripcionProblema: true,
              empresa: { select: { razonSocial: true } },
            },
          },
        },
      }),
    ]);

    const formatearFecha = (fecha) => {
      if (!fecha) return "";
      return new Date(fecha).toLocaleDateString("es-PE");
    };

    if (pescaConsumo) {
      return `${pescaConsumo.novedadPescaConsumo?.empresa?.razonSocial || "Sin empresa"} - Novedad Pesca Consumo - ${pescaConsumo.novedadPescaConsumo?.nombre || "Sin nombre"}`;
    }
    if (ventas) {
      return `${ventas.cotizacionVentas?.empresa?.razonSocial || "Sin empresa"} - Cotización Ventas - ${ventas.cotizacionVentas?.numeroDocumento || "S/N"} | ${formatearFecha(ventas.cotizacionVentas?.fechaDocumento)} | ${ventas.cotizacionVentas?.cliente?.razonSocial || "Sin cliente"}`;
    }
    if (compras) {
      return `${compras.requerimientoCompra?.empresa?.razonSocial || "Sin empresa"} - Requerimiento Compra - ${compras.requerimientoCompra?.numeroDocumento || "S/N"} | ${formatearFecha(compras.requerimientoCompra?.fechaDocumento)} | ${compras.requerimientoCompra?.proveedor?.razonSocial || "Sin proveedor"}`;
    }
    if (movAlmacen) {
      return `${movAlmacen.movimientoAlmacen?.empresa?.razonSocial || "Sin empresa"} - Movimiento Almacén - ${movAlmacen.movimientoAlmacen?.numeroDocumento || "S/N"} | ${formatearFecha(movAlmacen.movimientoAlmacen?.fechaDocumento)} | ${movAlmacen.movimientoAlmacen?.entidadComercial?.razonSocial || "Sin entidad"}`;
    }
    if (contratos) {
      return `${contratos.contratoServicio?.empresa?.razonSocial || "Sin empresa"} - Contrato Servicio - ${contratos.contratoServicio?.numeroCompleto || "S/N"} | ${formatearFecha(contratos.contratoServicio?.fechaCelebracion)} | ${contratos.contratoServicio?.cliente?.razonSocial || "Sin cliente"}`;
    }
    if (otMantenimiento) {
      return `${otMantenimiento.otMantenimiento?.empresa?.razonSocial || "Sin empresa"} - OT Mantenimiento - ${otMantenimiento.otMantenimiento?.numeroCompleto || "S/N"} | ${formatearFecha(otMantenimiento.otMantenimiento?.fechaDocumento)} | ${otMantenimiento.otMantenimiento?.descripcionProblema || "Sin descripción"}`;
    }

    return null;
  } catch (err) {
    // console.error("Error al obtener label de enlace:", err);
    return null;
  }
};

const obtenerTodasAsignacionesNoLiquidadas = async () => {
  try {
    // Consulta unificada: solo DetMovsEntregaRendir (los modelos por módulo están depreciados)
    const asignaciones = await prisma.detMovsEntregaRendir.findMany({
      where: {
        formaParteCalculoEntregaARendir: true,
        entregaARendirLiquidada: false,
      },
      select: {
        id: true,
        descripcion: true,
        fechaMovimiento: true,
        monto: true,
        empresa: {
          select: { razonSocial: true },
        },
        moduloOrigen: {
          select: { nombre: true },
        },
        responsable: {
          select: { nombres: true, apellidos: true },
        },
        entidadComercial: {
          select: { razonSocial: true },
        },
        moneda: {
          select: { codigoSunat: true, nombreLargo: true },
        },
      },
      orderBy: [
        { empresaId: "asc" },
        { fechaMovimiento: "desc" },
      ],
    });

    const formatearFecha = (fecha) => {
      if (!fecha) return "";
      return new Date(fecha).toLocaleDateString("es-PE");
    };

    return asignaciones.map((a) => {
      const responsableNombre = a.responsable
        ? `${a.responsable.nombres || ""} ${a.responsable.apellidos || ""}`.trim()
        : "Sin responsable";
      const montoStr = a.moneda
        ? `${a.moneda.codigoSunat || a.moneda.nombreLargo || ""} ${Number(a.monto || 0).toFixed(2)}`
        : Number(a.monto || 0).toFixed(2);

      return {
        id: Number(a.id),
        modulo: a.moduloOrigen?.nombre || "GENERAL",
        label: `${a.empresa?.razonSocial || "Sin empresa"} - ${a.moduloOrigen?.nombre || "Módulo"} | ${formatearFecha(a.fechaMovimiento)} | ${responsableNombre} | ${a.entidadComercial?.razonSocial || "Sin entidad"} | ${montoStr} | ${a.descripcion || "Sin descripción"}`,
      };
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

const obtenerValoresIniciales = async (moduloOrigen, entregaARendirId) => {
  try {
    const resultado = {
      enlaceAOtroDetalleGastoId: Number(entregaARendirId),
      embarcacionId: null,
    };

    // Solo para PESCA_CONSUMO se calcula embarcacionId
    if (moduloOrigen === "PESCA_CONSUMO") {
      // Obtener la EntregaARendirPescaConsumo para sacar el novedadPescaConsumoId
      const entrega = await prisma.entregaARendirPescaConsumo.findUnique({
        where: { id: Number(entregaARendirId) },
        select: { novedadPescaConsumoId: true },
      });

      if (!entrega) {
        throw new NotFoundError("EntregaARendirPescaConsumo no encontrada");
      }

      // Buscar la faena más reciente de esa novedad
      const faenaMasReciente = await prisma.faenaPescaConsumo.findFirst({
        where: { novedadPescaConsumoId: entrega.novedadPescaConsumoId },
        orderBy: { fechaSalida: "desc" },
        select: { embarcacionId: true },
      });

      if (faenaMasReciente && faenaMasReciente.embarcacionId) {
        resultado.embarcacionId = Number(faenaMasReciente.embarcacionId);
      }
    }

    return resultado;
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Buscar la última asignación liquidada del mismo contexto
 * para obtener el saldo inicial de una nueva asignación
 */
const obtenerSaldoInicialAsignacion = async (
  empresaId,
  moduloOrigenId,
  documentoOrigenId,
  responsableId,
  fechaMovimiento,
) => {
  try {
    // Buscar la última asignación liquidada del mismo responsable
    // SIN filtrar por documentoOrigenId para arrastrar saldo entre temporadas
    const ultimaAsignacionLiquidada =
      await prisma.detMovsEntregaRendir.findFirst({
        where: {
          responsableId: Number(responsableId),
          asignacionOrigenId: null,
          formaParteCalculoEntregaARendir: true,
          entregaARendirLiquidada: true,
          tipoMovimiento: {
            categoria: { codigoSistema: 'GASTOS_A_RENDIR' },
          },
          fechaMovimiento: {
            lt: new Date(fechaMovimiento),
          },
        },
        orderBy: [{ fechaMovimiento: "desc" }, { id: "desc" }],
        select: {
          id: true,
          saldoFinalAsignacion: true,
        },
      });

    // Si existe una asignación anterior liquidada, retornar su saldo final
    if (
      ultimaAsignacionLiquidada &&
      ultimaAsignacionLiquidada.saldoFinalAsignacion !== null
    ) {
      return Number(ultimaAsignacionLiquidada.saldoFinalAsignacion);
    }

    // Si no hay asignación anterior, el saldo inicial es 0
    return 0;
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Calcular el saldo final de una asignación al liquidarla
 * Fórmula: Saldo Final = Saldo Inicial + Asignación - Gastos + Devoluciones
 */
const calcularSaldoFinalAsignacion = async (asignacionId) => {
  try {
    // Tipo "Devolución a Rendir" por rol (no por id)
    const tipoDevolucionId = await obtenerIdTipoPorRolSinValidar('DEVOLUCION_A_RENDIR');
    // Obtener la asignación con sus gastos asociados
    const asignacion = await prisma.detMovsEntregaRendir.findUnique({
      where: { id: Number(asignacionId) },
      include: {
        gastosAsociados: {
          where: {
            formaParteCalculoEntregaARendir: true, // Solo gastos que forman parte del cálculo
          },
          select: {
            monto: true,
            tipoMovimientoId: true, // Necesario para identificar devoluciones
          },
        },
      },
    });

    if (!asignacion) {
      throw new NotFoundError("Asignación no encontrada");
    }

    // Validar que sea una asignación principal
    if (asignacion.asignacionOrigenId !== null) {
      throw new ValidationError(
        "Solo se puede calcular saldo de asignaciones principales",
      );
    }

    // Separar gastos y devoluciones
    let totalGastos = 0;
    let totalDevoluciones = 0;

    asignacion.gastosAsociados.forEach((movimiento) => {
      const monto = Number(movimiento.monto);

      // El tipo con el rol DEVOLUCION_A_RENDIR es "Devolución a Rendir"
      if (Number(movimiento.tipoMovimientoId) === tipoDevolucionId) {
        totalDevoluciones += monto;
      } else {
        totalGastos += monto;
      }
    });

    // Calcular saldo final
    // Fórmula: Saldo Final = Saldo Inicial + Asignación - Gastos + Devoluciones
    const saldoInicial = Number(asignacion.saldoInicialAsignacion || 0);
    const montoAsignacion = Number(asignacion.monto);
    const saldoFinal =
      saldoInicial + montoAsignacion - totalGastos + totalDevoluciones;

    return saldoFinal;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};


/**
 * Persistencia de saldos acumulados (saldoInicialAsignacion / saldoFinalAsignacion).
 * Antes se hacía un UPDATE por cada movimiento del responsable (más de 1,000 viajes a la base en un responsable con historial largo),
 * aun cuando el saldo no cambiaba, y eso hacía lentísimo guardar un solo movimiento. Ahora el recálculo se hace en memoria (misma fórmula),
 * se descartan los movimientos cuyo saldo ya está correcto y el resto se graba en lotes con un solo UPDATE ... FROM (VALUES ...) por lote,
 * dentro de una transacción (o todo o nada, a diferencia de antes que un fallo dejaba la cadena de saldos a medias).
 */
const SALDO_DECIMALES = 1e6;
const redondearSaldo = (valor) => Math.round(valor * SALDO_DECIMALES) / SALDO_DECIMALES;

const registrarCambioSaldo = (cambios, mov, saldoInicial, saldoFinal) => {
  const ini = redondearSaldo(saldoInicial);
  const fin = redondearSaldo(saldoFinal);
  // Null en la base = nunca calculado: siempre se graba. Si ya coincide (tolerancia de 1e-6) no se toca la fila.
  const igual =
    mov.saldoInicialAsignacion !== null && mov.saldoInicialAsignacion !== undefined &&
    mov.saldoFinalAsignacion !== null && mov.saldoFinalAsignacion !== undefined &&
    Math.abs(Number(mov.saldoInicialAsignacion) - ini) < 1e-6 &&
    Math.abs(Number(mov.saldoFinalAsignacion) - fin) < 1e-6;
  if (!igual) cambios.push({ id: Number(mov.id), ini, fin });
};

const guardarCambiosSaldos = async (cambios) => {
  if (cambios.length === 0) return;
  const TAMANO_LOTE = 500;
  await prisma.$transaction(
    async (tx) => {
      for (let i = 0; i < cambios.length; i += TAMANO_LOTE) {
        const lote = cambios.slice(i, i + TAMANO_LOTE);
        const params = [];
        const filas = lote.map((c, k) => {
          params.push(c.id, String(c.ini), String(c.fin));
          const b = k * 3;
          return `($${b + 1}::bigint, $${b + 2}::numeric, $${b + 3}::numeric)`;
        });
        await tx.$executeRawUnsafe(
          `UPDATE "DetMovsEntregaRendir" AS d SET "saldoInicialAsignacion" = v.ini, "saldoFinalAsignacion" = v.fin
           FROM (VALUES ${filas.join(', ')}) AS v(id, ini, fin) WHERE d.id = v.id`,
          ...params,
        );
      }
    },
    { timeout: 60000 },
  );
};

/**
 * Recalcular saldos de todos los movimientos de un responsable
 * Usa la misma lógica que el frontend: Asignación → Gastos/Devoluciones (jerarquía)
 * CRÍTICO: Esta función debe mantener exactamente la misma lógica que calcularSaldosDetallados del frontend
 */
const recalcularSaldosResponsable = async (responsableId) => {
  try {
    // Tipo "Devolución a Rendir" por rol (no por id)
    const tipoDevolucionId = await obtenerIdTipoPorRolSinValidar('DEVOLUCION_A_RENDIR');
    // ========================================
    // PASO 1: Obtener todos los movimientos del responsable
    // ========================================
    const movimientos = await prisma.detMovsEntregaRendir.findMany({
      where: {
        responsableId: Number(responsableId),
        formaParteCalculoEntregaARendir: true,
      },
      include: {
        tipoMovimiento: {
          select: {
            categoria: { select: { codigoSistema: true } },
          },
        },
      },
      orderBy: [
        { fechaMovimiento: 'asc' },
        { id: 'asc' },
      ],
    });

    // ========================================
    // PASO 2: Separar asignaciones de gastos/devoluciones
    // ========================================
    const asignaciones = movimientos.filter(
      (mov) =>
        mov.asignacionOrigenId === null &&
        tipoTieneCategoriaConRol(mov.tipoMovimiento, 'GASTOS_A_RENDIR') // Categoría con rol GASTOS_A_RENDIR
    );

    // ========================================
    // PASO 3: Procesar cada asignación con sus movimientos
    // ========================================
    let SaldoInicial = 0;
    let SaldoFinal = 0;
    const cambios = [];

    for (const asignacion of asignaciones) {
      const asignacionId = Number(asignacion.id);

      // ========================================
      // PASO 3.1: Calcular saldos de la asignación
      // ========================================
      SaldoFinal = SaldoInicial + Number(asignacion.monto || 0);

      // Se acumula el cambio; se graba en lote al final (ver guardarCambiosSaldos)
      registrarCambioSaldo(cambios, asignacion, SaldoInicial, SaldoFinal);

      // Actualizar SaldoInicial para los movimientos de esta asignación
      SaldoInicial = SaldoFinal;

      // ========================================
      // PASO 3.2: Obtener gastos y devoluciones de esta asignación
      // ========================================
      const movimientosAsignacion = movimientos.filter(
        (mov) => Number(mov.asignacionOrigenId) === asignacionId
      );

      // Ordenar por fecha
      movimientosAsignacion.sort((a, b) => {
        const fechaA = new Date(a.fechaMovimiento);
        const fechaB = new Date(b.fechaMovimiento);
        if (fechaA.getTime() !== fechaB.getTime()) {
          return fechaA - fechaB;
        }
        return Number(a.id) - Number(b.id);
      });

      // ========================================
      // PASO 3.3: Procesar cada gasto o devolución
      // ========================================
      for (const movimiento of movimientosAsignacion) {
        const movimientoId = Number(movimiento.id);
        const esDevolucion = Number(movimiento.tipoMovimientoId) === tipoDevolucionId;

        // Calcular saldos según tipo de movimiento
        if (esDevolucion) {
          // DEVOLUCIÓN: SUMA al saldo
          SaldoFinal = SaldoInicial + Number(movimiento.monto || 0);
        } else {
          // GASTO: RESTA del saldo
          SaldoFinal = SaldoInicial - Number(movimiento.monto || 0);
        }

        registrarCambioSaldo(cambios, movimiento, SaldoInicial, SaldoFinal);

        // Actualizar SaldoInicial para el siguiente
        SaldoInicial = SaldoFinal;
      }
    }

    await guardarCambiosSaldos(cambios);

    return true;
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};


/**
 * Recalcular saldos de un responsable automáticamente
 * Se ejecuta después de crear/editar/eliminar movimientos
 */
const recalcularSaldosAutomatico = async (responsableId) => {
  try {
    // Tipo "Devolución a Rendir" por rol (no por id)
    const tipoDevolucionId = await obtenerIdTipoPorRolSinValidar('DEVOLUCION_A_RENDIR');
    // Obtener todos los movimientos del responsable que forman parte del cálculo
    const movimientos = await prisma.detMovsEntregaRendir.findMany({
      where: {
        responsableId: Number(responsableId),
        formaParteCalculoEntregaARendir: true,
      },
      orderBy: [
        { fechaMovimiento: 'asc' },
        { id: 'asc' }
      ],
    });

    if (movimientos.length === 0) return;

    // Separar asignaciones y gastos/devoluciones
    const asignaciones = movimientos.filter(
      m => m.asignacionOrigenId === null || Number(m.asignacionOrigenId) === 0
    );

    let SaldoInicial = 0;
    let SaldoFinal = 0;
    const cambios = [];

    // Procesar cada asignación con sus gastos
    for (const asignacion of asignaciones) {
      const asignacionId = Number(asignacion.id);

      // Calcular saldos de la asignación
      SaldoFinal = SaldoInicial + Number(asignacion.monto || 0);

      registrarCambioSaldo(cambios, asignacion, SaldoInicial, SaldoFinal);

      SaldoInicial = SaldoFinal;

      // Obtener gastos/devoluciones de esta asignación
      const gastosAsignacion = movimientos.filter(
        m => Number(m.asignacionOrigenId) === asignacionId
      );

      // Procesar cada gasto/devolución
      for (const gasto of gastosAsignacion) {
        const esDevolucion = Number(gasto.tipoMovimientoId) === tipoDevolucionId;

        if (esDevolucion) {
          SaldoFinal = SaldoInicial + Number(gasto.monto || 0);
        } else {
          SaldoFinal = SaldoInicial - Number(gasto.monto || 0);
        }

        registrarCambioSaldo(cambios, gasto, SaldoInicial, SaldoFinal);

        SaldoInicial = SaldoFinal;
      }
    }

    // Solo se graban los saldos que cambiaron, en lotes y en una transacción
    await guardarCambiosSaldos(cambios);
  } catch (error) {
    // console.error('Error en recalcularSaldosAutomatico:', error);
    // No lanzar error para no bloquear la operación principal
  }
};


/**
 * Liquidar una asignación (marcarla como liquidada y calcular saldo final)
 */
const liquidarAsignacion = async (
  asignacionId,
  usuarioId = null,
  permitirRegeneracion = false,
  urlLiquidacionPdf = null,
) => {
  try {
    // Validar que la asignación existe y es principal
    const asignacion = await prisma.detMovsEntregaRendir.findUnique({
      where: { id: Number(asignacionId) },
      select: {
        id: true,
        asignacionOrigenId: true,
        formaParteCalculoEntregaARendir: true,
        entregaARendirLiquidada: true,
      },
    });

    if (!asignacion) {
      throw new NotFoundError("Asignación no encontrada");
    }

    if (asignacion.asignacionOrigenId !== null) {
      throw new ValidationError(
        "Solo se pueden liquidar asignaciones principales",
      );
    }

    if (!asignacion.formaParteCalculoEntregaARendir) {
      throw new ValidationError(
        "La asignación no forma parte del cálculo de entrega a rendir",
      );
    }

    // ========================================
    // ✅ VALIDAR REGENERACIÓN SI YA ESTÁ LIQUIDADA
    // ========================================
    if (asignacion.entregaARendirLiquidada) {
      if (!permitirRegeneracion) {
        throw new ValidationError("La asignación ya está liquidada");
      }

      // ========================================
      // ✅ VERIFICAR PERMISO puedeReactivarDocs
      // ========================================
      if (!usuarioId) {
        throw new ValidationError(
          "Usuario no autenticado para regenerar liquidaciones",
        );
      }

      // Buscar el submódulo de rendicionGastos
      const submodulo = await prisma.submoduloSistema.findFirst({
        where: {
          ruta: "rendicionGastos",
          activo: true,
        },
        select: { id: true, nombre: true },
      });

      if (!submodulo) {
        throw new ValidationError(
          "Submódulo de Rendición de Gastos no encontrado",
        );
      }

      // Verificar si el usuario es superusuario
      const usuario = await prisma.usuario.findUnique({
        where: { id: usuarioId },
        select: { esSuperUsuario: true },
      });

      let tienePermiso = false;

      if (usuario?.esSuperUsuario) {
        tienePermiso = true;
      } else {
        // Buscar acceso del usuario al submódulo
        const acceso = await prisma.accesosUsuario.findFirst({
          where: {
            usuarioId,
            submoduloId: submodulo.id,
            activo: true,
          },
          select: {
            puedeReactivarDocs: true,
          },
        });

        if (!acceso) {
          throw new ValidationError(
            `No tiene acceso al módulo '${submodulo.nombre}'`,
          );
        }

        tienePermiso = acceso.puedeReactivarDocs;
      }

      if (!tienePermiso) {
        throw new ValidationError(
          'No tiene permiso para regenerar liquidaciones. Se requiere el permiso "Reactivar Documentos".',
        );
      }
    }

    // ========================================
    // ✅ OBTENER DATOS DE LA ASIGNACIÓN ACTUAL
    // ========================================
    const asignacionActual = await prisma.detMovsEntregaRendir.findUnique({
      where: { id: Number(asignacionId) },
      select: {
        responsableId: true,
      },
    });

    if (!asignacionActual) {
      throw new NotFoundError("Asignación no encontrada para obtener datos");
    }

    // ========================================
    // ✅ RECALCULAR TODOS LOS SALDOS DEL RESPONSABLE
    // ========================================
    // CRÍTICO: Usar la misma lógica que el frontend (Asignación → Gastos/Devoluciones)
    // Esto garantiza que los saldos sean exactamente iguales en frontend y backend
    await recalcularSaldosResponsable(asignacionActual.responsableId);

    // ========================================
    // ✅ OBTENER SALDOS RECALCULADOS DE LA ASIGNACIÓN
    // ========================================
    const asignacionRecalculada = await prisma.detMovsEntregaRendir.findUnique({
      where: { id: Number(asignacionId) },
      select: {
        saldoInicialAsignacion: true,
        saldoFinalAsignacion: true,
      },
    });

    const saldoInicialRecalculado = Number(asignacionRecalculada.saldoInicialAsignacion || 0);
    const saldoFinalRecalculado = Number(asignacionRecalculada.saldoFinalAsignacion || 0);

    // ========================================
    // ✅ ACTUALIZAR LA ASIGNACIÓN CON TODOS LOS CAMPOS
    // ========================================
    const dataActualizacion = {
      entregaARendirLiquidada: true,
      fechaLiquidacionEntregaARendir: new Date(),
      saldoInicialAsignacion: saldoInicialRecalculado,
      saldoFinalAsignacion: saldoFinalRecalculado,
      actualizadoEn: new Date(),
    };

    if (usuarioId) {
      dataActualizacion.actualizadoPorId = usuarioId;
    }

    if (urlLiquidacionPdf) {
      dataActualizacion.urlLiquidacionEntregaARendir = urlLiquidacionPdf;
    }

    const asignacionActualizada = await prisma.detMovsEntregaRendir.update({
      where: { id: Number(asignacionId) },
      data: dataActualizacion,
    });

    return asignacionActualizada;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};



/**
 * Asigna un centro de costo a múltiples movimientos de forma masiva
 * Utiliza updateMany para actualizar todos los registros en una sola transacción
 * 
 * @param {number} centroCostoId - ID del centro de costo a asignar
 * @param {Array<number>} movimientosIds - Array de IDs de movimientos a actualizar
 * @returns {Promise<Object>} Objeto con success, count y message
 * @throws {DatabaseError} Si ocurre un error de base de datos
 */
const asignarCentroCostoMasivo = async (centroCostoId, movimientosIds) => {
  try {
    const resultado = await prisma.detMovsEntregaRendir.updateMany({
      where: {
        id: {
          in: movimientosIds.map(id => Number(id))
        }
      },
      data: {
        centroCostoId: Number(centroCostoId)
      }
    });

    return {
      success: true,
      count: resultado.count,
      message: `${resultado.count} movimientos actualizados correctamente`
    };
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

/**
 * Asigna un activo a múltiples movimientos de forma masiva
 * Actualiza el campo activoAfectoId en todos los movimientos seleccionados
 * Utiliza updateMany para operación atómica en base de datos
 * 
 * @param {number} activoId - ID del activo a asignar
 * @param {Array<number>} movimientosIds - Array de IDs de movimientos a actualizar
 * @returns {Promise<Object>} Objeto con success, count y message indicando cantidad de registros actualizados
 * @throws {DatabaseError} Si ocurre un error de base de datos (código P*)
 * 
 * @example
 * const resultado = await asignarActivoMasivo(5, [1, 2, 3]);
 * // { success: true, count: 3, message: "3 movimientos actualizados correctamente" }
 */
const asignarActivoMasivo = async (activoId, movimientosIds) => {
  try {
    // Validar que el activo existe antes de asignar
    const activo = await prisma.activo.findUnique({
      where: { id: Number(activoId) }
    });

    if (!activo) {
      throw new ValidationError("El activo especificado no existe");
    }

    // Actualizar todos los movimientos seleccionados en una sola operación
    const resultado = await prisma.detMovsEntregaRendir.updateMany({
      where: {
        id: {
          in: movimientosIds.map(id => Number(id))
        }
      },
      data: {
        activoAfectoId: Number(activoId)
      }
    });

    return {
      success: true,
      count: resultado.count,
      message: `${resultado.count} movimiento(s) actualizado(s) con activo correctamente`
    };
  } catch (err) {
    // Manejo de errores de Prisma (códigos P*)
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos al asignar activo", err.message);
    throw err;
  }
};


/**
 * Generar documentos financieros automáticamente desde DetMovsEntregaRendir
 * Genera: OrdenCompra → CuentaPorPagar → Pago → 2 Asientos Contables
 */
/**
 * Gasto urgente: su origen es el módulo COMPRAS con documento 0 (pendiente). Cuando existe la Orden de Compra
 * (generada o vinculada), el origen del movimiento pasa a apuntar a ella. Los demás movimientos conservan su origen.
 */
async function vincularOrigenConOrdenCompra(db, detMov, ordenCompraId, ordenCompraReemplazadaId = null) {
  const documentoActual = Number(detMov.documentoOrigenId);
  const modulo = await db.moduloSistema.findUnique({ where: { id: detMov.moduloOrigenId }, select: { modeloDocumentoOrigen: true } });
  // Origen propio (TESORERÍA, el movimiento apunta a sí mismo): al existir la compra el origen pasa a COMPRAS + la OC
  if (modulo?.modeloDocumentoOrigen === "DetMovsEntregaRendir" && documentoActual === Number(detMov.id)) {
    const moduloCompras = await db.moduloSistema.findFirst({ where: { modeloDocumentoOrigen: "OrdenCompra", activo: true }, select: { id: true } });
    if (!moduloCompras) return;
    await db.detMovsEntregaRendir.update({ where: { id: detMov.id }, data: { moduloOrigenId: moduloCompras.id, documentoOrigenId: BigInt(ordenCompraId) } });
    return;
  }
  // Pendiente (0) o apuntando a la OC que se regeneró (acción C): en ambos casos pasa a la OC vigente
  if (documentoActual !== 0 && !(ordenCompraReemplazadaId && documentoActual === Number(ordenCompraReemplazadaId))) return;
  if (modulo?.modeloDocumentoOrigen !== "OrdenCompra") return;
  await db.detMovsEntregaRendir.update({ where: { id: detMov.id }, data: { documentoOrigenId: BigInt(ordenCompraId) } });
}

async function generarDocumentosFinancieros(detMovId, accionOcExistente = null, esGastoDirecto = false) {
  const detMov = await prisma.detMovsEntregaRendir.findUnique({
    where: { id: Number(detMovId) },
    include: {
      asignacionOrigen: true,
      responsable: true,
      entidadComercial: true,
      tipoDocumento: true,
      producto: true,
      centroCosto: true,
      moneda: true,
      empresa: true,
      activoAfecto: {
        include: {
          tipo: true,
        },
      },
    },
  });

  if (!detMov) {
    throw new NotFoundError('Movimiento de entrega a rendir no encontrado');
  }

  // Solo aplica a gastos de una entrega a rendir; las asignaciones (sin asignación origen) no generan documentos
  // En modo gasto directo se permite generar documentos sin asignación origen.
  if (!esGastoDirecto && !(Number(detMov.asignacionOrigenId) > 0)) {
    throw new ValidationError('Solo se pueden generar documentos para gastos asociados a una asignación de entrega a rendir');
  }

  // Determinar si es operación gerencial (sin factura)
  const esGerencial = detMov.operacionSinFactura === true;

  if (!detMov.entidadComercialId) {
    throw new ValidationError('Debe especificar un proveedor');
  }

  // Solo validar comprobante si NO es operación sin factura
  if (!esGerencial) {
    if (!detMov.tipoDocumentoId) {
      throw new ValidationError('Debe especificar el tipo de comprobante');
    }

    if (!detMov.numeroSerieComprobante || !detMov.numeroCorrelativoComprobante) {
      throw new ValidationError('Debe ingresar serie y correlativo del comprobante');
    }
  }

  if (!detMov.monto || detMov.monto <= 0) {
    throw new ValidationError('El monto debe ser mayor a cero');
  }

  if (!detMov.productoId) {
    throw new ValidationError('Debe especificar un producto/servicio');
  }

  if (!detMov.centroCostoId) {
    throw new ValidationError('Debe especificar un centro de costo');
  }

  const submodulo = { id: 134 }; // Rendición de Gastos

  // ═══════════════════════════════════════════════════════════════
  // BIFURCACIÓN GERENCIAL / FISCAL: búsqueda de OC existente (anti-duplicado)
  // Si la OC ya existe NO se borra ni se regenera nada: solo se actualizan
  // la trazabilidad (origen, activo) y la URL del comprobante.
  // ═══════════════════════════════════════════════════════════════
  let whereOrdenCompraExistente;
  if (esGerencial) {
    // GERENCIAL (sin comprobante): se identifica por su ORIGEN en Rendición de Gastos
    // + proveedor. El activo solo participa si el gasto lo tiene.
    whereOrdenCompraExistente = {
      esGerencial: true,
      submoduloOrigenId: submodulo.id,
      procesoOrigenId: Number(detMovId),
      proveedorId: detMov.entidadComercialId,
      ...(detMov.activoAfectoId ? { activoAfectoId: detMov.activoAfectoId } : {}),
    };
  } else {
    // FISCAL (con comprobante): se identifica por el COMPROBANTE recibido del proveedor.
    // fechaFacturacion se compara por día completo (UTC), no por la hora exacta.
    const inicioDia = new Date(detMov.fechaMovimiento);
    inicioDia.setUTCHours(0, 0, 0, 0);
    const finDia = new Date(inicioDia);
    finDia.setUTCDate(finDia.getUTCDate() + 1);
    whereOrdenCompraExistente = {
      empresaId: detMov.empresaId,
      tipoDocumentoFinalId: detMov.tipoDocumentoId,
      numSerieDocFinal: detMov.numeroSerieComprobante,
      numCorreDocFinal: detMov.numeroCorrelativoComprobante,
      proveedorId: detMov.entidadComercialId,
      fechaFacturacion: { gte: inicioDia, lt: finDia },
    };
  }

  const ordenCompraExistente = await prisma.ordenCompra.findFirst({
    where: whereOrdenCompraExistente,
  });

  // Los datos vacíos del gasto no sobrescriben lo ya registrado en la OC.
  const datosReferenciasOC = {
    submoduloOrigenId: submodulo.id,
    procesoOrigenId: Number(detMovId),
    ...(detMov.activoAfectoId ? { activoAfectoId: detMov.activoAfectoId } : {}),
    ...(detMov.urlComprobanteMovimiento ? { urlOrdenCompraPdf: detMov.urlComprobanteMovimiento } : {}),
  };
  let ordenCompraVinculada = null;  // Acción B: OC existente sobre la que se completa lo faltante
  let ordenCompraARegenerar = null; // Acción C (solo gerencial): OC existente que se elimina y se vuelve a generar

  if (ordenCompraExistente) {
    const cuentaPorPagarExistente = await prisma.cuentaPorPagar.findFirst({
      where: { ordenCompraId: ordenCompraExistente.id },
    });
    const cantidadPagos = cuentaPorPagarExistente
      ? await prisma.pagoCuentaPorPagar.count({ where: { cuentaPorPagarId: cuentaPorPagarExistente.id } })
      : 0;

    // Sin acción elegida: se devuelve el detalle para que el usuario decida (el frontend muestra el diálogo)
    if (!accionOcExistente) {
      const cantidadAsientos = await prisma.asientoContable.count({
        where: { ordenesCompra: { some: { id: ordenCompraExistente.id } } },
      });
      return {
        success: true,
        requiereDecision: true,
        codigo: 'OC_EXISTENTE',
        esGerencial,
        opciones: esGerencial ? ['A', 'B', 'C'] : ['A', 'B'],
        ordenCompra: {
          id: ordenCompraExistente.id,
          numeroDocumento: ordenCompraExistente.numeroDocumento,
          total: ordenCompraExistente.total,
          fechaDocumento: ordenCompraExistente.fechaDocumento,
          proveedor: detMov.entidadComercial?.razonSocial || null,
        },
        tiene: {
          cuentaPorPagar: !!cuentaPorPagarExistente,
          pago: cantidadPagos > 0,
          asientos: cantidadAsientos > 0,
        },
      };
    }

    if (!['A', 'B', 'C'].includes(accionOcExistente) || (accionOcExistente === 'C' && !esGerencial)) {
      throw new ValidationError('Acción no válida para la Orden de Compra existente');
    }

    if (accionOcExistente === 'A') {
      // ACCIÓN A: solo referencias, no se genera nada más
      await prisma.$transaction([
        prisma.ordenCompra.update({
          where: { id: ordenCompraExistente.id },
          data: datosReferenciasOC,
        }),
        prisma.detMovsEntregaRendir.update({
          where: { id: Number(detMovId) },
          data: { validadoTesoreria: true, fechaValidacionTesoreria: detMov.fechaMovimiento },
        }),
      ]);
      await vincularOrigenConOrdenCompra(prisma, detMov, ordenCompraExistente.id);

      return {
        success: true,
        ordenCompraExistente: true,
        message: `La Orden de Compra ${ordenCompraExistente.numeroDocumento} ya existía: solo se actualizaron sus referencias.`,
        documentosGenerados: {
          ordenCompra: { id: ordenCompraExistente.id, total: ordenCompraExistente.total },
        },
      };
    }

    if (accionOcExistente === 'B') {
      ordenCompraVinculada = ordenCompraExistente;
    } else {
      // ACCIÓN C: protección. Solo puede existir el pago automático generado por este proceso;
      // cualquier otro pago registrado en la CxP bloquea la regeneración.
      const otrosPagos = cuentaPorPagarExistente
        ? await prisma.pagoCuentaPorPagar.count({
            where: {
              cuentaPorPagarId: cuentaPorPagarExistente.id,
              OR: [
                { observaciones: null },
                { observaciones: { not: `PAGO DESDE RENDICIÓN DE GASTOS - MOV-${detMovId}` } },
              ],
            },
          })
        : 0;
      if (otrosPagos > 0) {
        throw new ValidationError('No se puede regenerar: la cuenta por pagar tiene pagos registrados');
      }
      ordenCompraARegenerar = ordenCompraExistente;
    }
  }

  // Obtener porcentajes de impuestos de la empresa
  const empresa = await prisma.empresa.findUnique({
    where: { id: detMov.empresaId },
    select: {
      porcentajeIgv: true,
    },
  });

  if (!empresa) {
    throw new NotFoundError('Empresa no encontrada');
  }

  const porcentajeIGV = Number(empresa.porcentajeIgv || 18);

  // Recibo por Honorarios: id 3 del catálogo (el 12 es Comprobante de Retención)
  const esReciboHonorarios = Number(detMov.tipoDocumentoId) === Number(TIPO_DOC_ID.RECIBO_HONORARIOS);

  // El monto del gasto YA INCLUYE impuestos, debemos desagregar
  const montoTotal = Number(detMov.monto);
  let subtotal;
  let igv;
  let total;
  let porcentajeIGVAplicado;

  if (esGerencial) {
    // Sin factura: monto es neto (exonerado, sin impuestos)
    subtotal = montoTotal;
    igv = 0;
    total = montoTotal;
    porcentajeIGVAplicado = 0;
  } else if (esReciboHonorarios) {
    // Recibo por Honorarios: el usuario escribe el total del recibo y no se desagrega nada.
    // Los montos de rendición no superan el mínimo de retención de 4ta, por eso aquí no se retiene.
    subtotal = montoTotal;
    igv = 0; // Honorarios no tienen IGV
    total = montoTotal;
    porcentajeIGVAplicado = 0;
  } else {
    // Con factura: desagregar IGV del monto total
    subtotal = montoTotal / (1 + porcentajeIGV / 100);
    igv = montoTotal - subtotal;
    total = montoTotal;
    porcentajeIGVAplicado = porcentajeIGV;
  }


  // Obtener cuentas contables para asientos (el producto ya está incluido en detMov)
  if (!detMov.producto) {
    throw new ValidationError('El movimiento no tiene producto asignado');
  }
  if (!detMov.producto.cuentaComprasId) {
    throw new ValidationError(`El producto "${detMov.producto.descripcionArmada || detMov.producto.descripcionBase || detMov.productoId}" no tiene cuenta de compras asignada`);
  }
  const producto = detMov.producto;

  const centroCosto = await prisma.centroCosto.findUnique({
    where: { id: detMov.centroCostoId },
    select: { cuentaContableId: true },
  });

  if (!centroCosto || !centroCosto.cuentaContableId) {
    throw new ValidationError('El centro de costo no tiene cuenta contable asignada');
  }

  // Determinar cuentas según moneda (siguiendo patrón de ordenCompra.service.js)
  const codigoCuentaEntregasRendir = Number(detMov.monedaId) === 1 ? "141301" : "141302";
  const codigoCuentaFacturasPorPagar = Number(detMov.monedaId) === 1 ? "421201" : "421202";

  // Obtener cuentas contables desde PlanCuentasContable
  const cuentaEntregasRendir = await prisma.planCuentasContable.findFirst({
    where: {
      codigoCuenta: codigoCuentaEntregasRendir,
      activo: true,
    },
  });

  if (!cuentaEntregasRendir) {
    throw new NotFoundError(`Cuenta contable ${codigoCuentaEntregasRendir} no encontrada`);
  }

  const cuentaFacturasPorPagar = await prisma.planCuentasContable.findFirst({
    where: {
      codigoCuenta: codigoCuentaFacturasPorPagar,
      activo: true,
    },
  });

  if (!cuentaFacturasPorPagar) {
    throw new NotFoundError(`Cuenta contable ${codigoCuentaFacturasPorPagar} no encontrada`);
  }

  const cuentaIGV = await prisma.planCuentasContable.findFirst({
    where: {
      codigoCuenta: { startsWith: "40111" },
      activo: true,
    },
  });

  if (!cuentaIGV) {
    throw new NotFoundError('Cuenta contable IGV (40111x) no encontrada');
  }

  const cuenta791101 = await prisma.planCuentasContable.findFirst({
    where: {
      codigoCuenta: "791101",
      activo: true,
    },
  });

  if (!cuenta791101) {
    throw new NotFoundError('Cuenta contable 791101 (Cargas Imputables) no encontrada');
  }

  // Determinar tipo de documento para la Orden de Compra
  // La numeración interna de la OC siempre es tipo 17 (Orden de Compra), sea gerencial o fiscal
  const tipoDocumentoIdOC = 17;
  // Buscar tipos de libro contable SUNAT
  const tipoLibroDiario = await prisma.tipoLibroContableSunat.findFirst({
    where: { codigoSunat: '05', activo: true },
  });

  const tipoLibroCompras = await prisma.tipoLibroContableSunat.findFirst({
    where: { codigoSunat: '08', activo: true },
  });

  if (!tipoLibroDiario || !tipoLibroCompras) {
    throw new NotFoundError('Tipos de libro contable SUNAT no encontrados');
  }

  // Buscar serie "002" para el tipo de documento y empresa
  const serieDoc = await prisma.serieDoc.findFirst({
    where: {
      empresaId: detMov.empresaId,
      tipoDocumentoId: tipoDocumentoIdOC,
      activo: true,
      serie: '002',
    },
  });

  if (!serieDoc) {
    throw new NotFoundError(`Serie "002" no encontrada para tipo documento ${tipoDocumentoIdOC} y empresa ${detMov.empresaId}`);
  }

  const [estadoOCAprobado, estadoCxPPendiente, estadoCxPPagado, estadoAsientoPendiente] = await Promise.all([
    prisma.estadoMultiFuncion.findFirst({ where: { id: ESTADO_ORDEN_COMPRA.APROBADO } }),
    prisma.estadoMultiFuncion.findFirst({ where: { id: ESTADO_CUENTA_POR_PAGAR.PENDIENTE } }),
    prisma.estadoMultiFuncion.findFirst({ where: { id: ESTADO_CUENTA_POR_PAGAR.PAGADO } }),
    prisma.estadoMultiFuncion.findFirst({ where: { id: ESTADO_ASIENTO_CONTABLE.PENDIENTE } }),
  ]);

  const medioPagoEfectivo = await prisma.medioPago.findFirst({ where: { id: 4 } }); // 4 = Efectivo
  if (!medioPagoEfectivo) {
    throw new NotFoundError('Medio de pago "Efectivo" no encontrado');
  }


  const periodoActual = await prisma.periodoContable.findFirst({
    where: {
      empresaId: detMov.empresaId,
      fechaInicio: { lte: detMov.fechaMovimiento },
      fechaFin: { gte: detMov.fechaMovimiento },
    },
  });

  // AsientoContable.periodoContableId es obligatorio: sin período no se puede generar nada
  if (!periodoActual) {
    throw new ValidationError(
      `No existe un período contable para la fecha ${new Date(detMov.fechaMovimiento).toLocaleDateString('es-PE', { timeZone: 'UTC' })} en la empresa del gasto. Cree el período contable e intente nuevamente.`,
    );
  }

  // La unidad de negocio se hereda del documento de origen del gasto (si no se puede determinar, la OC queda sin unidad)
  const { unidadNegocioId } = await resolverUnidadNegocioOrigen(detMov);

  const resultado = await prisma.$transaction(async (tx) => {
    // ═══════════════════════════════════════════════════════
    // FASE 1: ORDEN DE COMPRA (crear, vincular o regenerar según la acción elegida por el usuario)
    // ═══════════════════════════════════════════════════════

    // ACCIÓN C (solo GERENCIAL): eliminar lo generado antes por Rendición de Gastos y volver a generar
    if (ordenCompraARegenerar) {
      const cuentaPorPagarPrevia = await tx.cuentaPorPagar.findFirst({
        where: { ordenCompraId: ordenCompraARegenerar.id },
      });
      const pagosPrevios = cuentaPorPagarPrevia
        ? await tx.pagoCuentaPorPagar.findMany({ where: { cuentaPorPagarId: cuentaPorPagarPrevia.id } })
        : [];
      const asientosPrevios = await tx.asientoContable.findMany({
        where: {
          submoduloOrigenId: submodulo.id,
          OR: [
            { procesoOrigenId: Number(detMovId) },
            ...(pagosPrevios.length > 0 ? [{ procesoOrigenId: { in: pagosPrevios.map(p => p.id) } }] : []),
          ],
        },
      });

      for (const asiento of asientosPrevios) {
        await tx.detalleAsientoContable.deleteMany({ where: { asientoContableId: asiento.id } });
      }
      if (asientosPrevios.length > 0) {
        await tx.asientoContable.deleteMany({ where: { id: { in: asientosPrevios.map(a => a.id) } } });
      }
      if (pagosPrevios.length > 0) {
        await tx.pagoCuentaPorPagar.deleteMany({ where: { cuentaPorPagarId: cuentaPorPagarPrevia.id } });
      }
      if (cuentaPorPagarPrevia) {
        await tx.cuentaPorPagar.delete({ where: { id: cuentaPorPagarPrevia.id } });
      }
      await tx.detalleOrdenCompra.deleteMany({ where: { ordenCompraId: ordenCompraARegenerar.id } });
      await tx.ordenCompra.delete({ where: { id: ordenCompraARegenerar.id } });
    }

    let ordenCompra;
    if (ordenCompraVinculada) {
      // ACCIÓN B: se reutiliza la OC existente (sin consumir correlativo) y se completa lo que falte
      ordenCompra = await tx.ordenCompra.update({
        where: { id: ordenCompraVinculada.id },
        data: {
          ...datosReferenciasOC,
          periodoContableId: ordenCompraVinculada.periodoContableId ?? periodoActual.id,
        },
      });
      // Los asientos se calculan con los importes reales de la OC vinculada
      subtotal = Number(ordenCompra.subtotal ?? subtotal);
      igv = Number(ordenCompra.totalIGV ?? igv);
      total = Number(ordenCompra.total ?? total);
    } else {
    // Obtener tipo de cambio
    const tipoCambioFinal = await validarTipoCambio(
      null,
      detMov.fechaMovimiento
    );

    // Generar correlativo para la Orden de Compra
    const nuevoCorrelativoOC = Number(serieDoc.correlativo) + 1;
    const numSerieOC = String(serieDoc.serie).padStart(serieDoc.numCerosIzqSerie || 0, '0');
    const numCorreDocFormateado = String(nuevoCorrelativoOC).padStart(serieDoc.numCerosIzqCorre || 6, '0');
    const numeroDocumentoOC = `${numSerieOC}-${numCorreDocFormateado}`;

    // Actualizar correlativo de la serie
    await tx.serieDoc.update({
      where: { id: serieDoc.id },
      data: { correlativo: nuevoCorrelativoOC },
    });

    ordenCompra = await tx.ordenCompra.create({
      data: {
        empresaId: detMov.empresaId,
        tipoDocumentoId: tipoDocumentoIdOC,
        serieDocId: serieDoc.id,
        numSerieDoc: numSerieOC,
        numCorreDoc: numCorreDocFormateado,
        numeroDocumento: numeroDocumentoOC,
        proveedorId: detMov.entidadComercialId,
        formaPagoId: 1,
        fechaDocumento: detMov.fechaMovimiento,
        fechaContable: detMov.fechaMovimiento,
        estadoId: estadoOCAprobado.id,
        monedaId: detMov.monedaId,
        tipoCambio: tipoCambioFinal,
        centroCostoId: detMov.centroCostoId,
        observaciones: esGerencial
          ? `GASTO GERENCIAL SIN FACTURA - RENDICIÓN DE GASTOS - MOV-${detMovId}`
          : detMov.descripcion || `GENERADO DESDE RENDICIÓN DE GASTOS - MOV-${detMovId}`,
        subtotal,
        totalIGV: igv,
        total,
        porcentajeIGV: esGerencial ? 0 : porcentajeIGVAplicado,
        esExoneradoAlIGV: esGerencial,
        urlOrdenCompraPdf: detMov.urlComprobanteMovimiento || null,
        tipoDocumentoFinalId: esGerencial ? null : detMov.tipoDocumentoId,
        numSerieDocFinal: esGerencial ? null : detMov.numeroSerieComprobante,
        numCorreDocFinal: esGerencial ? null : detMov.numeroCorrelativoComprobante,
        numeroDocumentoFinal: esGerencial ? null : `${detMov.numeroSerieComprobante}-${detMov.numeroCorrelativoComprobante}`,
        comprobanteRecibido: !esGerencial,
        fechaRecepcionComprobante: esGerencial ? null : detMov.fechaMovimiento,
        fechaFacturacion: detMov.fechaMovimiento,
        fechaVencimiento: detMov.fechaMovimiento,
        facturado: true,
        esGerencial: esGerencial,
        periodoContableId: periodoActual?.id,
        submoduloOrigenId: submodulo.id,
        procesoOrigenId: Number(detMovId),
        activoAfectoId: detMov.activoAfectoId || null,
        unidadNegocioId,
      },
    });

    // La línea nace con la detracción sugerida por el producto (la OC se genera sola, sin que el usuario elija el tipo)
    const detraccionProducto = (await detraccionesDeProductos(tx, [detMov.productoId])).get(String(detMov.productoId));

    await tx.detalleOrdenCompra.create({
      data: {
        ordenCompraId: ordenCompra.id,
        productoId: detMov.productoId,
        cantidad: 1,
        precioUnitario: subtotal,
        subtotal,
        centroCostoId: detMov.centroCostoId,
        observaciones: detMov.descripcion,
        cantidadCompra: 1,
        precioUnitarioCompra: subtotal,
        ...detraccionProducto,
      },
    });
    }

    // Gasto urgente: el origen del movimiento pasa a ser la Orden de Compra generada o vinculada
    await vincularOrigenConOrdenCompra(tx, detMov, ordenCompra.id, ordenCompraARegenerar?.id);

    // ACCIÓN B: se reutiliza la CxP de la OC vinculada si ya existe; si no, se crea
    let cuentaPorPagar = ordenCompraVinculada
      ? await tx.cuentaPorPagar.findFirst({ where: { ordenCompraId: ordenCompra.id } })
      : null;
    if (!cuentaPorPagar) cuentaPorPagar = await tx.cuentaPorPagar.create({
      data: {
        ordenCompraId: ordenCompra.id,
        empresaId: ordenCompra.empresaId,
        proveedorId: ordenCompra.proveedorId,
        numeroOrdenCompra: ordenCompra.numeroDocumento,
        fechaEmision: ordenCompra.fechaDocumento,
        fechaVencimiento: ordenCompra.fechaVencimiento || ordenCompra.fechaDocumento,
        montoTotal: ordenCompra.total,
        montoPagado: 0,
        saldoPendiente: ordenCompra.total,
        tieneDetraccion: ordenCompra.aplicaDetraccion ?? false,
        montoDetraccionTotal: ordenCompra.montoDetraccion ?? 0,
        porcentajeDetraccion: ordenCompra.porcentajeDetraccion,
        tieneRetencion: ordenCompra.aplicaRetencion ?? false,
        montoRetencionTotal: ordenCompra.montoRetencion ?? 0,
        porcentajeRetencion: ordenCompra.porcentajeRetencion,
        tienePercepcion: ordenCompra.aplicaPercepcion ?? false,
        montoPercepcionTotal: ordenCompra.montoPercepcion ?? 0,
        porcentajePercepcion: ordenCompra.porcentajePercepcion,
        monedaId: ordenCompra.monedaId,
        esContado: true,
        estadoId: estadoCxPPendiente.id,
        creadoPor: ordenCompra.creadoPor,
        observaciones: ordenCompra.observaciones,
        fechaContable: ordenCompra.fechaContable,
        periodoContableId: ordenCompra.periodoContableId ?? periodoActual.id,
        esGerencial: ordenCompra.esGerencial,
      },
    });

    let pago = null;
    if (!esGastoDirecto) {
      pago = ordenCompraVinculada
        ? await tx.pagoCuentaPorPagar.findFirst({ where: { cuentaPorPagarId: cuentaPorPagar.id } })
        : null;
      const pagoYaExistia = !!pago;
      if (!pago) pago = await tx.pagoCuentaPorPagar.create({
        data: {
          cuentaPorPagarId: cuentaPorPagar.id,
          empresaId: cuentaPorPagar.empresaId,
          fechaPago: cuentaPorPagar.fechaEmision,
          montoPagado: cuentaPorPagar.montoTotal,
          monedaPagoId: cuentaPorPagar.monedaId,
          monedaDeudaId: cuentaPorPagar.monedaId,
          tipoCambio: ordenCompra.tipoCambio,
          montoAplicadoDeuda: cuentaPorPagar.montoTotal,
          medioPagoId: medioPagoEfectivo.id,
          // Sin banco ni cuenta corriente: el responsable paga directamente y asignar una cuenta alteraría su saldo
          bancoId: null,
          cuentaBancariaId: null,
          observaciones: `PAGO DESDE RENDICIÓN DE GASTOS - MOV-${detMovId}`,
          fechaContable: cuentaPorPagar.fechaContable,
          periodoContableId: periodoActual.id,
          tieneDetraccion: false,
          montoDetraccion: 0,
          tieneRetencion: false,
          montoRetencion: 0,
          tienePercepcion: false,
          montoPercepcion: 0,
          creadoPor: Number(1),
        },
      });

      // Solo se cancela la CxP cuando el pago se generó aquí (si ya había pago se respeta su estado)
      if (!pagoYaExistia) await tx.cuentaPorPagar.update({
        where: { id: cuentaPorPagar.id },
        data: {
          montoPagado: total,
          saldoPendiente: 0,
          estadoId: estadoCxPPagado.id,
        },
      });
    }

    // ═══════════════════════════════════════════════════════
    // CREAR ASIENTOS CONTABLES
    // ═══════════════════════════════════════════════════════

    let asientoPago;

    // ACCIÓN B: si la OC vinculada ya tiene asientos no se duplican
    const asientosYaExisten = ordenCompraVinculada
      ? (await tx.asientoContable.count({ where: { ordenesCompra: { some: { id: ordenCompra.id } } } })) > 0
      : false;

    if (asientosYaExisten) {
      // Nada que crear: los asientos existentes se respetan
    } else if (esGerencial) {
      // SIN FACTURA: 1 Asiento. Gasto de una entrega a rendir: 4 líneas (gasto / entrega a rendir + destino).
      // GASTO DIRECTO (urgente o solicitado por el responsable): SOLO las 2 líneas de DESTINO. El gasto contra caja/banco lo
      // registra el asiento del PAGO desde Tesorería (DEBE cuenta del producto / HABER caja o banco); si aquí se cargara también
      // el gasto contra 421201, el gasto quedaría duplicado y 421201 sin cancelar.
      const ultimoAsiento = await tx.asientoContable.findFirst({
        where: {
          empresaId: detMov.empresaId,
          periodoContableId: periodoActual?.id,
        },
        orderBy: { correlativo: 'desc' },
      });

      const nuevoCorrelativo = ultimoAsiento ? ultimoAsiento.correlativo + 1 : 1;
      const numeroAsiento = `ASI-${new Date(detMov.fechaMovimiento).getFullYear()}-${String(nuevoCorrelativo).padStart(6, '0')}`;

      asientoPago = await tx.asientoContable.create({
        data: {
          empresaId: ordenCompra.empresaId,
          periodoContableId: ordenCompra.periodoContableId,
          numeroAsiento: numeroAsiento,
          correlativo: nuevoCorrelativo,
          tipoLibro: 'GERENCIAL',
          tipoLibroId: tipoLibroDiario.id,
          esGerencial: true,
          fechaAsiento: ordenCompra.fechaContable,
          glosa: esGastoDirecto
            ? `GASTO GERENCIAL DIRECTO - ${detMov.descripcion || ''} - MOV-${detMovId}`
            : `PAGO SIN FACTURA - ${detMov.descripcion || ''} - MOV-${detMovId}`,
          totalDebe: esGastoDirecto ? ordenCompra.total : ordenCompra.total * 2,
          totalHaber: esGastoDirecto ? ordenCompra.total : ordenCompra.total * 2,
          diferencia: 0,
          estaCuadrado: true,
          monedaId: ordenCompra.monedaId,
          tipoCambio: ordenCompra.tipoCambio,
          estadoId: estadoAsientoPendiente.id,
          origenAsiento: 'AUTOMATICO',
          submoduloOrigenId: ordenCompra.submoduloOrigenId,
          procesoOrigenId: Number(detMovId),
          ordenesCompra: {
            connect: { id: ordenCompra.id },
          },
        },
      });

      const esMonedaExtranjera = Number(ordenCompra.monedaId) !== 1;
      const totalPEN = esMonedaExtranjera ? ordenCompra.total * Number(ordenCompra.tipoCambio) : ordenCompra.total;
      const totalExtranjero = esMonedaExtranjera ? ordenCompra.total : null;

      // Líneas de gasto y contrapartida: solo en gastos de entrega a rendir (en gasto directo las registra el pago)
      const lineasGasto = esGastoDirecto
        ? []
        : [
          {
            asientoContableId: asientoPago.id,
            numeroLinea: 1,
            planCuentaId: producto.cuentaComprasId,
            debe: totalPEN,
            haber: 0,
            glosa: 'PAGO',
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: totalExtranjero,
            haberMonedaExtranjera: null,
            submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
            procesoOrigenLineaId: BigInt(detMovId),
          },
          {
            asientoContableId: asientoPago.id,
            numeroLinea: 2,
            planCuentaId: cuentaEntregasRendir.id,
            debe: 0,
            haber: totalPEN,
            glosa: 'PAGO',
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: null,
            haberMonedaExtranjera: totalExtranjero,
            submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
            procesoOrigenLineaId: BigInt(detMovId),
          },
        ];
      const lineaDestino = lineasGasto.length;

      // Segundo asiento de la compra sin factura:
      //  - Producto SIN existencias (gasto, servicio): DESTINO del costo al centro de costo (DEBE cuenta del centro / HABER 791101).
      //  - Producto CON existencias (tiene cuenta de inventario y de variación, p. ej. materia prima o mercadería): la compra ingresa
      //    al inventario, así que va DEBE 24x existencias / HABER 61x variación de existencias. Cargar además el destino de costo
      //    registraría como consumido algo que sigue en el almacén.
      const ingresaAExistencias = Boolean(producto.cuentaInventarioId && producto.cuentaVariacionId);
      const cuentaSegundoDebe = ingresaAExistencias ? producto.cuentaInventarioId : centroCosto.cuentaContableId;
      const cuentaSegundoHaber = ingresaAExistencias ? producto.cuentaVariacionId : cuenta791101.id;
      const glosaSegundoAsiento = ingresaAExistencias ? 'INGRESO A ALMACEN' : 'DESTINO';

      await tx.detalleAsientoContable.createMany({
        data: [
          ...lineasGasto,
          {
            asientoContableId: asientoPago.id,
            numeroLinea: lineaDestino + 1,
            planCuentaId: cuentaSegundoDebe,
            debe: totalPEN,
            haber: 0,
            glosa: glosaSegundoAsiento,
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: totalExtranjero,
            haberMonedaExtranjera: null,
            submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
            procesoOrigenLineaId: BigInt(detMovId),
          },
          {
            asientoContableId: asientoPago.id,
            numeroLinea: lineaDestino + 2,
            planCuentaId: cuentaSegundoHaber,
            debe: 0,
            haber: totalPEN,
            glosa: glosaSegundoAsiento,
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: null,
            haberMonedaExtranjera: totalExtranjero,
            submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
            procesoOrigenLineaId: BigInt(detMovId),
          },
        ],
      });
    } else {
      // CON FACTURA: 3 Asientos

      // Asiento 1: Registro de Compra
      const ultimoAsiento1 = await tx.asientoContable.findFirst({
        where: {
          empresaId: detMov.empresaId,
          periodoContableId: periodoActual?.id,
        },
        orderBy: { correlativo: 'desc' },
      });

      const nuevoCorrelativo1 = ultimoAsiento1 ? ultimoAsiento1.correlativo + 1 : 1;
      const numeroAsiento1 = `ASI-${new Date(detMov.fechaMovimiento).getFullYear()}-${String(nuevoCorrelativo1).padStart(6, '0')}`;

      const asientoCompra = await tx.asientoContable.create({
        data: {
          empresaId: ordenCompra.empresaId,
          periodoContableId: ordenCompra.periodoContableId,
          numeroAsiento: numeroAsiento1,
          correlativo: nuevoCorrelativo1,
          tipoLibro: 'FISCAL',
          tipoLibroId: tipoLibroCompras.id,
          esGerencial: false,
          fechaAsiento: ordenCompra.fechaContable,
          glosa: `REGISTRO COMPRA - FACTURA ${detMov.numeroSerieComprobante}-${detMov.numeroCorrelativoComprobante}`,
          totalDebe: ordenCompra.total,
          totalHaber: ordenCompra.total,
          diferencia: 0,
          estaCuadrado: true,
          monedaId: ordenCompra.monedaId,
          tipoCambio: ordenCompra.tipoCambio,
          estadoId: estadoAsientoPendiente.id,
          origenAsiento: 'AUTOMATICO',
          submoduloOrigenId: ordenCompra.submoduloOrigenId,
          procesoOrigenId: Number(detMovId),
          ordenesCompra: {
            connect: { id: ordenCompra.id },
          },
        },
      });

      const esMonedaExtranjeraCompra = Number(ordenCompra.monedaId) !== 1;
      const subtotalPEN = esMonedaExtranjeraCompra ? subtotal * Number(ordenCompra.tipoCambio) : subtotal;
      const igvPEN = esMonedaExtranjeraCompra ? igv * Number(ordenCompra.tipoCambio) : igv;
      const totalPENCompra = esMonedaExtranjeraCompra ? ordenCompra.total * Number(ordenCompra.tipoCambio) : ordenCompra.total;
      const subtotalExtranjero = esMonedaExtranjeraCompra ? subtotal : null;
      const igvExtranjero = esMonedaExtranjeraCompra ? igv : null;
      const totalExtranjeraCompra = esMonedaExtranjeraCompra ? ordenCompra.total : null;

      await tx.detalleAsientoContable.createMany({
        data: [
          {
            asientoContableId: asientoCompra.id,
            numeroLinea: 1,
            planCuentaId: producto.cuentaComprasId,
            debe: subtotalPEN,
            haber: 0,
            glosa: 'R. COMPRA',
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: subtotalExtranjero,
            haberMonedaExtranjera: null,
            submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
            procesoOrigenLineaId: BigInt(detMovId),
          },
          {
            asientoContableId: asientoCompra.id,
            numeroLinea: 2,
            planCuentaId: cuentaIGV.id,
            debe: igvPEN,
            haber: 0,
            glosa: 'R. COMPRA',
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: igvExtranjero,
            haberMonedaExtranjera: null,
            submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
            procesoOrigenLineaId: BigInt(detMovId),
          },
          {
            asientoContableId: asientoCompra.id,
            numeroLinea: 3,
            planCuentaId: cuentaFacturasPorPagar.id,
            debe: 0,
            haber: totalPENCompra,
            glosa: 'R. COMPRA',
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: null,
            haberMonedaExtranjera: totalExtranjeraCompra,
            submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
            procesoOrigenLineaId: BigInt(detMovId),
          },
        ],
      });

      // Asiento 2: Destino del Gasto
      const ultimoAsiento2 = await tx.asientoContable.findFirst({
        where: {
          empresaId: detMov.empresaId,
          periodoContableId: periodoActual?.id,
        },
        orderBy: { correlativo: 'desc' },
      });

      const nuevoCorrelativo2 = ultimoAsiento2 ? ultimoAsiento2.correlativo + 1 : 1;
      const numeroAsiento2 = `ASI-${new Date(detMov.fechaMovimiento).getFullYear()}-${String(nuevoCorrelativo2).padStart(6, '0')}`;

      const asientoDestino = await tx.asientoContable.create({
        data: {
          empresaId: ordenCompra.empresaId,
          periodoContableId: ordenCompra.periodoContableId,
          numeroAsiento: numeroAsiento2,
          correlativo: nuevoCorrelativo2,
          tipoLibro: 'FISCAL',
          tipoLibroId: tipoLibroDiario.id,
          esGerencial: false,
          fechaAsiento: ordenCompra.fechaContable,
          glosa: `DESTINO DE GASTOS - ${detMov.descripcion || ''}`,
          totalDebe: subtotalPEN,
          totalHaber: subtotalPEN,
          diferencia: 0,
          estaCuadrado: true,
          monedaId: ordenCompra.monedaId,
          tipoCambio: ordenCompra.tipoCambio,
          estadoId: estadoAsientoPendiente.id,
          origenAsiento: 'AUTOMATICO',
          submoduloOrigenId: ordenCompra.submoduloOrigenId,
          procesoOrigenId: Number(detMovId),
          ordenesCompra: {
            connect: { id: ordenCompra.id },
          },
        },
      });
      await tx.detalleAsientoContable.createMany({
        data: [
          {
            asientoContableId: asientoDestino.id,
            numeroLinea: 1,
            planCuentaId: centroCosto.cuentaContableId,
            debe: subtotalPEN,
            haber: 0,
            glosa: 'DESTINO',
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: subtotalExtranjero,
            haberMonedaExtranjera: null,
            submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
            procesoOrigenLineaId: BigInt(detMovId),
          },
          {
            asientoContableId: asientoDestino.id,
            numeroLinea: 2,
            planCuentaId: cuenta791101.id,
            debe: 0,
            haber: subtotalPEN,
            glosa: 'DESTINO',
            monedaId: 1,
            tipoCambio: ordenCompra.tipoCambio,
            debeMonedaExtranjera: null,
            haberMonedaExtranjera: subtotalExtranjero,
            submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
            procesoOrigenLineaId: BigInt(detMovId),
          },
        ],
      });

      // Asiento 3: Pago de Factura (solo si NO es gasto directo)
      if (!esGastoDirecto) {
        const ultimoAsiento3 = await tx.asientoContable.findFirst({
          where: {
            empresaId: detMov.empresaId,
            periodoContableId: periodoActual?.id,
          },
          orderBy: { correlativo: 'desc' },
        });

        const nuevoCorrelativo3 = ultimoAsiento3 ? ultimoAsiento3.correlativo + 1 : 1;
        const numeroAsiento3 = `ASI-${new Date(detMov.fechaMovimiento).getFullYear()}-${String(nuevoCorrelativo3).padStart(6, '0')}`;

        asientoPago = await tx.asientoContable.create({
          data: {
            empresaId: ordenCompra.empresaId,
            periodoContableId: ordenCompra.periodoContableId,
            numeroAsiento: numeroAsiento3,
            correlativo: nuevoCorrelativo3,
            tipoLibro: 'FISCAL',
            tipoLibroId: tipoLibroDiario.id,
            esGerencial: false,
            fechaAsiento: ordenCompra.fechaContable,
            glosa: `PAGO FACTURA ${detMov.numeroSerieComprobante}-${detMov.numeroCorrelativoComprobante}`,
            totalDebe: totalPENCompra,
            totalHaber: totalPENCompra,
            diferencia: 0,
            estaCuadrado: true,
            monedaId: ordenCompra.monedaId,
            tipoCambio: ordenCompra.tipoCambio,
            estadoId: estadoAsientoPendiente.id,
            origenAsiento: 'AUTOMATICO',
            submoduloOrigenId: ordenCompra.submoduloOrigenId,
            procesoOrigenId: Number(detMovId),
            ordenesCompra: {
              connect: { id: ordenCompra.id },
            },
          },
        });

        await tx.detalleAsientoContable.createMany({
          data: [
            {
              asientoContableId: asientoPago.id,
              numeroLinea: 1,
              planCuentaId: cuentaFacturasPorPagar.id,
              debe: totalPENCompra,
              haber: 0,
              glosa: 'PAGO',
              monedaId: 1,
              tipoCambio: ordenCompra.tipoCambio,
              debeMonedaExtranjera: totalExtranjeraCompra,
              haberMonedaExtranjera: null,
              submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
              procesoOrigenLineaId: BigInt(detMovId),
            },
            {
              asientoContableId: asientoPago.id,
              numeroLinea: 2,
              planCuentaId: cuentaEntregasRendir.id,
              debe: 0,
              haber: totalPENCompra,
              glosa: 'PAGO',
              monedaId: 1,
              tipoCambio: ordenCompra.tipoCambio,
              debeMonedaExtranjera: null,
              haberMonedaExtranjera: totalExtranjeraCompra,
              submoduloOrigenLineaId: ordenCompra.submoduloOrigenId,
              procesoOrigenLineaId: BigInt(detMovId),
            },
          ],
        });
      }
    }

    // Marca el gasto como procesado. No se tocan los campos de operación de caja
    // (operacionMovCajaId, fechaOperacionMovCaja, etc.) porque este proceso no genera movimientos de caja.
    await tx.detMovsEntregaRendir.update({
      where: { id: Number(detMovId) },
      data: {
        validadoTesoreria: true,
        fechaValidacionTesoreria: detMov.fechaMovimiento,
      },
    });

    return {
      success: true,
      message: 'Documentos generados exitosamente',
      documentosGenerados: {
        ordenCompra: { id: ordenCompra.id, total: ordenCompra.total },
        cuentaPorPagar: { id: cuentaPorPagar.id, montoTotal: ordenCompra.total },
        ...(pago ? { pago: { id: pago.id, montoPago: ordenCompra.total } } : {}),
        asientoPago: asientoPago
          ? { id: asientoPago.id, totalDebe: ordenCompra.total * (esGerencial && !esGastoDirecto ? 2 : 1), totalHaber: ordenCompra.total * (esGerencial && !esGastoDirecto ? 2 : 1) }
          : null,
      },
    };
  });

  return resultado;
}

/**
 * Reemplaza de forma masiva el tipo de movimiento de los movimientos seleccionados (todo o nada, en una transacción).
 * Las reglas de integridad (sentido, funciones del sistema, tipo activo y no antiguo) están en
 * validarReasignacionTipoMasiva. El asiento contable no guarda el tipo de movimiento, así que no se regenera.
 *
 * @param {number} tipoMovimientoId - Tipo de movimiento nuevo
 * @param {Array<number>} movimientosIds - IDs de los movimientos a actualizar
 */
const reasignarTipoMovimientoMasivo = async (tipoMovimientoId, movimientosIds) => {
  try {
    const ids = [...new Set(movimientosIds.map((id) => Number(id)))];
    return await prisma.$transaction(async (tx) => {
      const movimientos = await tx.detMovsEntregaRendir.findMany({
        where: { id: { in: ids } },
        select: { id: true, tipoMovimientoId: true },
      });
      if (movimientos.length !== ids.length) {
        throw new ValidationError("Algunos movimientos seleccionados ya no existen: actualice la lista y vuelva a seleccionar.");
      }
      const destino = await validarReasignacionTipoMasiva(tx, tipoMovimientoId, movimientos.map((m) => m.tipoMovimientoId));
      const resultado = await tx.detMovsEntregaRendir.updateMany({
        where: { id: { in: ids }, tipoMovimientoId: { not: Number(destino.id) } },
        data: { tipoMovimientoId: Number(destino.id) },
      });
      return {
        success: true,
        count: resultado.count,
        message: `${resultado.count} movimiento(s) cambiados al tipo "${destino.nombre}"${resultado.count < ids.length ? ` (${ids.length - resultado.count} ya tenían ese tipo)` : ""}.`,
      };
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P"))
      throw new DatabaseError("Error de base de datos", err.message);
    throw err;
  }
};

export default {
  reasignarTipoMovimientoMasivo,
  listar,
  obtenerPorId,
  crear,
  actualizar,
  eliminar,
  obtenerConGastosAsociados,
  obtenerLabelEnlace,
  obtenerTodasAsignacionesNoLiquidadas,
  obtenerValoresIniciales,
  obtenerSaldoInicialAsignacion,
  calcularSaldoFinalAsignacion,
  recalcularSaldosResponsable,
  recalcularSaldosAutomatico,
  liquidarAsignacion,
  asignarCentroCostoMasivo,
  asignarActivoMasivo,
  generarDocumentosFinancieros
};
