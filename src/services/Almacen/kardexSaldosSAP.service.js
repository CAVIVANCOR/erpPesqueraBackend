// ============================================================================
// SERVICIO CENTRAL SAP: KARDEX Y SALDOS
// ============================================================================
// 
// RESPONSABILIDAD:
// - Regeneración completa de Kardex y Saldos
// - Limpieza de saldos huérfanos
// - Validación de consistencia
// - Garantizar una sola fuente de verdad
//
// PATRÓN: Inspirado en SAP MM (Materials Management)
// - Kardex es la ÚNICA fuente de verdad
// - Saldos se CALCULAN desde Kardex
// - Transacciones atómicas (TODO o NADA)
// - Idempotencia garantizada
//
// USADO POR:
// - MovimientoAlmacen (crear, actualizar, eliminar)
// - OrdenCompra (generar kardex, regenerar)
// - PreFactura (generar kardex, regenerar)
// - DescargaFaena (generar kardex)
//
// NOMENCLATURA: Sufijo "SAP" para identificar nueva implementación
//
// ============================================================================

import prisma from "../../config/prismaClient.js";
import { ValidationError, DatabaseError } from "../../utils/errors.js";
import { TIPO_DOC_ID } from "../../utils/tiposDocumento.constants.js";

// Cantidades, pesos y costos totales se guardan con 2 decimales. El acumulado interno se calcula SIN redondear y solo el valor que se guarda se redondea,
// para que el error no se acumule fila a fila (y para eliminar el ruido de coma flotante, p. ej. 388384.2000000001).
// Los costos unitarios promedio conservan 6 decimales porque de ellos depende el costo de las salidas.
// Cantidades y pesos de origen: la precision del dato es de 3 decimales (Decimal(18,3)); solo se elimina el ruido de coma flotante del origen
const redondear3 = (valor) => Math.round((Number(valor || 0) + Number.EPSILON) * 1000) / 1000;
// Costos TOTALES con 4 decimales; costos UNITARIOS (por cantidad, por peso y promedio) con 6, porque el costo de las salidas depende de ellos.
const redondear6 = (valor) => Math.round((Number(valor || 0) + Number.EPSILON) * 1000000) / 1000000;
const redondear4 = (valor) => Math.round((Number(valor || 0) + Number.EPSILON) * 10000) / 10000;
const redondear2 = (valor) => Math.round((Number(valor || 0) + Number.EPSILON) * 100) / 100;

// Prisma convierte un number de JavaScript a Decimal truncando a 16 cifras significativas (73.85 se guardaba como 73.84999999999999, 80066.6 como 80066.60000000001).
// Los importes y saldos se envian como TEXTO decimal exacto (ya redondeado donde corresponde) para que se guarden limpios. Solo se tocan los campos de
// cantidades, pesos, costos y saldos; los ids y demas campos pasan igual.
const CAMPO_DECIMAL = /^(ingreso|egreso|saldo|costoUnitario)/;
// Representacion mas corta del numero (73.85, no 73.84999999999999); los muy pequenos (notacion cientifica) se expanden a decimal
const textoDecimal = (valor) => {
    const limpio = Number(valor.toPrecision(15));
    const texto = String(limpio);
    return /e/i.test(texto) ? limpio.toFixed(20).replace(/0+$/, "").replace(/\.$/, "") : texto;
};
const limpiarDecimales = (datos) =>
    Object.fromEntries(
        Object.entries(datos).map(([campo, valor]) => [
            campo,
            CAMPO_DECIMAL.test(campo) && typeof valor === "number" && Number.isFinite(valor) ? textoDecimal(valor) : valor,
        ])
    );

// ============================================================================
// FUNCIÓN MAESTRA: REGENERAR KARDEX Y SALDOS COMPLETO
// ============================================================================
/**
 * Regenera completamente el kardex y saldos de un movimiento de almacén
 * 
 * PROCESO COMPLETO (Nivel SAP):
 * 1. Captura snapshot de combinaciones anteriores
 * 2. Elimina kardex anterior
 * 3. Limpia saldos huérfanos
 * 4. Regenera kardex desde cero
 * 5. Calcula saldos acumulados en kardex
 * 6. Recalcula saldos detallados
 * 7. Recalcula saldos generales
 * 8. Valida consistencia
 * 
 * @param {Number} movimientoAlmacenId - ID del movimiento
 * @param {PrismaTransaction} tx - Transacción de Prisma (obligatorio)
 * @returns {Promise<Object>} Resultado de la regeneración
 */
const regenerarKardexYSaldosCompletoSAP = async (movimientoAlmacenId, tx) => {
    try {
        const resultados = {
            movimientoId: movimientoAlmacenId,
            kardexEliminados: 0,
            saldosHuerfanosEliminados: 0,
            kardexCreados: 0,
            saldosDetActualizados: 0,
            saldosGenActualizados: 0,
            errores: [],
        };
        // ========================================
        // FASE 1: SNAPSHOT (Captura de estado anterior)
        // ========================================
        const combinacionesAnteriores = await capturarCombinacionesAnterioresSAP(
            movimientoAlmacenId,
            tx
        );
        // ========================================
        // FASE 2: LIMPIEZA TOTAL
        // ========================================
        // 2.1 Eliminar kardex anterior
        const kardexEliminados = await limpiarKardexAnteriorSAP(movimientoAlmacenId, tx);
        resultados.kardexEliminados = kardexEliminados;
        // 2.2 Eliminar saldos huérfanos
        const saldosEliminados = await limpiarSaldosHuerfanosSAP(
            combinacionesAnteriores,
            tx
        );
        resultados.saldosHuerfanosEliminados = saldosEliminados;
        // ========================================
        // FASE 3: REGENERACIÓN
        // ========================================
        // 3.1 Regenerar kardex
        const kardexGenerados = await regenerarKardexSAP(movimientoAlmacenId, tx);
        resultados.kardexCreados = kardexGenerados.kardexCreados;
        resultados.errores = kardexGenerados.errores;
        // 3.2 Calcular saldos acumulados en kardex
        await calcularSaldosAcumuladosKardexSAP(movimientoAlmacenId, tx);
        // 3.3 Valorizar el kardex con costo promedio móvil (salidas y costo del saldo)
        resultados.kardexValorizados = await valorizarKardexCostoPromedioSAP(movimientoAlmacenId, tx);
        // ========================================
        // FASE 4: ACTUALIZACIÓN DE SALDOS
        // ========================================
        // 4.1 Recalcular saldos detallados
        const saldosDetActualizados = await recalcularSaldosDetalladosSAP(
            movimientoAlmacenId,
            tx
        );
        resultados.saldosDetActualizados = saldosDetActualizados;
        // 4.2 Recalcular saldos generales
        const saldosGenActualizados = await recalcularSaldosGeneralesSAP(
            movimientoAlmacenId,
            tx
        );
        resultados.saldosGenActualizados = saldosGenActualizados;
        // 4.3 Combinaciones que el movimiento tenía antes y ya no tiene (cambió producto, lote, almacén...):
        // sus movimientos posteriores también deben recalcularse (cantidades, costos y saldos)
        const combinacionesActuales = await capturarCombinacionesAnterioresSAP(movimientoAlmacenId, tx);
        const clavesActuales = new Set(
            [...combinacionesActuales.detalladas, ...combinacionesActuales.generales].map((c) => JSON.stringify(c))
        );
        const combinacionesSueltas = {
            detalladas: combinacionesAnteriores.detalladas.filter((c) => !clavesActuales.has(JSON.stringify(c))),
            generales: combinacionesAnteriores.generales.filter((c) => !clavesActuales.has(JSON.stringify(c))),
        };
        if (combinacionesSueltas.detalladas.length > 0 || combinacionesSueltas.generales.length > 0) {
            const cadena = await recalcularCadenaCompletaSAP(combinacionesSueltas, tx);
            resultados.filasRecalculadasCombinacionesAnteriores = cadena.filasRecalculadas;
        }
        // ========================================
        // FASE 5: VALIDACIÓN
        // ========================================
        // 5.1 Validar consistencia Kardex vs Saldos
        await validarConsistenciaSAP(movimientoAlmacenId, tx);
        // 5.2 Validar saldos no negativos
        await validarSaldosNoNegativosSAP(movimientoAlmacenId, tx);
        return resultados;
    } catch (error) {
        if (error instanceof ValidationError) throw error;
        if (error.code?.startsWith("P"))
            throw new DatabaseError(
                "Error de base de datos al regenerar kardex y saldos (SAP)",
                error.message
            );
        throw error;
    }
};

