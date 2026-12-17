import prisma from "../../config/prismaClient.js";
import {
  NotFoundError,
  DatabaseError,
  ValidationError,
  ConflictError,
} from "../../utils/errors.js";
import lineaCreditoService from "./lineaCredito.service.js";
import cuotaPrestamoService from "./cuotaPrestamo.service.js";
import { tipoFactoringDe, construirCuotasDeFacturas } from "./facturasCuotaPrestamo.service.js";
import { ESTADO_CUOTA_PRESTAMO, ESTADO_PRESTAMO_BANCARIO } from "../../utils/estados.constants.js";
const { obtenerTipoCambio } = lineaCreditoService;
/**
 * Servicio CRUD para PrestamoBancario
 * Gestiona préstamos bancarios con cronogramas de pago, desembolsos y garantías.
 * Actualiza automáticamente los saldos de las líneas de crédito vinculadas.
 * Documentado en español.
 */
/**
 * Valida los datos de un préstamo bancario.
 * @param {Object} data - Datos del préstamo
 */
async function validarPrestamoBancario(data) {
  // Validar empresa
  if (data.empresaId) {
    const empresa = await prisma.empresa.findUnique({
      where: { id: data.empresaId },
    });
    if (!empresa) {
      throw new ValidationError("La empresa referenciada no existe.");
    }
  }

  // Validar banco
  if (data.bancoId) {
    const banco = await prisma.banco.findUnique({
      where: { id: data.bancoId },
    });
    if (!banco) {
      throw new ValidationError("El banco referenciado no existe.");
    }
  }

  // Validar cuenta corriente si existe
  if (data.cuentaCorrienteId) {
    const cuenta = await prisma.cuentaCorriente.findUnique({
      where: { id: data.cuentaCorrienteId },
    });
    if (!cuenta) {
      throw new ValidationError("La cuenta corriente referenciada no existe.");
    }
  }

  // Validar moneda
  if (data.monedaId) {
    const moneda = await prisma.moneda.findUnique({
      where: { id: data.monedaId },
    });
    if (!moneda) {
      throw new ValidationError("La moneda referenciada no existe.");
    }
  }

  // Validar estado
  if (data.estadoId) {
    const estado = await prisma.estadoMultiFuncion.findUnique({
      where: { id: data.estadoId },
    });
    if (!estado) {
      throw new ValidationError("El estado referenciado no existe.");
    }
  }

  // Validar línea de crédito si existe
  if (data.lineaCreditoId) {
    const lineaCredito = await prisma.lineaCredito.findUnique({
      where: { id: data.lineaCreditoId },
    });
    if (!lineaCredito) {
      throw new ValidationError("La línea de crédito referenciada no existe.");
    }

    // Validar que la línea de crédito esté vigente
    // Estado: 87=VIGENTE
    if (lineaCredito.estadoId !== 87n) {
      throw new ValidationError(
        "La línea de crédito seleccionada no está vigente.",
      );
    }
  }

  // Validar número de préstamo único por empresa
  if (data.numeroPrestamo && data.empresaId) {
    const existente = await prisma.prestamoBancario.findFirst({
      where: {
        empresaId: data.empresaId,
        numeroPrestamo: data.numeroPrestamo,
        id: data.id ? { not: data.id } : undefined,
      },
    });
    if (existente) {
      throw new ValidationError(
        `El número de préstamo "${data.numeroPrestamo}" ya existe para esta empresa.`,
      );
    }
  }

  // Validar montos
  if (data.montoDesembolsado && data.montoAprobado) {
    if (data.montoDesembolsado > data.montoAprobado) {
      throw new ValidationError(
        "El monto desembolsado no puede ser mayor al monto aprobado.",
      );
    }
  }

  // Validar fechas
  if (data.fechaContrato && data.fechaVencimiento) {
    if (new Date(data.fechaVencimiento) <= new Date(data.fechaContrato)) {
      throw new ValidationError(
        "La fecha de vencimiento debe ser posterior a la fecha de contrato.",
      );
    }
  }

  // Validar plazo y cuotas
  if (data.plazoMeses && data.numeroCuotas) {
    if (data.numeroCuotas > data.plazoMeses) {
      throw new ValidationError(
        "El número de cuotas no puede ser mayor al plazo en meses.",
      );
    }
  }

  // Validar frecuencia de pago
  if (data.frecuenciaPago) {
    const frecuenciasValidas = [
      "DIAS",
      "MENSUAL",
      "BIMESTRAL",
      "TRIMESTRAL",
      "CUATRIMESTRAL",
      "SEMESTRAL",
      "ANUAL",
    ];
    if (!frecuenciasValidas.includes(data.frecuenciaPago)) {
      throw new ValidationError("La frecuencia de pago no es válida.");
    }
  }
  // Validar tipo de préstamo
  if (data.tipoPrestamoId) {
    const tipoPrestamo = await prisma.tipoPrestamo.findUnique({
      where: { id: data.tipoPrestamoId },
    });
    if (!tipoPrestamo) {
      throw new ValidationError("El tipo de préstamo referenciado no existe.");
    }
    if (!tipoPrestamo.activo) {
      throw new ValidationError(
        "El tipo de préstamo seleccionado no está activo.",
      );
    }
  }

  // Validar tipo de amortización
  if (data.tipoAmortizacion) {
    const tiposValidos = ["FRANCES", "ALEMAN", "AMERICANO"];
    if (!tiposValidos.includes(data.tipoAmortizacion)) {
      throw new ValidationError("El tipo de amortización no es válido.");
    }
  }

  // Validar préstamo refinanciado si existe
  if (data.prestamoRefinanciadoId) {
    const prestamoRef = await prisma.prestamoBancario.findUnique({
      where: { id: data.prestamoRefinanciadoId },
    });
    if (!prestamoRef) {
      throw new ValidationError(
        "El préstamo refinanciado referenciado no existe.",
      );
    }
  }
}

