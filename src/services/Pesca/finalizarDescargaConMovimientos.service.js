import prisma from '../../config/prismaClient.js';
import { ValidationError } from '../../utils/errors.js';
import crearMovimientoAlmacenService from '../Almacen/crearMovimientoAlmacen.service.js';
import { calcularEgresosEntregaRendir } from './egresosEntregaRendir.service.js';

/**
 * Servicio para finalizar una descarga individual y cargar el stock con la pesca
 * 
 * Genera UN solo movimiento automático:
 * - INGRESO (Concepto 1): De Proveedor MEGUI a Almacén
 * La salida de stock y la prefactura se generan después, desde la orden de servicio del cliente
 * (ver prefacturaOrdenServicioPesca.service.js).
 * 
 * @param {BigInt} descargaId - ID de la descarga de faena pesca
 * @param {BigInt} temporadaPescaId - ID de la temporada de pesca
 * @param {BigInt} usuarioId - ID del usuario que ejecuta la acción
 * @returns {Promise<Object>} Resultado con movimientos generados
 */
const finalizarDescargaConMovimientos = async (descargaId, temporadaPescaId, usuarioId) => {
  return await prisma.$transaction(async (tx) => {
    try {
      // ============================================
      // PASO 1: VALIDAR Y OBTENER DATOS BASE
      // ============================================
      
      const temporada = await tx.temporadaPesca.findUnique({
        where: { id: temporadaPescaId }
      });
      if (!temporada) {
        throw new ValidationError('Temporada de pesca no encontrada');
      }

      const descarga = await tx.descargaFaenaPesca.findUnique({
        where: { id: descargaId },
        include: {
          faenaPesca: {
            include: {
              embarcacion: true
            }
          }
        }
      });

      if (!descarga) {
        throw new ValidationError('Descarga de faena no encontrada');
      }

      if (!descarga.faenaPesca) {
        throw new ValidationError('La descarga no tiene una faena asociada');
      }

      if (!descarga.clienteId) {
        throw new ValidationError('La descarga no tiene un cliente asociado');
      }

      // ============================================
      // ELIMINAR MOVIMIENTOS EXISTENTES SI LOS HAY (REGENERACIÓN)
      // ============================================
      
      // Una descarga ya liquidada en una prefactura (orden de servicio) no se regenera: su ingreso respalda esa venta.
      if (descarga.preFacturaId) {
        const pf = await tx.preFactura.findUnique({ where: { id: descarga.preFacturaId }, select: { codigo: true, numeroDocumento: true } });
        throw new ValidationError(`La descarga ya está liquidada en la prefactura ${pf?.numeroDocumento || pf?.codigo || descarga.preFacturaId}. Elimine esa prefactura para liberar la descarga antes de volver a finalizarla.`);
      }

      let esRegeneracion = false;
      
      if (descarga.movIngresoAlmacenId || descarga.movSalidaAlmacenId) {
        esRegeneracion = true;
        
        // PASO 1: Buscar y eliminar PreFactura vinculada al movimiento de salida
        if (descarga.movSalidaAlmacenId) {
          const preFacturaVinculada = await tx.preFactura.findFirst({
            where: { movSalidaAlmacenId: descarga.movSalidaAlmacenId }
          });
          
          if (preFacturaVinculada) {
            
            // Eliminar detalles de PreFactura
            await tx.detallePreFactura.deleteMany({
              where: { preFacturaId: preFacturaVinculada.id }
            });
            
            // Eliminar PreFactura
            await tx.preFactura.delete({
              where: { id: preFacturaVinculada.id }
            });
            
          }
        }
        
        // PASO 2: Importar servicio de eliminación de movimientos
        const { default: eliminarMovimientoAlmacenService } = 
          await import('../Almacen/eliminarMovimientoAlmacen.service.js');
        
        // PASO 3: Eliminar movimiento de ingreso si existe
        if (descarga.movIngresoAlmacenId) {
          await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(
            descarga.movIngresoAlmacenId,
            tx
          );
        }
        
        // PASO 4: Eliminar movimiento de salida si existe
        if (descarga.movSalidaAlmacenId) {
          await eliminarMovimientoAlmacenService.eliminarMovimientoAlmacenCompleto(
            descarga.movSalidaAlmacenId,
            tx
          );
        }
        
      }

      const parametroAprobador = await tx.parametroAprobador.findFirst({
        where: {
          empresaId: temporada.empresaId,
          moduloSistemaId: BigInt(6),
          cesado: false
        }
      });

      if (!parametroAprobador) {
        throw new ValidationError(
          'No se encontró un responsable de almacén configurado para esta empresa en el módulo de Inventarios'
        );
      }

      const empresaMegui = await tx.empresa.findUnique({
        where: { id: temporada.empresaId },
        select: { entidadComercialId: true }
      });

      if (!empresaMegui || !empresaMegui.entidadComercialId) {
        throw new ValidationError('La empresa no tiene una entidad comercial asociada');
      }

      // ============================================
      // PASO 2: CALCULAR COSTO UNITARIO
      // ============================================
      
      const costoUnitario = await calcularCostoUnitario(tx, temporadaPescaId, [descarga]);

      // ============================================
      // PASO 3: BUSCAR PRODUCTO
      // ============================================
      
      // Producto es un maestro único (MEGUI): se toma el producto activo de la especie, con orden fijo (menor id)
      // para que la elección sea siempre la misma.
      const producto = await tx.producto.findFirst({
        where: {
          especieId: descarga.especieId,
          cesado: false
        },
        orderBy: { id: 'asc' }
      });

      if (!producto) {
        throw new ValidationError(
          `No se encontró un producto activo para la especie ${descarga.especieId}: cree o active un producto con esa especie en el maestro de Productos.`
        );
      }

      const fechaVencimiento = new Date(descarga.fechaHoraInicioDescarga);
      fechaVencimiento.setDate(fechaVencimiento.getDate() + 30);

      // ============================================
      // PASO 4: BUSCAR SERIE PARA INGRESO
      // ============================================
      
      const serieIngreso = await tx.serieDoc.findFirst({
        where: {
          empresaId: temporada.empresaId,
          tipoDocumentoId: BigInt(13), // INGRESO A ALMACÉN
          tipoAlmacenId: BigInt(2), // MATERIA PRIMA
          activo: true
        }
      });

      if (!serieIngreso) {
        throw new ValidationError(
          `No se encontró una serie activa para INGRESO A ALMACÉN (Materia Prima) en la empresa ${temporada.empresaId}. ` +
          `Por favor, configure una serie en el módulo de Series de Documentos con Tipo Documento=INGRESO y Tipo Almacén=MATERIA PRIMA.`
        );
      }

      // ============================================
      // PASO 5: GENERAR MOVIMIENTO DE INGRESO
      // ============================================
      
      const cabeceraIngreso = {
        empresaId: temporada.empresaId,
        tipoDocumentoId: BigInt(13),
        conceptoMovAlmacenId: BigInt(1),
        serieDocId: serieIngreso.id,
        fechaDocumento: new Date(),
        entidadComercialId: empresaMegui.entidadComercialId,
        estadoDocAlmacenId: BigInt(30),
        faenaPescaId: descarga.faenaPescaId,
        embarcacionId: descarga.faenaPesca.embarcacionId,
        personalRespAlmacen: parametroAprobador.personalRespId,
        esCustodia: false,
        unidadNegocioId: temporada.unidadNegocioId,
        observaciones: `Ingreso automático - Temporada ID: ${temporada.id} - Resolución: ${temporada.numeroResolucion || 'N/A'} - Fecha: ${temporada.fechaInicio ? new Date(temporada.fechaInicio).toLocaleDateString('es-PE') : 'N/A'} - Faena ID: ${descarga.faenaPescaId} - Fecha Faena: ${descarga.faenaPesca?.fechaSalida ? new Date(descarga.faenaPesca.fechaSalida).toLocaleDateString('es-PE') : 'N/A'} - Descarga ID: ${descarga.id} - Fecha Descarga: ${descarga.fechaHoraInicioDescarga ? new Date(descarga.fechaHoraInicioDescarga).toLocaleDateString('es-PE') : 'N/A'}`
      };

      const detallesIngreso = [{
        productoId: producto.id,
        cantidad: descarga.toneladas,
        peso: descarga.toneladas,
        lote: temporada.numeroResolucion || '',
        fechaProduccion: descarga.fechaHoraInicioDescarga,
        fechaVencimiento: fechaVencimiento,
        fechaIngreso: descarga.fechaHoraInicioDescarga,
        nroSerie: '',
        nroContenedor: '',
        estadoMercaderiaId: BigInt(6),
        estadoCalidadId: BigInt(10),
        entidadComercialId: descarga.clienteId,
        esCustodia: false,
        empresaId: temporada.empresaId,
        costoUnitario: costoUnitario,
        observaciones: null
      }];

      const movimientoIngreso = await crearMovimientoAlmacenService.crearMovimientoAlmacenCompleto(
        cabeceraIngreso,
        detallesIngreso,
        usuarioId,
        tx
      );


      // ============================================
      // PASO 6: ACTUALIZAR DESCARGA CON EL MOVIMIENTO DE INGRESO
      // ============================================
      // Solo se carga el stock. La salida y la prefactura NO nacen aquí: el cliente liquida varias descargas en una
      // orden de servicio con su propio precio y tonelaje, y la salida de stock se genera desde esa prefactura.
      // Se limpian movSalidaAlmacenId (si era una regeneración) para que la descarga vuelva a figurar como pendiente de facturar.
      await tx.descargaFaenaPesca.update({
        where: { id: descargaId },
        data: {
          movIngresoAlmacenId: movimientoIngreso.movimiento.id,
          movSalidaAlmacenId: null,
          actualizadoEn: new Date()
        }
      });

      const resultado = {
        descarga: {
          id: descarga.id,
          faenaPescaId: descarga.faenaPescaId
        },
        movimientoIngreso: {
          id: movimientoIngreso.movimiento.id,
          numeroDocumento: movimientoIngreso.movimiento.numeroDocumento,
          cantidadDetalles: movimientoIngreso.movimiento.detalles?.length || 0
        },
        mensaje: 'Descarga finalizada. Se cargó el stock con el movimiento de ingreso; queda pendiente de facturar con la orden de servicio del cliente.'
      };

      return resultado;

    } catch (error) {
      // console.error('❌ Error en finalizarDescargaConMovimientos:', error);
      throw error;
    }
  });
};