// ============================================================================
// FASE 1: SNAPSHOT - Captura de combinaciones anteriores
// ============================================================================
/**
 * Captura todas las combinaciones únicas de variables de control
 * ANTES de eliminar el kardex
 * 
 * Esto permite identificar qué saldos quedarán huérfanos después del cambio
 * 
 * @param {Number} movimientoAlmacenId - ID del movimiento
 * @param {PrismaTransaction} tx - Transacción de Prisma
 * @returns {Promise<Object>} Objeto con combinaciones detalladas y generales
 */
const capturarCombinacionesAnterioresSAP = async (movimientoAlmacenId, tx) => {
    const kardexAnteriores = await tx.kardexAlmacen.findMany({
        where: { movimientoAlmacenId },
        select: {
            empresaId: true,
            almacenId: true,
            productoId: true,
            clienteId: true,
            esCustodia: true,
            lote: true,
            fechaIngreso: true,
            fechaProduccion: true,
            fechaVencimiento: true,
            estadoId: true,
            estadoCalidadId: true,
            numContenedor: true,
            nroSerie: true,
            ubicacionFisicaId: true,
        },
    });

    // Crear Set de combinaciones únicas
    const combinacionesDetalladas = new Set();
    const combinacionesGenerales = new Set();

    for (const kardex of kardexAnteriores) {
        // Combinación detallada (con todas las variables de control)
        const keyDet = JSON.stringify({
            empresaId: kardex.empresaId?.toString(),
            almacenId: kardex.almacenId?.toString(),
            productoId: kardex.productoId?.toString(),
            clienteId: kardex.clienteId?.toString(),
            esCustodia: kardex.esCustodia,
            lote: kardex.lote,
            fechaIngreso: kardex.fechaIngreso?.toISOString(),
            fechaProduccion: kardex.fechaProduccion?.toISOString(),
            fechaVencimiento: kardex.fechaVencimiento?.toISOString(),
            estadoId: kardex.estadoId?.toString(),
            estadoCalidadId: kardex.estadoCalidadId?.toString(),
            numContenedor: kardex.numContenedor,
            nroSerie: kardex.nroSerie,
            ubicacionFisicaId: kardex.ubicacionFisicaId?.toString(),
        });
        combinacionesDetalladas.add(keyDet);

        // Combinación general (sin variables de control)
        const keyGen = JSON.stringify({
            empresaId: kardex.empresaId?.toString(),
            almacenId: kardex.almacenId?.toString(),
            productoId: kardex.productoId?.toString(),
            clienteId: kardex.clienteId?.toString(),
            custodia: kardex.esCustodia,
        });
        combinacionesGenerales.add(keyGen);
    }

    return {
        detalladas: Array.from(combinacionesDetalladas).map((k) => JSON.parse(k)),
        generales: Array.from(combinacionesGenerales).map((k) => JSON.parse(k)),
    };
};

// ============================================================================
// FASE 2.1: LIMPIEZA - Eliminar kardex anterior
// ============================================================================
/**
 * Elimina todos los registros de kardex del movimiento
 * 
 * @param {Number} movimientoAlmacenId - ID del movimiento
 * @param {PrismaTransaction} tx - Transacción de Prisma
 * @returns {Promise<Number>} Cantidad de registros eliminados
 */
const limpiarKardexAnteriorSAP = async (movimientoAlmacenId, tx) => {
    const resultado = await tx.kardexAlmacen.deleteMany({
        where: { movimientoAlmacenId },
    });

    return resultado.count;
};

// ============================================================================
// FASE 2.2: LIMPIEZA - Eliminar saldos huérfanos
// ============================================================================
/**
 * Elimina saldos que ya no tienen kardex asociado
 * 
 * LÓGICA:
 * - Por cada combinación anterior, verifica si aún existe en kardex
 * - Si NO existe en kardex = HUÉRFANO → Eliminar
 * 
 * @param {Object} combinacionesAnteriores - Combinaciones capturadas antes
 * @param {PrismaTransaction} tx - Transacción de Prisma
 * @returns {Promise<Number>} Cantidad de saldos eliminados
 */
const limpiarSaldosHuerfanosSAP = async (combinacionesAnteriores, tx) => {
    let saldosDetalladosEliminados = 0;
    let saldosGeneralesEliminados = 0;

    // ========================================
    // Limpiar saldos detallados huérfanos
    // ========================================
    for (const combinacion of combinacionesAnteriores.detalladas) {
        // Construir filtro para buscar en kardex
        const filtroKardex = {
            empresaId: combinacion.empresaId ? Number(combinacion.empresaId) : null,
            almacenId: combinacion.almacenId ? Number(combinacion.almacenId) : null,
            productoId: combinacion.productoId ? Number(combinacion.productoId) : null,
            clienteId: combinacion.clienteId ? Number(combinacion.clienteId) : null,
            esCustodia: combinacion.esCustodia,
            lote: combinacion.lote,
            fechaIngreso: combinacion.fechaIngreso ? new Date(combinacion.fechaIngreso) : null,
            fechaProduccion: combinacion.fechaProduccion ? new Date(combinacion.fechaProduccion) : null,
            fechaVencimiento: combinacion.fechaVencimiento ? new Date(combinacion.fechaVencimiento) : null,
            estadoId: combinacion.estadoId ? Number(combinacion.estadoId) : null,
            estadoCalidadId: combinacion.estadoCalidadId ? Number(combinacion.estadoCalidadId) : null,
            numContenedor: combinacion.numContenedor,
            nroSerie: combinacion.nroSerie,
            ubicacionFisicaId: combinacion.ubicacionFisicaId ? Number(combinacion.ubicacionFisicaId) : null,
        };

        // Verificar si existe en kardex
        const existeEnKardex = await tx.kardexAlmacen.count({
            where: filtroKardex,
        });

        // Si NO existe en kardex = HUÉRFANO
        if (existeEnKardex === 0) {
            // Eliminar de SaldosDetProductoCliente
            const resultado = await tx.saldosDetProductoCliente.deleteMany({
                where: filtroKardex,
            });
            saldosDetalladosEliminados += resultado.count;
        }
    }

    // ========================================
    // Limpiar saldos generales huérfanos
    // ========================================
    for (const combinacion of combinacionesAnteriores.generales) {
        // Construir filtro para buscar en kardex
        const filtroKardex = {
            empresaId: combinacion.empresaId ? Number(combinacion.empresaId) : null,
            almacenId: combinacion.almacenId ? Number(combinacion.almacenId) : null,
            productoId: combinacion.productoId ? Number(combinacion.productoId) : null,
            clienteId: combinacion.clienteId ? Number(combinacion.clienteId) : null,
            esCustodia: combinacion.custodia,
        };

        // Verificar si existe en kardex
        const existeEnKardex = await tx.kardexAlmacen.count({
            where: filtroKardex,
        });

        // Si NO existe en kardex = HUÉRFANO
        if (existeEnKardex === 0) {
            // Eliminar de SaldosProductoCliente
            const resultado = await tx.saldosProductoCliente.deleteMany({
                where: {
                    empresaId: filtroKardex.empresaId,
                    almacenId: filtroKardex.almacenId,
                    productoId: filtroKardex.productoId,
                    clienteId: filtroKardex.clienteId,
                    custodia: filtroKardex.esCustodia,
                },
            });
            saldosGeneralesEliminados += resultado.count;
        }
    }

    return saldosDetalladosEliminados + saldosGeneralesEliminados;
};