/**
 * Calcula el cronograma de cuotas según el tipo de amortización.
 * @param {Object} prestamo - Datos del préstamo
 * @returns {Array} Array de cuotas
 */
function calcularCronogramaCuotas(prestamo) {
  const {
    montoDesembolsado,
    tasaInteresAnual,
    numeroCuotas,
    fechaDesembolso,
    frecuenciaPago,
    tipoAmortizacion,
    comisionMantenimiento,
    seguroDesgravamen,
    periodoGracia,
    interesDescontado,
  } = prestamo;
  // Factoring con interés descontado al desembolsar: el interés ya se cobró, las cuotas son solo de capital
  const sinInteres = Boolean(interesDescontado);

  const cuotas = [];
  const tasaMensual = tasaInteresAnual / 100 / 12;
  let saldoCapital = parseFloat(montoDesembolsado);

  // Calcular meses entre cuotas según frecuencia
  const mesesEntreCuotas =
    {
      MENSUAL: 1,
      BIMESTRAL: 2,
      TRIMESTRAL: 3,
      CUATRIMESTRAL: 4,
      SEMESTRAL: 6,
      ANUAL: 12,
    }[frecuenciaPago] || 1;

  const tasaPorPeriodo = tasaMensual * mesesEntreCuotas;
  const graciaMeses = periodoGracia || 0;

  for (let i = 1; i <= numeroCuotas; i++) {
    const fechaVencimiento = new Date(fechaDesembolso);
    fechaVencimiento.setMonth(
      fechaVencimiento.getMonth() + i * mesesEntreCuotas,
    );

    let montoCapital = 0;
    let montoInteres = sinInteres ? 0 : saldoCapital * tasaPorPeriodo;

    // Aplicar período de gracia
    const enGracia = i <= graciaMeses / mesesEntreCuotas;

    if (sinInteres) {
      // Capital en partes iguales; la última cuota absorbe el redondeo
      montoCapital = i === numeroCuotas ? saldoCapital : parseFloat((parseFloat(montoDesembolsado) / numeroCuotas).toFixed(2));
    } else if (!enGracia) {
      // Calcular amortización según tipo
      switch (tipoAmortizacion) {
        case "FRANCES": {
          // Cuota fija
          const cuotaFija =
            (saldoCapital *
              (tasaPorPeriodo *
                Math.pow(1 + tasaPorPeriodo, numeroCuotas - i + 1))) /
            (Math.pow(1 + tasaPorPeriodo, numeroCuotas - i + 1) - 1);
          montoCapital = cuotaFija - montoInteres;
          break;
        }
        case "ALEMAN": {
          // Amortización constante
          montoCapital = montoDesembolsado / numeroCuotas;
          break;
        }
        case "AMERICANO": {
          // Solo intereses, capital en última cuota
          montoCapital = i === numeroCuotas ? saldoCapital : 0;
          break;
        }
        default:
          montoCapital = montoDesembolsado / numeroCuotas;
      }
    }

    const montoComision = comisionMantenimiento
      ? parseFloat(comisionMantenimiento)
      : 0;
    const montoSeguro = seguroDesgravamen ? parseFloat(seguroDesgravamen) : 0;
    const montoTotal =
      montoCapital + montoInteres + montoComision + montoSeguro;

    const saldoCapitalAntes = saldoCapital;
    saldoCapital -= montoCapital;

    cuotas.push({
      numeroCuota: i,
      fechaVencimiento,
      montoCapital: parseFloat(montoCapital.toFixed(2)),
      montoInteres: parseFloat(montoInteres.toFixed(2)),
      montoComision: parseFloat(montoComision.toFixed(2)),
      montoSeguro: parseFloat(montoSeguro.toFixed(2)),
      montoTotal: parseFloat(montoTotal.toFixed(2)),
      saldoCapitalAntes: parseFloat(saldoCapitalAntes.toFixed(2)),
      saldoCapitalDespues: parseFloat(Math.max(0, saldoCapital).toFixed(2)),
      estadoCuotaId: ESTADO_CUOTA_PRESTAMO.PENDIENTE,
      diasMora: null,
      fechaPago: null,
      montoPagado: null,
      montoMora: null,
      observaciones: null,
    });
  }

  return cuotas;
}

/**
 * Lista todos los préstamos bancarios.
 */