/**
 * Calcula el costo unitario para TemporadaPesca
 * 
 * IMPORTANTE: Usa la CUOTA de la temporada (propia + alquilada) como base de cálculo, NO las toneladas descargadas.
 * Esto es porque en pesca industrial los gastos se planifican para la cuota completa
 * autorizada por PRODUCE, independientemente de cuánto se pesque realmente.
 * 
 * Fórmula: Costo Unitario = Total Egresos (soles) ÷ (Cuota Propia + Cuota Alquilada)
 *
 * Los egresos salen de DetMovsEntregaRendir (ver egresosEntregaRendir.service.js). Los errores no se silencian:
 * un costo en cero por una falla aquí valorizaría mal el almacén sin que nadie lo note.
 */
async function calcularCostoUnitario(tx, temporadaPescaId, descargas) {
  // 1. Obtener la temporada con su cuota (propia + alquilada)
  const temporada = await tx.temporadaPesca.findUnique({
    where: { id: temporadaPescaId }
  });

  const cuotaTotal = Number(temporada?.cuotaPropiaTon || 0) + Number(temporada?.cuotaAlquiladaTon || 0);
  if (!(cuotaTotal > 0)) {
    // Sin cuota no hay base de cálculo: el costo unitario queda en cero (igual que antes)
    return 0;
  }

  // 2. Total de egresos (gastos reales de la entrega a rendir de la temporada, en soles)
  const totalEgresos = await calcularEgresosEntregaRendir(tx, 'TemporadaPesca', temporadaPescaId);

  // 3. Costo unitario = egresos ÷ cuota total
  return totalEgresos / cuotaTotal;
}

export default {
  finalizarDescargaConMovimientos
};