// ============================================================================
// FASE 3.1: REGENERACIÓN - Regenerar kardex
// ============================================================================
/**
 * Regenera el kardex del movimiento desde cero
 * 
 * REUTILIZA la lógica existente de generarKardex.service.js
 * para mantener consistencia con el patrón actual
 * 
 * @param {Number} movimientoAlmacenId - ID del movimiento
 * @param {PrismaTransaction} tx - Transacción de Prisma
 * @returns {Promise<Object>} Resultado de la generación
 */
const regenerarKardexSAP = async (movimientoAlmacenId, tx) => {
    // Obtener movimiento con detalles
    const movimiento = await tx.movimientoAlmacen.findUnique({
        where: { id: movimientoAlmacenId },
        include: {
            conceptoMovAlmacen: true,
            empresa: {
                select: {
                    id: true,
                    entidadComercialId: true,
                },
            },
            detalles: {
                include: {
                    producto: {
                        include: {
                            unidadMedida: true,
                        },
                    },
                },
            },
        },
    });

    if (!movimiento)
        throw new ValidationError("Movimiento de almacén no encontrado");
    if (!movimiento.detalles?.length)
        throw new ValidationError("El movimiento no tiene detalles");

    const conceptoMovAlmacen = movimiento.conceptoMovAlmacen;
    const resultados = {
        kardexCreados: 0,
        errores: [],
    };

    // NOTA: MovimientoAlmacen NO tiene almacenOrigenId ni almacenDestinoId
    // El almacén se debe obtener del ConceptoMovAlmacen o de otra fuente
    // Por ahora, se asume que el almacén está en el concepto

    // Procesar cada detalle
    for (const detalle of movimiento.detalles) {
        try {
            // Kardex Origen (si aplica)
            if (conceptoMovAlmacen.llevaKardexOrigen) {
                await procesarKardexSAP(
                    tx,
                    movimiento,
                    detalle,
                    conceptoMovAlmacen,
                    true // esOrigen
                );
                resultados.kardexCreados++;
            }

            // Kardex Destino (si aplica)
            if (conceptoMovAlmacen.llevaKardexDestino) {
                await procesarKardexSAP(
                    tx,
                    movimiento,
                    detalle,
                    conceptoMovAlmacen,
                    false // esDestino
                );
                resultados.kardexCreados++;
            }
        } catch (error) {
            resultados.errores.push({
                detalleId: detalle.id,
                productoId: detalle.productoId,
                error: error.message,
            });
        }
    }

    return resultados;
};

// ============================================================================
// HELPER: Procesar Kardex (Origen o Destino)
// ============================================================================
/**
 * Crea registro de kardex
 * PATRÓN: Reutiliza lógica de generarKardex.service.js
 * 
 * NOTA CRÍTICA: MovimientoAlmacen NO tiene almacenId
 * Se debe obtener del ConceptoMovAlmacen o de la configuración del sistema
 */
const procesarKardexSAP = async (tx, movimiento, detalle, conceptoMovAlmacen, esOrigen) => {
    // Obtener almacenId del ConceptoMovAlmacen según origen/destino
    const almacenId = esOrigen
        ? conceptoMovAlmacen.almacenOrigenId
        : conceptoMovAlmacen.almacenDestinoId;

    // Validar que el almacén esté definido
    if (!almacenId) {
        throw new ValidationError(
            `El concepto de movimiento no tiene almacén ${esOrigen ? 'origen' : 'destino'} definido`
        );
    }

    // Determinar ubicación física según origen/destino
    const ubicacionFisicaId = esOrigen
        ? detalle.ubicacionFisicaOrigenId
        : detalle.ubicacionFisicaDestinoId;

        // Determinar si es ingreso o egreso según tipoMovimientoId
    // tipoMovimientoId: 2 = INGRESO, 3 = SALIDA, 4 = TRANSFERENCIA
    let esIngreso;
    
    if (esOrigen) {
        // ORIGEN siempre es EGRESO (salida del almacén origen)
        esIngreso = false;
    } else {
        // DESTINO siempre es INGRESO (entrada al almacén destino)
        esIngreso = true;
    }
    // El cliente solo particiona el stock cuando la mercadería es en CUSTODIA (el propietario es ese cliente). La mercadería PROPIA pertenece siempre a la
    // propia empresa: si se usara la entidad del detalle (p. ej. el proveedor de una compra) el mismo producto quedaría repartido en una cadena de kardex y un
    // saldo por proveedor, y los egresos (que llevan otra entidad) no descontarían del ingreso.
    const esCustodia = detalle.esCustodia || false;
    const filtro = {
        empresaId: movimiento.empresaId,
        almacenId: almacenId, // ← DEBE SER DEFINIDO
        productoId: detalle.productoId,
        clienteId: esCustodia
            ? detalle.entidadComercialId || movimiento.empresa.entidadComercialId
            : movimiento.empresa.entidadComercialId,
        esCustodia,
        lote: detalle.lote || "",
        fechaIngreso: detalle.fechaIngreso,
        fechaProduccion: detalle.fechaProduccion,
        fechaVencimiento: detalle.fechaVencimiento,
        estadoId: detalle.estadoMercaderiaId,
        estadoCalidadId: detalle.estadoCalidadId,
        numContenedor: detalle.nroContenedor || "",
        nroSerie: detalle.nroSerie || "",
        ubicacionFisicaId: ubicacionFisicaId,
    };
    // Crear registro de kardex
    await tx.kardexAlmacen.create({
        data: limpiarDecimales({
            ...filtro,
            movimientoAlmacenId: movimiento.id,
            detalleMovimientoAlmacenId: detalle.id,
            fechaMovimientoAlmacen: movimiento.fechaDocumento,
            numDocCompleto: movimiento.numeroDocumento || "",
            esIngresoEgreso: esIngreso,
            conceptoMovAlmacenId: movimiento.conceptoMovAlmacenId,

            // Ingresos
            ingresoCant: esIngreso ? redondear3(detalle.cantidad) : 0,
            ingresoPeso: esIngreso ? redondear3(detalle.peso) : 0,
            ingresoCantCostoUnit: esIngreso ? Number(detalle.costoUnitario || 0) : 0,
            ingresoCantCostoTotal: esIngreso ? redondear4(redondear3(detalle.cantidad) * Number(detalle.costoUnitario || 0)) : 0,
            ingresoCantVariables: esIngreso ? redondear3(detalle.cantidad) : 0,
            ingresoPeso: esIngreso ? redondear3(detalle.peso) : 0,
            ingresoPesoCostoUnit: esIngreso && detalle.peso ? redondear6(Number(detalle.costoUnitario || 0) / Number(detalle.peso)) : 0,
            ingresoPesoCostoTotal: esIngreso ? redondear4(redondear3(detalle.peso) * (detalle.peso ? Number(detalle.costoUnitario || 0) / Number(detalle.peso) : 0)) : 0,
            ingresoPesoVariables: esIngreso ? redondear3(detalle.peso) : 0,

            // Egresos
            egresoCant: !esIngreso ? redondear3(detalle.cantidad) : 0,
            egresoPeso: !esIngreso ? redondear3(detalle.peso) : 0,
            egresoCantCostoUnit: 0, // Se calcula con costo promedio
            egresoCantCostoTotal: 0, // Se calcula con costo promedio
            egresoCantVariables: !esIngreso ? redondear3(detalle.cantidad) : 0,
            egresoPesoCostoUnit: 0, // Se calcula con costo promedio
            egresoPesoCostoTotal: 0, // Se calcula con costo promedio
            egresoPesoVariables: !esIngreso ? redondear3(detalle.peso) : 0,

            // Saldos (se calcularán después)
            saldoIniCant: 0,
            saldoInicialCostoUnitCant: 0,
            saldoInicialCostoTotalCant: 0,
            saldoInicialCantVariables: 0,
            saldoInicialPeso: 0,
            saldoInicialPesoCostoUnit: 0,
            saldoInicialPesoCostoTotal: 0,
            saldoInicialPesoVariables: 0,
            saldoFinalCant: 0,
            saldoFinalCostoUnitCant: 0,
            saldoFinalCostoTotalCant: 0,
            saldoFinalCantVariables: 0,
            saldoFinalPeso: 0,
            saldoFinalPesoCostoUnit: 0,
            saldoFinalPesoCostoTotal: 0,
            saldoFinalPesoVariables: 0,
        }),
    });
};