const listar = async () => {
  try {
    return await prisma.prestamoBancario.findMany({
      include: {
        empresa: true,
        banco: true,
        cuentaCorriente: true,
        moneda: true,
        estado: true,
        lineaCredito: true,
        tipoPrestamo: true,
        cuotas: {
          orderBy: { numeroCuota: "asc" },
        },
        garantias: {
          where: { activo: true },
        },
      },
      orderBy: { fechaContrato: "desc" },
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Obtiene un préstamo bancario por ID.
 */
const obtenerPorId = async (id) => {
  try {
    const prestamo = await prisma.prestamoBancario.findUnique({
      where: { id },
      include: {
        empresa: true,
        banco: true,
        cuentaCorriente: {
          include: {
            empresa: true,
            banco: true,
            moneda: true,
            tipoCuentaCorriente: true,
            cuentaContable: true
          }
        },
        moneda: true,
        estado: true,
        lineaCredito: true,
        tipoPrestamo: true,
        cuotas: {
          orderBy: {
            numeroCuota: "asc"
          }
        },
        garantias: true,
        prestamoRefinanciado: true,
        prestamosRefinanciadores: true,
        asientosContables: {
          include: {
            detalles: {
              include: {
                planCuenta: true,
                moneda: true,
              }
            },
            estado: true,
            moneda: true,
            periodoContable: true
          },
          orderBy: {
            fechaAsiento: 'desc'
          }
        }
      },
    });
    if (!prestamo) throw new NotFoundError("Préstamo bancario no encontrado");
    return prestamo;
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Crea un nuevo préstamo bancario con su cronograma de cuotas.
 * Actualiza automáticamente los saldos de la línea de crédito vinculada.
 */
const crear = async (data) => {
  try {
    // Validar campos obligatorios con mensajes específicos
    const tipoDefValidacion = data.tipoPrestamoId
      ? await prisma.tipoPrestamo.findUnique({ where: { id: data.tipoPrestamoId }, select: { esFactoringCompras: true } })
      : null;
    const camposFaltantes = [];

    if (!data.empresaId) camposFaltantes.push("Empresa");
    if (!data.bancoId) camposFaltantes.push("Banco");
    if (!data.numeroPrestamo) camposFaltantes.push("Número de Préstamo");
    if (!data.fechaContrato) camposFaltantes.push("Fecha de Contrato");
    if (!data.fechaDesembolso) camposFaltantes.push("Fecha de Desembolso");
    if (!data.fechaVencimiento) camposFaltantes.push("Fecha de Vencimiento");
    if (!data.montoAprobado) camposFaltantes.push("Monto Aprobado");
    if (!data.montoDesembolsado) camposFaltantes.push("Monto Desembolsado");
    if (!data.monedaId) camposFaltantes.push("Moneda");
    const tasaSinDato = tipoDefValidacion?.esFactoringCompras
      ? [undefined, null, ""].includes(data.tasaInteresAnual)
      : !data.tasaInteresAnual;
    if (tasaSinDato) camposFaltantes.push("Tasa de Interés Anual");
    if (!data.plazoMeses) camposFaltantes.push("Plazo en Meses");
    if (!data.numeroCuotas) camposFaltantes.push("Número de Cuotas");
    if (!data.frecuenciaPago) camposFaltantes.push("Frecuencia de Pago");
    if (!data.tipoPrestamoId) camposFaltantes.push("Tipo de Préstamo");
    if (!data.tipoAmortizacion) camposFaltantes.push("Tipo de Amortización");
    if (!data.estadoId) camposFaltantes.push("Estado");

    if (camposFaltantes.length > 0) {
      throw new ValidationError(
        `Faltan los siguientes campos obligatorios: ${camposFaltantes.join(", ")}`,
      );
    }

    await validarPrestamoBancario(data);

    // Solo un factoring puede tener el interés descontado por adelantado
    const tipoPrestamoDef = await prisma.tipoPrestamo.findUnique({ where: { id: data.tipoPrestamoId }, select: { esFactoring: true, esFactoringCompras: true } });
    const interesDescontado = Boolean(data.interesDescontado) && Boolean(tipoPrestamoDef?.esFactoring);
    // Factoring (ventas o compras): las cuotas salen de sus facturas (una cuota por factura), no de un cronograma calculado
    const tipoFactoring = tipoFactoringDe(tipoPrestamoDef);
    const cuotasFactura = data.cuotasFactura;
    delete data.cuotasFactura;

    // Calcular tipo de cambio si no viene en data
    let tipoCambioAplicado = data.tipoCambioAplicado;
    if (!tipoCambioAplicado && data.fechaDesembolso) {
      const tc = await obtenerTipoCambio(new Date(data.fechaDesembolso));
      tipoCambioAplicado = tc.venta; // Usar TC venta para conversiones
    }

    // Calcular saldos iniciales
    // Si es saldo inicial, usar el saldoCapital del formulario (puede ser diferente al montoDesembolsado)
    // Esto es importante para Leasing vehicular y otros préstamos con saldo inicial
    const saldoCapital = data.esSaldoInicial && data.saldoCapital !== undefined
      ? parseFloat(data.saldoCapital)
      : parseFloat(data.montoDesembolsado);
    const saldoInteres = data.esSaldoInicial && data.saldoInteres !== undefined
      ? parseFloat(data.saldoInteres)
      : 0;
    const capitalPagado = data.esSaldoInicial && data.capitalPagado !== undefined
      ? parseFloat(data.capitalPagado)
      : 0;
    const interesPagado = data.esSaldoInicial && data.interesPagado !== undefined
      ? parseFloat(data.interesPagado)
      : 0;

    // Generar cuotas: una por factura en factoring; cronograma calculado en los demás préstamos
    const usaFacturas = Boolean(tipoFactoring) && !data.esSaldoInicial;
    const cuotas = usaFacturas
      ? (
          await construirCuotasDeFacturas(prisma, {
            prestamo: { empresaId: data.empresaId, monedaId: data.monedaId, interesDescontado },
            items: cuotasFactura,
            tipo: tipoFactoring,
          })
        ).cuotas
      : calcularCronogramaCuotas({ ...data, interesDescontado });

    // Normalizar datos: convertir strings vacíos en null para campos enum y opcionales
    const datosNormalizados = {
      ...data,
      tipoGarantia:
        data.tipoGarantia && data.tipoGarantia.trim() !== ""
          ? data.tipoGarantia
          : null,
      numeroContrato:
        data.numeroContrato && data.numeroContrato.trim() !== ""
          ? data.numeroContrato
          : null,
      numeroGarantia:
        data.numeroGarantia && data.numeroGarantia.trim() !== ""
          ? data.numeroGarantia
          : null,
      numeroCartaCredito:
        data.numeroCartaCredito && data.numeroCartaCredito.trim() !== ""
          ? data.numeroCartaCredito
          : null,
      beneficiario:
        data.beneficiario && data.beneficiario.trim() !== ""
          ? data.beneficiario
          : null,
      destinoFondos:
        data.destinoFondos && data.destinoFondos.trim() !== ""
          ? data.destinoFondos
          : null,
      descripcionGarantia:
        data.descripcionGarantia && data.descripcionGarantia.trim() !== ""
          ? data.descripcionGarantia
          : null,
      observaciones:
        data.observaciones && data.observaciones.trim() !== ""
          ? data.observaciones
          : null,
      refNroProformaVentaExportacion:
        data.refNroProformaVentaExportacion &&
          data.refNroProformaVentaExportacion.trim() !== ""
          ? data.refNroProformaVentaExportacion
          : null,
    };

    // Crear préstamo con cuotas en una transacción
    const prestamo = await prisma.$transaction(async (tx) => {
      const nuevoPrestamo = await tx.prestamoBancario.create({
        data: {
          ...datosNormalizados,
          interesDescontado,
          // Factoring: el número de cuotas y el vencimiento del préstamo salen de las facturas
          ...(usaFacturas ? { numeroCuotas: cuotas.length, fechaVencimiento: cuotas[cuotas.length - 1].fechaVencimiento } : {}),
          tipoCambioAplicado,
          saldoCapital,
          saldoInteres,
          capitalPagado,
          interesPagado,
          fechaContable: data.fechaContable ? new Date(data.fechaContable) : new Date(),
          esSaldoInicial: data.esSaldoInicial || false,
        },
        include: {
          banco: true,
          moneda: true,
        },
      });

      // Crear cuotas
      await tx.cuotaPrestamo.createMany({
        data: cuotas.map((cuota) => ({
          ...cuota,
          prestamoBancarioId: nuevoPrestamo.id,
        })),
      });

      // Si es refinanciamiento, actualizar el préstamo original a estado REFINANCIADO (84)
      if (data.esRefinanciamiento && data.prestamoRefinanciadoId) {
        await tx.prestamoBancario.update({
          where: { id: data.prestamoRefinanciadoId },
          data: { estadoId: BigInt(84) }, // Estado REFINANCIADO
        });
      }

      return nuevoPrestamo;
    });

    // ⭐ ACTUALIZAR SALDOS DE LÍNEA DE CRÉDITO (SI ESTÁ VINCULADO)
    if (prestamo.lineaCreditoId) {
      await lineaCreditoService.actualizarSaldosLinea(prestamo.lineaCreditoId);
    }

    return await obtenerPorId(prestamo.id);
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Actualiza un préstamo bancario existente.
 * Actualiza automáticamente los saldos de las líneas de crédito vinculadas (antigua y nueva si cambió).
 */
const actualizar = async (id, data) => {
  try {
    const existente = await prisma.prestamoBancario.findUnique({
      where: { id },
    });
    if (!existente) throw new NotFoundError("Préstamo bancario no encontrado");

    // Validar campos obligatorios con mensajes específicos
    const tipoDefValidacion = data.tipoPrestamoId
      ? await prisma.tipoPrestamo.findUnique({ where: { id: data.tipoPrestamoId }, select: { esFactoringCompras: true } })
      : null;
    const camposFaltantes = [];

    if (!data.empresaId) camposFaltantes.push("Empresa");
    if (!data.bancoId) camposFaltantes.push("Banco");
    if (!data.numeroPrestamo) camposFaltantes.push("Número de Préstamo");
    if (!data.fechaContrato) camposFaltantes.push("Fecha de Contrato");
    if (!data.fechaDesembolso) camposFaltantes.push("Fecha de Desembolso");
    if (!data.fechaVencimiento) camposFaltantes.push("Fecha de Vencimiento");
    if (!data.montoAprobado) camposFaltantes.push("Monto Aprobado");
    if (!data.montoDesembolsado) camposFaltantes.push("Monto Desembolsado");
    if (!data.monedaId) camposFaltantes.push("Moneda");
    const tasaSinDato = tipoDefValidacion?.esFactoringCompras
      ? [undefined, null, ""].includes(data.tasaInteresAnual)
      : !data.tasaInteresAnual;
    if (tasaSinDato) camposFaltantes.push("Tasa de Interés Anual");
    if (!data.plazoMeses) camposFaltantes.push("Plazo en Meses");
    if (!data.numeroCuotas) camposFaltantes.push("Número de Cuotas");
    if (!data.frecuenciaPago) camposFaltantes.push("Frecuencia de Pago");
    if (!data.tipoPrestamoId) camposFaltantes.push("Tipo de Préstamo");
    if (!data.tipoAmortizacion) camposFaltantes.push("Tipo de Amortización");
    if (!data.estadoId) camposFaltantes.push("Estado");

    if (camposFaltantes.length > 0) {
      throw new ValidationError(
        `Faltan los siguientes campos obligatorios: ${camposFaltantes.join(", ")}`,
      );
    }

    await validarPrestamoBancario({ ...data, id });

    // Un préstamo de SALDO INICIAL no se desembolsa en Tesorería: su estado lo recalcula el sistema desde las cuotas (vence, vigente, pagado),
    // así que "Aprobado" se perdería al grabar y Tesorería Pendientes nunca lo listaría (solo lista préstamos normales). Se avisa en lugar de revertirlo en silencio.
    const seraSaldoInicial = data.esSaldoInicial !== undefined ? Boolean(data.esSaldoInicial) : Boolean(existente.esSaldoInicial);
    if (seraSaldoInicial && Number(data.estadoId) === ESTADO_PRESTAMO_BANCARIO.APROBADO && Number(existente.estadoId) !== ESTADO_PRESTAMO_BANCARIO.APROBADO) {
      throw new ValidationError(
        `El préstamo ${existente.numeroPrestamo} está marcado como "Saldo Inicial": el sistema calcula su estado según sus cuotas y no pasa por el desembolso de Tesorería, por eso "Aprobado" no se conserva. Si el dinero aún no se ha desembolsado y debe aparecer en Tesorería Pendientes, cambie "¿Es Saldo Inicial?" a "Préstamo Normal" y grabe.`,
      );
    }

    // Modalidad del interés del factoring (descontado por adelantado / diferido en las cuotas)
    const tipoPrestamoDef = await prisma.tipoPrestamo.findUnique({ where: { id: data.tipoPrestamoId }, select: { esFactoring: true, esFactoringCompras: true } });
    const tipoFactoring = tipoFactoringDe(tipoPrestamoDef);
    const cuotasFactura = data.cuotasFactura;
    delete data.cuotasFactura;
    const interesDescontado =
      data.interesDescontado === undefined
        ? Boolean(existente.interesDescontado)
        : Boolean(data.interesDescontado) && Boolean(tipoPrestamoDef?.esFactoring);
    const cambioModalidad = interesDescontado !== Boolean(existente.interesDescontado);
    // Cambiar la modalidad regenera el cronograma: solo se permite sin desembolso ni pagos (los saldos iniciales no regeneran)
    const regenerarCuotas = cambioModalidad && !existente.esSaldoInicial && !tipoFactoring;
    // Factoring: las cuotas (facturas y vencimientos) solo se editan antes del desembolso y sin pagos
    const reemplazarCuotasFactura = Boolean(tipoFactoring) && !existente.esSaldoInicial && Array.isArray(cuotasFactura);
    let cuotasFacturaNuevas = null;
    if (reemplazarCuotasFactura) {
      if (existente.movimientoCajaDesembolsoId || Number(existente.estadoId) !== ESTADO_PRESTAMO_BANCARIO.APROBADO) {
        throw new ValidationError(
          `El préstamo ${existente.numeroPrestamo} ya tiene su desembolso registrado: no se pueden cambiar las facturas ni los vencimientos de sus cuotas.`,
        );
      }
      const pagosCuotasFactura = await prisma.pagoCuotaPrestamo.count({ where: { cuotaPrestamo: { prestamoBancarioId: id } } });
      if (pagosCuotasFactura > 0) {
        throw new ValidationError(
          `El préstamo ${existente.numeroPrestamo} ya tiene ${pagosCuotasFactura} pago(s) de cuotas: no se pueden cambiar sus cuotas. Revierta primero esos pagos.`,
        );
      }
      cuotasFacturaNuevas = (
        await construirCuotasDeFacturas(prisma, {
          prestamo: { empresaId: data.empresaId, monedaId: data.monedaId, interesDescontado },
          items: cuotasFactura,
          tipo: tipoFactoring,
          prestamoIdActual: id,
        })
      ).cuotas;
    }
    if (regenerarCuotas) {
      if (existente.movimientoCajaDesembolsoId) {
        throw new ValidationError(
          `El préstamo ${existente.numeroPrestamo} ya tiene su desembolso registrado: no se puede cambiar cómo se cobra el interés (descontado por adelantado o diferido en las cuotas).`,
        );
      }
      const pagosCuotas = await prisma.pagoCuotaPrestamo.count({ where: { cuotaPrestamo: { prestamoBancarioId: id } } });
      if (pagosCuotas > 0) {
        throw new ValidationError(
          `El préstamo ${existente.numeroPrestamo} ya tiene ${pagosCuotas} pago(s) de cuotas: no se puede cambiar cómo se cobra el interés. Revierta primero esos pagos.`,
        );
      }
    }

    // Calcular tipo de cambio SOLO si el usuario NO lo estableció manualmente
    let tipoCambioAplicado;

    // REGLA: Si el usuario envió un TC (cualquier valor), SIEMPRE respetarlo
    if (
      data.tipoCambioAplicado !== null &&
      data.tipoCambioAplicado !== undefined
    ) {
      // Usuario estableció un valor (puede ser 3.00, 3.361, etc.)
      tipoCambioAplicado = data.tipoCambioAplicado;
    } else if (
      data.fechaDesembolso &&
      data.fechaDesembolso !== existente.fechaDesembolso
    ) {
      // Usuario cambió la fecha pero no tiene TC, calcular
      const tc = await obtenerTipoCambio(new Date(data.fechaDesembolso));
      tipoCambioAplicado = tc.venta;
    } else {
      // No cambió nada, mantener el existente
      tipoCambioAplicado = existente.tipoCambioAplicado;
    }

    // Guardar lineaCreditoId anterior para actualizar saldos
    const lineaCreditoIdAnterior = existente.lineaCreditoId;

    const lineaCreditoIdNueva = data.lineaCreditoId;

    // Normalizar datos: convertir strings vacíos en null
    const datosNormalizados = {
      ...data,
      tipoGarantia:
        data.tipoGarantia && data.tipoGarantia.trim() !== ""
          ? data.tipoGarantia
          : null,
      numeroContrato:
        data.numeroContrato && data.numeroContrato.trim() !== ""
          ? data.numeroContrato
          : null,
      numeroGarantia:
        data.numeroGarantia && data.numeroGarantia.trim() !== ""
          ? data.numeroGarantia
          : null,
      numeroCartaCredito:
        data.numeroCartaCredito && data.numeroCartaCredito.trim() !== ""
          ? data.numeroCartaCredito
          : null,
      beneficiario:
        data.beneficiario && data.beneficiario.trim() !== ""
          ? data.beneficiario
          : null,
      destinoFondos:
        data.destinoFondos && data.destinoFondos.trim() !== ""
          ? data.destinoFondos
          : null,
      descripcionGarantia:
        data.descripcionGarantia && data.descripcionGarantia.trim() !== ""
          ? data.descripcionGarantia
          : null,
      observaciones:
        data.observaciones && data.observaciones.trim() !== ""
          ? data.observaciones
          : null,
      refNroProformaVentaExportacion:
        data.refNroProformaVentaExportacion &&
          data.refNroProformaVentaExportacion.trim() !== ""
          ? data.refNroProformaVentaExportacion
          : null,
    };

    const prestamoActualizado = await prisma.prestamoBancario.update({
      where: { id },
      data: {
        ...datosNormalizados,
        interesDescontado,
        ...(cuotasFacturaNuevas
          ? { numeroCuotas: cuotasFacturaNuevas.length, fechaVencimiento: cuotasFacturaNuevas[cuotasFacturaNuevas.length - 1].fechaVencimiento }
          : {}),
        tipoCambioAplicado: tipoCambioAplicado,
        fechaContable: data.fechaContable ? new Date(data.fechaContable) : undefined,
        esSaldoInicial: data.esSaldoInicial !== undefined ? data.esSaldoInicial : undefined,
      },
      include: {
        empresa: true,
        banco: true,
        cuentaCorriente: true,
        moneda: true,
        estado: true,
        lineaCredito: true,
        tipoPrestamo: true,
        cuotas: {
          orderBy: { numeroCuota: "asc" },
        },
      },
    });

    // Factoring: se reemplazan las cuotas por las nuevas facturas y vencimientos
    if (cuotasFacturaNuevas) {
      await prisma.$transaction([
        prisma.cuotaPrestamo.deleteMany({ where: { prestamoBancarioId: id } }),
        prisma.cuotaPrestamo.createMany({ data: cuotasFacturaNuevas.map((cuota) => ({ ...cuota, prestamoBancarioId: id })) }),
      ]);
    }

    // Cambio de modalidad del interés: el cronograma se regenera (cuotas solo de capital o con interés)
    if (regenerarCuotas) {
      const cuotasNuevas = calcularCronogramaCuotas({ ...data, interesDescontado });
      await prisma.$transaction([
        prisma.cuotaPrestamo.deleteMany({ where: { prestamoBancarioId: id } }),
        prisma.cuotaPrestamo.createMany({ data: cuotasNuevas.map((cuota) => ({ ...cuota, prestamoBancarioId: id })) }),
      ]);
    }

    // ⭐ RECALCULAR TODO DESDE LOS PAGOS: estados de cuotas, totales de cada cuota, saldos y estado
    // del préstamo (misma función que usan el cron y el botón de la lista)
    await cuotaPrestamoService.sincronizarEstados(id);

    // ⭐ ACTUALIZAR SALDOS DE LÍNEAS DE CRÉDITO
    // Si cambió la línea de crédito, actualizar ambas (antigua y nueva)
    if (
      lineaCreditoIdAnterior &&
      lineaCreditoIdAnterior !== lineaCreditoIdNueva
    ) {
      await lineaCreditoService.actualizarSaldosLinea(lineaCreditoIdAnterior);
    }
    if (lineaCreditoIdNueva) {
      await lineaCreditoService.actualizarSaldosLinea(lineaCreditoIdNueva);
    }

    // Recargar préstamo con saldos actualizados
    const prestamoConSaldos = await prisma.prestamoBancario.findUnique({
      where: { id },
      include: {
        empresa: true,
        banco: true,
        cuentaCorriente: true,
        moneda: true,
        estado: true,
        lineaCredito: true,
        tipoPrestamo: true,
        cuotas: {
          orderBy: { numeroCuota: "asc" },
        },
      },
    });

    return prestamoConSaldos;
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError)
      throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Elimina un préstamo bancario por ID.
 * Valida que no tenga cuotas pagadas y actualiza saldos de línea de crédito.
 */
const eliminar = async (id) => {
  try {
    const existente = await prisma.prestamoBancario.findUnique({
      where: { id },
      include: {
        cuotas: true,
        _count: {
          select: {
            pagosCuentaPorPagar: true,
            pagosCuentaPorCobrar: true,
            asientosContables: true,
            prestamosRefinanciadores: true,
            cesionesComoCedente: true,
            cesionesComoDeudor: true,
          },
        },
      },
    });

    if (!existente) throw new NotFoundError("Préstamo bancario no encontrado");

    // Cada bloqueo dice QUÉ lo impide y QUÉ hacer, para que el usuario pueda resolverlo sin adivinar
    const numero = existente.numeroPrestamo;
    const cuotasPagadas = existente.cuotas.filter((c) =>
      [ESTADO_CUOTA_PRESTAMO.PAGADO, ESTADO_CUOTA_PRESTAMO.PAGO_PARCIAL].includes(Number(c.estadoCuotaId)),
    );
    const pagosCuotas = await prisma.pagoCuotaPrestamo.count({ where: { cuotaPrestamo: { prestamoBancarioId: id } } });
    if (cuotasPagadas.length > 0 || pagosCuotas > 0) {
      throw new ConflictError(
        `No se puede eliminar el préstamo ${numero} porque tiene ${pagosCuotas || cuotasPagadas.length} pago(s) de cuotas registrados. Revierta primero esos pagos en Tesorería > Revertir Operación.`,
      );
    }
    if (existente.movimientoCajaDesembolsoId) {
      throw new ConflictError(
        `No se puede eliminar el préstamo ${numero} porque ya tiene su desembolso registrado en caja. Revierta primero el desembolso en Tesorería > Revertir Operación; el préstamo volverá a Aprobado y podrá eliminarlo.`,
      );
    }
    const { pagosCuentaPorPagar, pagosCuentaPorCobrar, asientosContables, prestamosRefinanciadores, cesionesComoCedente, cesionesComoDeudor } = existente._count;
    if (pagosCuentaPorCobrar > 0 || pagosCuentaPorPagar > 0) {
      throw new ConflictError(
        `No se puede eliminar el préstamo ${numero} porque tiene ${pagosCuentaPorCobrar + pagosCuentaPorPagar} factura(s) canjeadas por factoring. Revierta primero la operación de desembolso del factoring en Tesorería > Revertir Operación.`,
      );
    }
    if (cesionesComoCedente > 0 || cesionesComoDeudor > 0) {
      throw new ConflictError(
        `No se puede eliminar el préstamo ${numero} porque participa en una cesión de factoring entre empresas relacionadas. Revierta primero esa cesión en Contabilidad > Conciliación entre Relacionadas o su desembolso en Tesorería.`,
      );
    }
    if (prestamosRefinanciadores > 0) {
      throw new ConflictError(
        `No se puede eliminar el préstamo ${numero} porque ${prestamosRefinanciadores} préstamo(s) lo refinancian. Elimine o modifique primero el préstamo que lo refinancia.`,
      );
    }
    if (asientosContables > 0) {
      throw new ConflictError(
        `No se puede eliminar el préstamo ${numero} porque tiene ${asientosContables} asiento(s) contable(s) asociados. Elimine primero esos asientos en Contabilidad > Asientos Contables.`,
      );
    }

    // Guardar lineaCreditoId antes de eliminar
    const lineaCreditoId = existente.lineaCreditoId;

    try {
      await prisma.prestamoBancario.delete({ where: { id } });
    } catch (errBorrado) {
      if (errBorrado.code === "P2003") {
        throw new ConflictError(
          `No se puede eliminar el préstamo ${numero} porque otros registros del sistema lo tienen referenciado (${errBorrado.meta?.field_name || errBorrado.meta?.constraint || "relación"}). Revise sus operaciones en Tesorería y revierta las que dependan de él.`,
        );
      }
      throw errBorrado;
    }

    // ⭐ ACTUALIZAR SALDOS DE LÍNEA DE CRÉDITO (SI ESTABA VINCULADO)
    if (lineaCreditoId) {
      await lineaCreditoService.actualizarSaldosLinea(lineaCreditoId);
    }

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
 * Lista préstamos por empresa.
 */
const listarPorEmpresa = async (empresaId) => {
  try {
    return await prisma.prestamoBancario.findMany({
      where: { empresaId },
      include: {
        banco: true,
        moneda: true,
        estado: true,
        lineaCredito: true,
        tipoPrestamo: true,
        cuotas: {
          where: { estadoCuotaId: ESTADO_CUOTA_PRESTAMO.PENDIENTE },
          orderBy: { fechaVencimiento: "asc" },
          take: 5,
        },
      },
      orderBy: { fechaContrato: "desc" },
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Lista préstamos vigentes.
 */
const listarVigentes = async () => {
  try {
    // Estados: 79=APROBADO, 80=DESEMBOLSADO, 81=VIGENTE
    return await prisma.prestamoBancario.findMany({
      where: {
        estadoId: { in: [79n, 80n, 81n] },
      },
      include: {
        empresa: true,
        banco: true,
        moneda: true,
        estado: true,
        lineaCredito: true,
        tipoPrestamo: true,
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

/**
 * Obtiene el cronograma de cuotas de un préstamo.
 */
const obtenerCronograma = async (id) => {
  try {
    const prestamo = await prisma.prestamoBancario.findUnique({
      where: { id },
      include: {
        cuotas: {
          orderBy: { numeroCuota: "asc" },
        },
      },
    });
    if (!prestamo) throw new NotFoundError("Préstamo bancario no encontrado");
    return prestamo.cuotas;
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Lista préstamos bancarios SIN relaciones pesadas (cuotas, desembolsos, garantías).
 * Optimizado para carga rápida de lista en frontend.
 */
const listarSimple = async () => {
  try {
    return await prisma.prestamoBancario.findMany({
      include: {
        empresa: true,
        banco: true,
        cuentaCorriente: true,
        moneda: true,
        estado: true,
        lineaCredito: true,
        tipoPrestamo: true,
      },
      orderBy: { fechaContrato: "desc" },
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};

/**
 * Lista préstamos bancarios por sublínea de crédito.
 * @param {BigInt} sublineaCreditoId - ID de la sublínea de crédito
 */
const listarPorSublinea = async (sublineaCreditoId) => {
  try {
    return await prisma.prestamoBancario.findMany({
      where: { sublineaCreditoId },
      include: {
        empresa: true,
        banco: true,
        moneda: true,
        estado: true,
        tipoPrestamo: true,
        lineaCredito: {
          include: {
            moneda: true,
          },
        },
      },
      orderBy: { fechaDesembolso: "desc" },
    });
  } catch (err) {
    if (err.code && err.code.startsWith("P")) {
      throw new DatabaseError("Error de base de datos", err.message);
    }
    throw err;
  }
};
const obtenerDisponiblesParaSublinea = async (
  lineaCreditoId,
  tipoPrestamoId,
) => {
  try {
    const prestamos = await prisma.prestamoBancario.findMany({
      where: {
        lineaCreditoId: lineaCreditoId,
        sublineaCreditoId: null,
        tipoPrestamoId: tipoPrestamoId,
      },
      include: {
        estado: {
          select: {
            id: true,
            descripcion: true,
          },
        },
        tipoPrestamo: {
          select: {
            id: true,
            descripcion: true,
          },
        },
        moneda: {
          select: {
            id: true,
            codigoSunat: true,
            nombreLargo: true, // ✅ CAMPO CORRECTO
            simbolo: true,
          },
        },
      },
      orderBy: {
        fechaDesembolso: "desc",
      },
    });

    return prestamos;
  } catch (error) {
    throw error;
  }
};

const asignarASublinea = async (prestamoId, sublineaCreditoId) => {
  try {
    const prestamo = await prisma.prestamoBancario.update({
      where: { id: prestamoId },
      data: {
        sublineaCreditoId: sublineaCreditoId,
        actualizadoEn: new Date(),
      },
      include: {
        estado: true,
        tipoPrestamo: true,
        sublineaCredito: true,
      },
    });

    return prestamo;
  } catch (error) {
    throw error;
  }
};

const desvincularDeSublinea = async (prestamoId) => {
  try {
    const prestamo = await prisma.prestamoBancario.update({
      where: { id: prestamoId },
      data: {
        sublineaCreditoId: null,
        actualizadoEn: new Date(),
      },
      include: {
        estado: true,
        tipoPrestamo: true,
      },
    });

    return prestamo;
  } catch (error) {
    throw error;
  }
};

export {
  // ... funciones existentes
  obtenerDisponiblesParaSublinea,
  asignarASublinea,
  desvincularDeSublinea,
};

export default {
  listar,
  obtenerPorId,
  crear,
  actualizar,
  eliminar,
  listarPorEmpresa,
  listarVigentes,
  obtenerCronograma,
  listarSimple,
  listarPorSublinea,
  obtenerDisponiblesParaSublinea,
  asignarASublinea,
  desvincularDeSublinea,
};