// ============================================================================
// FASE 3.3: VALORIZACIÓN - Costo promedio móvil en el kardex
// ============================================================================
/**
 * Valoriza el kardex con costo promedio móvil por producto (empresa, almacén, producto, propietario y custodia).
 *
 * LÓGICA (igual a la del saldo general, para que coincidan):
 * - Recorre cronológicamente TODO el kardex de cada producto/almacén tocado por el movimiento
 *   (fecha, ingresos antes que egresos, id).
 * - Ingreso: suma su costo y recalcula el promedio (costo total acumulado / saldo).
 * - Egreso: se valoriza al costo promedio vigente y descuenta el costo total.
 * - Completa el costo unitario/total de las salidas y el costo del saldo final de cada fila.
 * - Solo escribe las filas cuyos valores cambian.
 *
 * Antes de este paso las salidas quedaban con costo 0.
 */
const ORDEN_KARDEX_SAP = [
    { fechaMovimientoAlmacen: "asc" },
    { esIngresoEgreso: "desc" }, // ingresos primero en la misma fecha
    { id: "asc" },
];

/**
 * Valoriza TODO el kardex de una clave general (empresa, almacén, producto, propietario, custodia)
 * con costo promedio móvil y devuelve el estado final de la cadena (saldo y costo promedio vigente).
 */
const valorizarClaveGeneralSAP = async (tx, k) => {
    // Comparacion exacta: con tolerancia, un valor viejo con ruido de coma flotante (80066.60000000001) nunca se reescribiria con su valor limpio
    const cambio = (actual, nuevo) => Number(actual || 0) !== nuevo;

    const registros = await tx.kardexAlmacen.findMany({
        where: {
            empresaId: k.empresaId,
            almacenId: k.almacenId,
            productoId: k.productoId,
            clienteId: k.clienteId,
            esCustodia: k.esCustodia,
        },
        orderBy: ORDEN_KARDEX_SAP,
    });

    // Salidas generadas por una NOTA DE CREDITO de compra (devolucion al proveedor o anulacion de un ingreso): salen al MISMO costo con que ingresaron
    // (el costo de la factura, guardado en el detalle del movimiento), no al promedio vigente. El detalle de las demas salidas guarda el promedio como copia
    // de salida, por eso solo se respeta el costo del detalle cuando el movimiento esta ligado a una nota de credito.
    const costoDeLaFactura = new Map();
    const idsDetalleSalida = registros.filter((r) => !r.esIngresoEgreso).map((r) => r.detalleMovimientoAlmacenId);
    if (idsDetalleSalida.length > 0) {
        const detallesSalida = await tx.detalleMovimientoAlmacen.findMany({
            where: { id: { in: idsDetalleSalida }, movimientoAlmacen: { OR: [{ ordenCompraId: { not: null } }, { parteProduccionId: { not: null } }] } },
            select: { id: true, costoUnitario: true, movimientoAlmacen: { select: { ordenCompraId: true, parteProduccionId: true } } },
        });
        if (detallesSalida.length > 0) {
            const idsOrdenes = [...new Set(detallesSalida.map((d) => d.movimientoAlmacen.ordenCompraId).filter(Boolean))];
            const notasCredito = idsOrdenes.length
                ? await tx.ordenCompra.findMany({
                      where: { id: { in: idsOrdenes }, OR: [{ tipoDocumentoFinalId: TIPO_DOC_ID.NOTA_CREDITO }, { tipoDocumentoId: TIPO_DOC_ID.NOTA_CREDITO }] },
                      select: { id: true },
                  })
                : [];
            const idsNC = new Set(notasCredito.map((n) => String(n.id)));
            detallesSalida.forEach((d) => {
                // Parte de producción: el costo lo fija el usuario en el parte (incluso 0); nota de crédito: el costo de la factura que ingresó
                if (d.movimientoAlmacen.parteProduccionId) costoDeLaFactura.set(String(d.id), Number(d.costoUnitario || 0));
                else if (idsNC.has(String(d.movimientoAlmacen.ordenCompraId)) && Number(d.costoUnitario) > 0) costoDeLaFactura.set(String(d.id), Number(d.costoUnitario));
            });
        }
    }

    let saldoCantidad = 0;
    let saldoPeso = 0;
    let costoTotalAcumulado = 0;
    let costoUnitarioPromedio = 0;
    let filasValorizadas = 0;

    for (const r of registros) {
        const datos = {};
        // Saldo y costo ANTES del movimiento, dentro de la cadena general del propietario
        const iniCant = redondear2(Math.max(0, saldoCantidad));
        const iniPeso = redondear2(Math.max(0, saldoPeso));
        const iniCostoUnit = redondear6(costoUnitarioPromedio);
        const iniCostoTotal = redondear4(costoTotalAcumulado);
        if (r.esIngresoEgreso) {
            const ingresoCant = Number(r.ingresoCant || 0);
            saldoCantidad += ingresoCant;
            saldoPeso += Number(r.ingresoPeso || 0);
            costoTotalAcumulado += ingresoCant * Number(r.ingresoCantCostoUnit || 0);
            costoUnitarioPromedio = saldoCantidad > 0 ? costoTotalAcumulado / saldoCantidad : 0;
        } else {
            const egresoCant = Number(r.egresoCant || 0);
            const egresoPeso = Number(r.egresoPeso || 0);
            const costoDocumento = costoDeLaFactura.get(String(r.detalleMovimientoAlmacenId));
            const costoSalida = costoDocumento ?? costoUnitarioPromedio;
            const costoUnit = redondear6(costoSalida);
            const costoTotal = redondear4(egresoCant * costoSalida);
            saldoCantidad -= egresoCant;
            saldoPeso -= egresoPeso;
            costoTotalAcumulado -= egresoCant * costoSalida;
            // Una salida al costo de la factura (distinto del promedio) cambia el promedio del saldo que queda
            if (costoDocumento !== undefined) {
                if (saldoCantidad <= 0) costoTotalAcumulado = 0;
                costoUnitarioPromedio = saldoCantidad > 0 ? costoTotalAcumulado / saldoCantidad : 0;
            }
            if (cambio(r.egresoCantCostoUnit, costoUnit)) datos.egresoCantCostoUnit = costoUnit;
            if (cambio(r.egresoCantCostoTotal, costoTotal)) datos.egresoCantCostoTotal = costoTotal;
            const costoPesoUnit = egresoPeso > 0 ? redondear6(costoTotal / egresoPeso) : 0;
            if (cambio(r.egresoPesoCostoUnit, costoPesoUnit)) datos.egresoPesoCostoUnit = costoPesoUnit;
            if (cambio(r.egresoPesoCostoTotal, costoTotal)) datos.egresoPesoCostoTotal = costoTotal;
        }

        // Saldo y costo del saldo final de la fila: salen de ESTA cadena general (la que alimenta el Kardex Valorizado y SaldosProductoCliente). Antes se tomaba el
        // saldo acumulado por lote/ubicación/fecha de ingreso, y el Kardex mostraba un saldo distinto al de la Consulta de Stock cuando un mismo propietario tenía
        // ingresos con distinta fecha de ingreso, lote o ubicación; esa cadena detallada vive en las columnas ...Variables.
        const finalCant = redondear2(Math.max(0, saldoCantidad));
        const costoUnitFinal = redondear6(costoUnitarioPromedio);
        const costoTotalFinal = redondear4(finalCant * costoUnitarioPromedio);
        const saldoFinalPeso = redondear2(Math.max(0, saldoPeso));
        if (cambio(r.saldoIniCant, iniCant)) datos.saldoIniCant = iniCant;
        if (cambio(r.saldoInicialPeso, iniPeso)) datos.saldoInicialPeso = iniPeso;
        if (cambio(r.saldoInicialCostoUnitCant, iniCostoUnit)) datos.saldoInicialCostoUnitCant = iniCostoUnit;
        if (cambio(r.saldoInicialCostoTotalCant, iniCostoTotal)) datos.saldoInicialCostoTotalCant = iniCostoTotal;
        if (cambio(r.saldoFinalCant, finalCant)) datos.saldoFinalCant = finalCant;
        if (cambio(r.saldoFinalPeso, saldoFinalPeso)) datos.saldoFinalPeso = saldoFinalPeso;
        const costoPesoUnitFinal = saldoFinalPeso > 0 ? redondear6(costoTotalFinal / saldoFinalPeso) : 0;
        if (cambio(r.saldoFinalCostoUnitCant, costoUnitFinal)) datos.saldoFinalCostoUnitCant = costoUnitFinal;
        if (cambio(r.saldoFinalCostoTotalCant, costoTotalFinal)) datos.saldoFinalCostoTotalCant = costoTotalFinal;
        if (cambio(r.saldoFinalPesoCostoUnit, costoPesoUnitFinal)) datos.saldoFinalPesoCostoUnit = costoPesoUnitFinal;
        if (cambio(r.saldoFinalPesoCostoTotal, costoTotalFinal)) datos.saldoFinalPesoCostoTotal = costoTotalFinal;

        if (Object.keys(datos).length > 0) {
            await tx.kardexAlmacen.update({ where: { id: r.id }, data: limpiarDecimales(datos) });
            filasValorizadas++;
        }
    }

    return { registros: registros.length, saldoCantidad, saldoPeso, costoUnitarioPromedio, filasValorizadas };
};

const valorizarKardexCostoPromedioSAP = async (movimientoAlmacenId, tx) => {
    const kardexMovimiento = await tx.kardexAlmacen.findMany({
        where: { movimientoAlmacenId },
        select: { empresaId: true, almacenId: true, productoId: true, clienteId: true, esCustodia: true },
    });

    const claves = new Map();
    for (const k of kardexMovimiento) {
        const clave = [k.empresaId, k.almacenId, k.productoId, k.clienteId, k.esCustodia].map(String).join("|");
        if (!claves.has(clave)) claves.set(clave, k);
    }

    let filasValorizadas = 0;
    for (const k of claves.values()) {
        const resultado = await valorizarClaveGeneralSAP(tx, k);
        filasValorizadas += resultado.filasValorizadas;
    }
    return filasValorizadas;
};

// ============================================================================
// RECÁLCULO COMPLETO DE LA CADENA (desde un movimiento en adelante)
// ============================================================================
/**
 * Recalcula, para las combinaciones indicadas, TODA la cadena del kardex y los saldos:
 *  - cantidad y peso acumulados de cada fila, por lote (combinación detallada)
 *  - costo promedio móvil de cada fila y costo del saldo, por producto/almacén/propietario
 *  - saldos detallado y general (y su costo unitario promedio)
 * Al leer toda la historia de cada combinación, quedan corregidas las filas de los movimientos
 * posteriores al que cambió. Es la rutina común para regenerar, eliminar, reactivar y anular.
 *
 * @param {Object} combinaciones - { detalladas: [...], generales: [...] } (de capturarCombinaciones...)
 * @param {PrismaTransaction} tx
 * @returns {Promise<{saldosDetActualizados:number, saldosGenActualizados:number, filasRecalculadas:number}>}
 */
const recalcularCadenaCompletaSAP = async (combinaciones, tx) => {
    let saldosDetActualizados = 0;
    let saldosGenActualizados = 0;
    let filasRecalculadas = 0;
    // Comparacion exacta: con tolerancia, un valor viejo con ruido de coma flotante (80066.60000000001) nunca se reescribiria con su valor limpio
    const cambio = (actual, nuevo) => Number(actual || 0) !== nuevo;

    // 1) Cantidades acumuladas por fila y saldo detallado (por lote)
    for (const c of combinaciones?.detalladas || []) {
        const filtro = {
            empresaId: c.empresaId ? Number(c.empresaId) : null,
            almacenId: c.almacenId ? Number(c.almacenId) : null,
            productoId: c.productoId ? Number(c.productoId) : null,
            clienteId: c.clienteId ? Number(c.clienteId) : null,
            esCustodia: c.esCustodia,
            lote: c.lote,
            fechaIngreso: c.fechaIngreso ? new Date(c.fechaIngreso) : null,
            fechaProduccion: c.fechaProduccion ? new Date(c.fechaProduccion) : null,
            fechaVencimiento: c.fechaVencimiento ? new Date(c.fechaVencimiento) : null,
            estadoId: c.estadoId ? Number(c.estadoId) : null,
            estadoCalidadId: c.estadoCalidadId ? Number(c.estadoCalidadId) : null,
            numContenedor: c.numContenedor,
            nroSerie: c.nroSerie,
            ubicacionFisicaId: c.ubicacionFisicaId ? Number(c.ubicacionFisicaId) : null,
        };

        const registros = await tx.kardexAlmacen.findMany({ where: filtro, orderBy: ORDEN_KARDEX_SAP });
        let saldoCantidad = 0;
        let saldoPeso = 0;
        for (const r of registros) {
            const iniCantVar = redondear2(Math.max(0, saldoCantidad));
            const iniPesoVar = redondear2(Math.max(0, saldoPeso));
            if (r.esIngresoEgreso) {
                saldoCantidad += Number(r.ingresoCantVariables || r.ingresoCant || 0);
                saldoPeso += Number(r.ingresoPesoVariables || r.ingresoPeso || 0);
            } else {
                saldoCantidad -= Number(r.egresoCantVariables || r.egresoCant || 0);
                saldoPeso -= Number(r.egresoPesoVariables || r.egresoPeso || 0);
            }
            const finalCant = redondear2(Math.max(0, saldoCantidad));
            const finalPeso = redondear2(Math.max(0, saldoPeso));
            // Cadena por variables de control: solo las columnas ...Variables (el saldo general lo recalcula valorizarClaveGeneralSAP más abajo)
            if (
                cambio(r.saldoInicialCantVariables, iniCantVar) ||
                cambio(r.saldoInicialPesoVariables, iniPesoVar) ||
                cambio(r.saldoFinalCantVariables, finalCant) ||
                cambio(r.saldoFinalPesoVariables, finalPeso)
            ) {
                await tx.kardexAlmacen.update({
                    where: { id: r.id },
                    data: limpiarDecimales({
                        saldoInicialCantVariables: iniCantVar,
                        saldoInicialPesoVariables: iniPesoVar,
                        saldoFinalCantVariables: finalCant,
                        saldoFinalPesoVariables: finalPeso,
                    }),
                });
                filasRecalculadas++;
            }
        }

        const existente = await tx.saldosDetProductoCliente.findFirst({ where: filtro });
        if (registros.length === 0 || (saldoCantidad === 0 && saldoPeso === 0)) {
            // Sin kardex o saldo en cero: el saldo ya no existe
            if (existente) {
                await tx.saldosDetProductoCliente.delete({ where: { id: existente.id } });
                saldosDetActualizados++;
            }
        } else if (existente) {
            await tx.saldosDetProductoCliente.update({
                where: { id: existente.id },
                data: limpiarDecimales({ saldoCantidad: redondear2(Math.max(0, saldoCantidad)), saldoPeso: redondear2(Math.max(0, saldoPeso)), actualizadoEn: new Date() }),
            });
            saldosDetActualizados++;
        } else {
            await tx.saldosDetProductoCliente.create({
                data: limpiarDecimales({ ...filtro, saldoCantidad: redondear2(Math.max(0, saldoCantidad)), saldoPeso: redondear2(Math.max(0, saldoPeso)), actualizadoEn: new Date() }),
            });
            saldosDetActualizados++;
        }
    }

    // 2) Costo promedio móvil por fila y saldo general (por producto/almacén/propietario)
    for (const g of combinaciones?.generales || []) {
        const clave = {
            empresaId: g.empresaId ? Number(g.empresaId) : null,
            almacenId: g.almacenId ? Number(g.almacenId) : null,
            productoId: g.productoId ? Number(g.productoId) : null,
            clienteId: g.clienteId ? Number(g.clienteId) : null,
            esCustodia: g.custodia,
        };
        const resultado = await valorizarClaveGeneralSAP(tx, clave);
        filasRecalculadas += resultado.filasValorizadas;

        const filtroSaldo = {
            empresaId: clave.empresaId,
            almacenId: clave.almacenId,
            productoId: clave.productoId,
            clienteId: clave.clienteId,
            custodia: clave.esCustodia,
        };
        const existente = await tx.saldosProductoCliente.findFirst({ where: filtroSaldo });
        if (resultado.registros === 0 || (resultado.saldoCantidad === 0 && resultado.saldoPeso === 0)) {
            if (existente) {
                await tx.saldosProductoCliente.delete({ where: { id: existente.id } });
                saldosGenActualizados++;
            }
        } else {
            const datosSaldo = {
                saldoCantidad: redondear2(Math.max(0, resultado.saldoCantidad)),
                saldoPeso: redondear2(Math.max(0, resultado.saldoPeso)),
                costoUnitarioPromedio: redondear6(Math.max(0, resultado.costoUnitarioPromedio)),
                actualizadoEn: new Date(),
            };
            if (existente) {
                await tx.saldosProductoCliente.update({ where: { id: existente.id }, data: limpiarDecimales(datosSaldo) });
            } else {
                await tx.saldosProductoCliente.create({ data: limpiarDecimales({ ...filtroSaldo, ...datosSaldo }) });
            }
            saldosGenActualizados++;
        }
    }

    return { saldosDetActualizados, saldosGenActualizados, filasRecalculadas };
};

// ============================================================================
// FASE 3.2: CÁLCULO - Saldos acumulados en kardex
// ============================================================================
/**
 * Calcula los saldos acumulados cronológicamente en cada registro de kardex
 * 
 * LÓGICA:
 * - Agrupa por combinación única
 * - Ordena cronológicamente
 * - Acumula ingresos - egresos
 * - Actualiza saldoFinalCant y saldoFinalPeso en cada registro
 * 
 * @param {Number} movimientoAlmacenId - ID del movimiento
 * @param {PrismaTransaction} tx - Transacción de Prisma
 */
const calcularSaldosAcumuladosKardexSAP = async (movimientoAlmacenId, tx) => {
    // Obtener todas las combinaciones únicas del movimiento
    const kardexMovimiento = await tx.kardexAlmacen.findMany({
        where: { movimientoAlmacenId },
        select: {
            empresaId: true,
            almacenId: true,
            productoId: true,
            clienteId: true,
            esCustodia: true,
            lote: true,
            fechaIngreso: true,
            fechaProduccion: true,
            fechaVencimiento: true,
            estadoId: true,
            estadoCalidadId: true,
            numContenedor: true,
            nroSerie: true,
            ubicacionFisicaId: true,
        },
    });

    // Crear Set de combinaciones únicas
    const combinaciones = new Set();
    for (const kardex of kardexMovimiento) {
        const key = JSON.stringify({
            empresaId: kardex.empresaId?.toString(),
            almacenId: kardex.almacenId?.toString(),
            productoId: kardex.productoId?.toString(),
            clienteId: kardex.clienteId?.toString(),
            esCustodia: kardex.esCustodia,
            lote: kardex.lote,
            fechaIngreso: kardex.fechaIngreso?.toISOString(),
            fechaProduccion: kardex.fechaProduccion?.toISOString(),
            fechaVencimiento: kardex.fechaVencimiento?.toISOString(),
            estadoId: kardex.estadoId?.toString(),
            estadoCalidadId: kardex.estadoCalidadId?.toString(),
            numContenedor: kardex.numContenedor,
            nroSerie: kardex.nroSerie,
            ubicacionFisicaId: kardex.ubicacionFisicaId?.toString(),
        });
        combinaciones.add(key);
    }

    // Por cada combinación, calcular saldos acumulados
    for (const combinacionStr of combinaciones) {
        const combinacion = JSON.parse(combinacionStr);

        // Construir filtro
        const filtro = {
            empresaId: combinacion.empresaId ? Number(combinacion.empresaId) : null,
            almacenId: combinacion.almacenId ? Number(combinacion.almacenId) : null,
            productoId: combinacion.productoId ? Number(combinacion.productoId) : null,
            clienteId: combinacion.clienteId ? Number(combinacion.clienteId) : null,
            esCustodia: combinacion.esCustodia,
            lote: combinacion.lote,
            fechaIngreso: combinacion.fechaIngreso ? new Date(combinacion.fechaIngreso) : null,
            fechaProduccion: combinacion.fechaProduccion ? new Date(combinacion.fechaProduccion) : null,
            fechaVencimiento: combinacion.fechaVencimiento ? new Date(combinacion.fechaVencimiento) : null,
            estadoId: combinacion.estadoId ? Number(combinacion.estadoId) : null,
            estadoCalidadId: combinacion.estadoCalidadId ? Number(combinacion.estadoCalidadId) : null,
            numContenedor: combinacion.numContenedor,
            nroSerie: combinacion.nroSerie,
            ubicacionFisicaId: combinacion.ubicacionFisicaId ? Number(combinacion.ubicacionFisicaId) : null,
        };

        // Obtener kardex ordenado cronológicamente
        const kardexOrdenado = await tx.kardexAlmacen.findMany({
            where: filtro,
            orderBy: [
                { fechaMovimientoAlmacen: "asc" },
                { esIngresoEgreso: "desc" }, // Ingresos primero
                { id: "asc" },
            ],
        });

        // Calcular saldos acumulados
        let saldoCantidad = 0;
        let saldoPeso = 0;

        for (const kardex of kardexOrdenado) {
            const iniCantVar = redondear2(Math.max(0, saldoCantidad));
            const iniPesoVar = redondear2(Math.max(0, saldoPeso));
            if (kardex.esIngresoEgreso) {
                // INGRESO
                saldoCantidad += Number(kardex.ingresoCantVariables || kardex.ingresoCant || 0);
                saldoPeso += Number(kardex.ingresoPesoVariables || kardex.ingresoPeso || 0);
            } else {
                // EGRESO
                saldoCantidad -= Number(kardex.egresoCantVariables || kardex.egresoCant || 0);
                saldoPeso -= Number(kardex.egresoPesoVariables || kardex.egresoPeso || 0);
            }

            // Esta cadena es por variables de control (lote, fechas, estado, ubicación): se guarda SOLO en las columnas ...Variables. El saldo general
            // (saldoFinalCant / saldoFinalPeso) lo calcula la cadena del propietario en valorizarClaveGeneralSAP.
            await tx.kardexAlmacen.update({
                where: { id: kardex.id },
                data: limpiarDecimales({
                    saldoInicialCantVariables: iniCantVar,
                    saldoInicialPesoVariables: iniPesoVar,
                    saldoFinalCantVariables: redondear2(Math.max(0, saldoCantidad)),
                    saldoFinalPesoVariables: redondear2(Math.max(0, saldoPeso)),
                }),
            });
        }
    }
};

// ============================================================================
// FASE 4.1: SALDOS - Recalcular saldos detallados
// ============================================================================
/**
 * Recalcula SaldosDetProductoCliente desde el kardex
 * 
 * LÓGICA:
 * - Obtiene combinaciones únicas del kardex
 * - Por cada combinación, suma ingresos - egresos
 * - Upsert en SaldosDetProductoCliente
 * 
 * @param {Number} movimientoAlmacenId - ID del movimiento
 * @param {PrismaTransaction} tx - Transacción de Prisma
 * @returns {Promise<Number>} Cantidad de saldos actualizados
 */
const recalcularSaldosDetalladosSAP = async (movimientoAlmacenId, tx) => {
    // Obtener combinaciones únicas del kardex
    const kardexMovimiento = await tx.kardexAlmacen.findMany({
        where: { movimientoAlmacenId },
        select: {
            empresaId: true,
            almacenId: true,
            productoId: true,
            clienteId: true,
            esCustodia: true,
            lote: true,
            fechaIngreso: true,
            fechaProduccion: true,
            fechaVencimiento: true,
            estadoId: true,
            estadoCalidadId: true,
            numContenedor: true,
            nroSerie: true,
            ubicacionFisicaId: true,
        },
    });

    const combinaciones = new Set();
    for (const kardex of kardexMovimiento) {
        const key = JSON.stringify({
            empresaId: kardex.empresaId?.toString(),
            almacenId: kardex.almacenId?.toString(),
            productoId: kardex.productoId?.toString(),
            clienteId: kardex.clienteId?.toString(),
            esCustodia: kardex.esCustodia,
            lote: kardex.lote,
            fechaIngreso: kardex.fechaIngreso?.toISOString(),
            fechaProduccion: kardex.fechaProduccion?.toISOString(),
            fechaVencimiento: kardex.fechaVencimiento?.toISOString(),
            estadoId: kardex.estadoId?.toString(),
            estadoCalidadId: kardex.estadoCalidadId?.toString(),
            numContenedor: kardex.numContenedor,
            nroSerie: kardex.nroSerie,
            ubicacionFisicaId: kardex.ubicacionFisicaId?.toString(),
        });
        combinaciones.add(key);
    }

    let saldosActualizados = 0;

    // Por cada combinación, recalcular saldo
    for (const combinacionStr of combinaciones) {
        const combinacion = JSON.parse(combinacionStr);

        // Construir filtro
        const filtro = {
            empresaId: combinacion.empresaId ? Number(combinacion.empresaId) : null,
            almacenId: combinacion.almacenId ? Number(combinacion.almacenId) : null,
            productoId: combinacion.productoId ? Number(combinacion.productoId) : null,
            clienteId: combinacion.clienteId ? Number(combinacion.clienteId) : null,
            esCustodia: combinacion.esCustodia,
            lote: combinacion.lote,
            fechaIngreso: combinacion.fechaIngreso ? new Date(combinacion.fechaIngreso) : null,
            fechaProduccion: combinacion.fechaProduccion ? new Date(combinacion.fechaProduccion) : null,
            fechaVencimiento: combinacion.fechaVencimiento ? new Date(combinacion.fechaVencimiento) : null,
            estadoId: combinacion.estadoId ? Number(combinacion.estadoId) : null,
            estadoCalidadId: combinacion.estadoCalidadId ? Number(combinacion.estadoCalidadId) : null,
            numContenedor: combinacion.numContenedor,
            nroSerie: combinacion.nroSerie,
            ubicacionFisicaId: combinacion.ubicacionFisicaId ? Number(combinacion.ubicacionFisicaId) : null,
        };

        // Sumar desde kardex
        const kardexRegistros = await tx.kardexAlmacen.findMany({
            where: filtro,
            orderBy: [
                { fechaMovimientoAlmacen: "asc" },
                { esIngresoEgreso: "desc" },
                { id: "asc" },
            ],
        });
        let saldoCantidad = 0;
        let saldoPeso = 0;

        for (const kardex of kardexRegistros) {
            if (kardex.esIngresoEgreso) {
                saldoCantidad += Number(kardex.ingresoCantVariables || kardex.ingresoCant || 0);
                saldoPeso += Number(kardex.ingresoPesoVariables || kardex.ingresoPeso || 0);
            } else {
                saldoCantidad -= Number(kardex.egresoCantVariables || kardex.egresoCant || 0);
                saldoPeso -= Number(kardex.egresoPesoVariables || kardex.egresoPeso || 0);
            }
        }
        // Upsert en SaldosDetProductoCliente
        // PATRÓN: findFirst + update/create (por constraint único con nulls)
        const existente = await tx.saldosDetProductoCliente.findFirst({
            where: filtro,
        });

        if (existente) {
            await tx.saldosDetProductoCliente.update({
                where: { id: existente.id },
                data: limpiarDecimales({
                    saldoCantidad: redondear2(Math.max(0, saldoCantidad)),
                    saldoPeso: redondear2(Math.max(0, saldoPeso)),
                    actualizadoEn: new Date(),
                }),
            });
        } else {
            await tx.saldosDetProductoCliente.create({
                data: limpiarDecimales({
                    ...filtro,
                    saldoCantidad: redondear2(Math.max(0, saldoCantidad)),
                    saldoPeso: redondear2(Math.max(0, saldoPeso)),
                    actualizadoEn: new Date(),
                }),
            });
        }

        saldosActualizados++;
    }

    return saldosActualizados;
};

// ============================================================================
// FASE 4.2: SALDOS - Recalcular saldos generales
// ============================================================================
/**
 * Recalcula SaldosProductoCliente desde SaldosDetProductoCliente
 * 
 * LÓGICA:
 * - Agrupa por empresa-almacén-producto-cliente-custodia
 * - Suma todos los saldos detallados
 * - Calcula costo promedio ponderado
 * - Upsert en SaldosProductoCliente
 * 
 * @param {Number} movimientoAlmacenId - ID del movimiento
 * @param {PrismaTransaction} tx - Transacción de Prisma
 * @returns {Promise<Number>} Cantidad de saldos actualizados
 */
const recalcularSaldosGeneralesSAP = async (movimientoAlmacenId, tx) => {
    // Obtener combinaciones generales del kardex
    const kardexMovimiento = await tx.kardexAlmacen.findMany({
        where: { movimientoAlmacenId },
        select: {
            empresaId: true,
            almacenId: true,
            productoId: true,
            clienteId: true,
            esCustodia: true,
        },
    });

    const combinaciones = new Set();
    for (const kardex of kardexMovimiento) {
        const key = JSON.stringify({
            empresaId: kardex.empresaId?.toString(),
            almacenId: kardex.almacenId?.toString(),
            productoId: kardex.productoId?.toString(),
            clienteId: kardex.clienteId?.toString(),
            custodia: kardex.esCustodia,
        });
        combinaciones.add(key);
    }

    let saldosActualizados = 0;

    // Por cada combinación general, recalcular
    for (const combinacionStr of combinaciones) {
        const combinacion = JSON.parse(combinacionStr);

        const filtro = {
            empresaId: combinacion.empresaId ? Number(combinacion.empresaId) : null,
            almacenId: combinacion.almacenId ? Number(combinacion.almacenId) : null,
            productoId: combinacion.productoId ? Number(combinacion.productoId) : null,
            clienteId: combinacion.clienteId ? Number(combinacion.clienteId) : null,
            esCustodia: combinacion.custodia,
        };

        // Saldo y costo promedio de la cadena general: misma valorizacion que el kardex (incluye las salidas al costo de la factura)
        const cadena = await valorizarClaveGeneralSAP(tx, filtro);
        const saldoCantidad = cadena.saldoCantidad;
        const saldoPeso = cadena.saldoPeso;
        const costoUnitarioPromedio = cadena.costoUnitarioPromedio;

        // Upsert en SaldosProductoCliente
        // PATRÓN: upsert con constraint único válido
        await tx.saldosProductoCliente.upsert({
            where: {
                uk_saldo_general_completo: {
                    empresaId: filtro.empresaId,
                    almacenId: filtro.almacenId,
                    productoId: filtro.productoId,
                    clienteId: filtro.clienteId,
                    custodia: filtro.esCustodia,
                },
            },
            update: limpiarDecimales({
                saldoCantidad: redondear2(Math.max(0, saldoCantidad)),
                saldoPeso: redondear2(Math.max(0, saldoPeso)),
                costoUnitarioPromedio: redondear6(Math.max(0, costoUnitarioPromedio)),
                actualizadoEn: new Date(),
            }),
            create: limpiarDecimales({
                empresaId: filtro.empresaId,
                almacenId: filtro.almacenId,
                productoId: filtro.productoId,
                clienteId: filtro.clienteId,
                custodia: filtro.esCustodia,
                saldoCantidad: redondear2(Math.max(0, saldoCantidad)),
                saldoPeso: redondear2(Math.max(0, saldoPeso)),
                costoUnitarioPromedio: redondear6(Math.max(0, costoUnitarioPromedio)),
                actualizadoEn: new Date(),
            }),
        });

        saldosActualizados++;
    }

    return saldosActualizados;
};

// ============================================================================
// FASE 5.1: VALIDACIÓN - Consistencia Kardex vs Saldos
// ============================================================================
/**
 * Valida que los saldos en las tablas coincidan con el último saldo del kardex
 * 
 * @param {Number} movimientoAlmacenId - ID del movimiento
 * @param {PrismaTransaction} tx - Transacción de Prisma
 * @throws {ValidationError} Si hay inconsistencias
 */
const validarConsistenciaSAP = async (movimientoAlmacenId, tx) => {
    // Obtener combinaciones únicas del kardex
    const kardexMovimiento = await tx.kardexAlmacen.findMany({
        where: { movimientoAlmacenId },
        select: {
            empresaId: true,
            almacenId: true,
            productoId: true,
            clienteId: true,
            esCustodia: true,
            lote: true,
            fechaIngreso: true,
            fechaProduccion: true,
            fechaVencimiento: true,
            estadoId: true,
            estadoCalidadId: true,
            numContenedor: true,
            nroSerie: true,
            ubicacionFisicaId: true,
        },
    });

    const combinaciones = new Set();
    for (const kardex of kardexMovimiento) {
        const key = JSON.stringify({
            empresaId: kardex.empresaId?.toString(),
            almacenId: kardex.almacenId?.toString(),
            productoId: kardex.productoId?.toString(),
            clienteId: kardex.clienteId?.toString(),
            esCustodia: kardex.esCustodia,
            lote: kardex.lote,
            fechaIngreso: kardex.fechaIngreso?.toISOString(),
            fechaProduccion: kardex.fechaProduccion?.toISOString(),
            fechaVencimiento: kardex.fechaVencimiento?.toISOString(),
            estadoId: kardex.estadoId?.toString(),
            estadoCalidadId: kardex.estadoCalidadId?.toString(),
            numContenedor: kardex.numContenedor,
            nroSerie: kardex.nroSerie,
            ubicacionFisicaId: kardex.ubicacionFisicaId?.toString(),
        });
        combinaciones.add(key);
    }

    // Validar cada combinación
    for (const combinacionStr of combinaciones) {
        const combinacion = JSON.parse(combinacionStr);

        const filtro = {
            empresaId: combinacion.empresaId ? Number(combinacion.empresaId) : null,
            almacenId: combinacion.almacenId ? Number(combinacion.almacenId) : null,
            productoId: combinacion.productoId ? Number(combinacion.productoId) : null,
            clienteId: combinacion.clienteId ? Number(combinacion.clienteId) : null,
            esCustodia: combinacion.esCustodia,
            lote: combinacion.lote,
            fechaIngreso: combinacion.fechaIngreso ? new Date(combinacion.fechaIngreso) : null,
            fechaProduccion: combinacion.fechaProduccion ? new Date(combinacion.fechaProduccion) : null,
            fechaVencimiento: combinacion.fechaVencimiento ? new Date(combinacion.fechaVencimiento) : null,
            estadoId: combinacion.estadoId ? Number(combinacion.estadoId) : null,
            estadoCalidadId: combinacion.estadoCalidadId ? Number(combinacion.estadoCalidadId) : null,
            numContenedor: combinacion.numContenedor,
            nroSerie: combinacion.nroSerie,
            ubicacionFisicaId: combinacion.ubicacionFisicaId ? Number(combinacion.ubicacionFisicaId) : null,
        };

        // Obtener último saldo del kardex
        const ultimoKardex = await tx.kardexAlmacen.findFirst({
            where: filtro,
            orderBy: [
                { fechaMovimientoAlmacen: "desc" },
                { id: "desc" },
            ],
        });

        // Obtener saldo de la tabla
        const saldoTabla = await tx.saldosDetProductoCliente.findFirst({
            where: filtro,
        });

        // Validar
        if (ultimoKardex && saldoTabla) {
            // SaldosDetProductoCliente es por variables de control: se compara con la cadena detallada, no con el saldo general de la fila
            const saldoKardex = Number(ultimoKardex.saldoFinalCantVariables);
            const saldoTablaCant = Number(saldoTabla.saldoCantidad);

            if (Math.abs(saldoKardex - saldoTablaCant) > 0.001) {
                throw new ValidationError(
                    `Inconsistencia detectada: Kardex=${saldoKardex}, Tabla=${saldoTablaCant} para producto ${filtro.productoId}`
                );
            }
        }
    }
};

// ============================================================================
// FASE 5.2: VALIDACIÓN - Saldos no negativos
// ============================================================================
/**
 * Valida que no existan saldos negativos
 * 
 * @param {Number} movimientoAlmacenId - ID del movimiento
 * @param {PrismaTransaction} tx - Transacción de Prisma
 * @throws {ValidationError} Si hay saldos negativos
 */
const validarSaldosNoNegativosSAP = async (movimientoAlmacenId, tx) => {
    // Validar en SaldosDetProductoCliente
    const saldosNegativos = await tx.saldosDetProductoCliente.count({
        where: {
            OR: [
                { saldoCantidad: { lt: 0 } },
                { saldoPeso: { lt: 0 } },
            ],
        },
    });

    if (saldosNegativos > 0) {
        throw new ValidationError(
            `Se detectaron ${saldosNegativos} saldos negativos en SaldosDetProductoCliente`
        );
    }

    // Validar en SaldosProductoCliente
    const saldosGeneralesNegativos = await tx.saldosProductoCliente.count({
        where: {
            OR: [
                { saldoCantidad: { lt: 0 } },
                { saldoPeso: { lt: 0 } },
            ],
        },
    });

    if (saldosGeneralesNegativos > 0) {
        throw new ValidationError(
            `Se detectaron ${saldosGeneralesNegativos} saldos negativos en SaldosProductoCliente`
        );
    }
};

// ============================================================================
// EXPORTAR FUNCIONES
// ============================================================================
export {
    regenerarKardexYSaldosCompletoSAP,
    capturarCombinacionesAnterioresSAP,
    limpiarKardexAnteriorSAP,
    limpiarSaldosHuerfanosSAP,
    regenerarKardexSAP,
    calcularSaldosAcumuladosKardexSAP,
    valorizarKardexCostoPromedioSAP,
    recalcularCadenaCompletaSAP,
    recalcularSaldosDetalladosSAP,
    recalcularSaldosGeneralesSAP,
    validarConsistenciaSAP,
    validarSaldosNoNegativosSAP,
};

export default {
    regenerarKardexYSaldosCompletoSAP,
    capturarCombinacionesAnterioresSAP,
    limpiarKardexAnteriorSAP,
    limpiarSaldosHuerfanosSAP,
    regenerarKardexSAP,
    calcularSaldosAcumuladosKardexSAP,
    valorizarKardexCostoPromedioSAP,
    recalcularCadenaCompletaSAP,
    recalcularSaldosDetalladosSAP,
    recalcularSaldosGeneralesSAP,
    validarConsistenciaSAP,
    validarSaldosNoNegativosSAP,
};