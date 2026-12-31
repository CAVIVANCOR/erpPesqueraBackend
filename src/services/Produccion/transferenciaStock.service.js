// src/services/Produccion/transferenciaStock.service.js
// TRANSFERENCIA DE STOCK ENTRE ALMACENES (de la misma planta o de otra) elegiendo los lotes del saldo. La usan dos flujos:
//  - La pantalla "Transferir insumos entre almacenes/plantas": la mercadería viaja al costo promedio del almacén de origen (el costo no cambia por mover stock).
//  - El Parte de Producción: la mercadería viaja al almacén de proceso de la planta al COSTO QUE EL USUARIO ESCRIBIÓ en el parte.
// Cada lote conserva su lote, fechas, estado y calidad al llegar al destino. El concepto de movimiento de cada par de almacenes se busca y, si no existe, se CREA
// (con su descripción armada estándar); lo creado se informa al usuario. Las funciones *EnTransaccion se reutilizan dentro de otras transacciones.
import prisma from "../../config/prismaClient.js";
import { ValidationError, NotFoundError, DatabaseError } from "../../utils/errors.js";
import crearMovimientoAlmacenService from "../Almacen/crearMovimientoAlmacen.service.js";
import { construirDescripcionArmada, normalizarDescripcion } from "../Almacen/conceptoMovAlmacen.service.js";

export const TIPO_MOVIMIENTO = { INGRESO: 2, SALIDA: 3, TRANSFERENCIA: 4 };
export const TIPO_CONCEPTO = { PRODUCCION: 3, ALMACEN: 4 };
export const TIPO_DOCUMENTO_ALMACEN = { VALE_INGRESO: 13, VALE_SALIDA: 14, TRANSFERENCIA: 15 };
const ESTADO_MOVIMIENTO_PENDIENTE = 30;
const MODULO_ALMACEN_ID = 6;
const TOLERANCIA = 0.0005;

export const num = (v) => Number(v || 0);
export const r2 = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;
export const r4 = (v) => Math.round((num(v) + Number.EPSILON) * 10000) / 10000;

export const manejarError = (err, accion) => {
  if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
  if (err.code && String(err.code).startsWith("P")) throw new DatabaseError(`Error de base de datos al ${accion}`, err.message);
  throw err;
};

/** Datos de la empresa que se repiten en todos los movimientos: su entidad (propietaria del stock propio) y el responsable de almacén. */
export const contextoEmpresa = async (tx, empresaId) => {
  const empresa = await tx.empresa.findUnique({ where: { id: BigInt(empresaId) }, select: { id: true, razonSocial: true, entidadComercialId: true } });
  if (!empresa) throw new NotFoundError("La empresa no existe.");
  const param = await tx.parametroAprobador.findFirst({ where: { empresaId: empresa.id, moduloSistemaId: MODULO_ALMACEN_ID, cesado: false }, orderBy: { vigenteDesde: "desc" } });
  if (!param?.personalRespId) throw new ValidationError(`No se encontró el responsable de almacén de ${empresa.razonSocial} (parámetro de aprobadores del módulo Almacén).`);
  return { empresa, personalRespAlmacen: param.personalRespId };
};

/**
 * Concepto de movimiento de un par de almacenes: lo busca y, si no existe, lo crea con su descripción armada estándar.
 * @returns {{ concepto, creado: boolean }}
 */
export const obtenerOCrearConcepto = async (tx, { tipoMovimientoId, tipoConceptoId, almacenOrigenId = null, almacenDestinoId = null, descripcion }) => {
  const llevaKardexOrigen = Boolean(almacenOrigenId) && tipoMovimientoId !== TIPO_MOVIMIENTO.INGRESO;
  const llevaKardexDestino = Boolean(almacenDestinoId) && tipoMovimientoId !== TIPO_MOVIMIENTO.SALIDA;
  const existente = await tx.conceptoMovAlmacen.findFirst({
    where: {
      activo: true,
      esCustodia: false,
      tipoMovimientoId,
      tipoConceptoId,
      // El otro extremo de una salida o un ingreso suele ser un almacén virtual (cliente, proveedor, proceso concluido): no se exige. Solo cuenta el almacén que lleva kardex.
      ...(tipoMovimientoId === TIPO_MOVIMIENTO.SALIDA ? { almacenOrigenId } : tipoMovimientoId === TIPO_MOVIMIENTO.INGRESO ? { almacenDestinoId } : { almacenOrigenId, almacenDestinoId }),
      llevaKardexOrigen,
      llevaKardexDestino,
    },
    orderBy: { id: "asc" },
  });
  if (existente) return { concepto: existente, creado: false };
  const referencia = await tx.almacen.findUnique({ where: { id: BigInt(almacenOrigenId || almacenDestinoId) }, select: { tipoAlmacenId: true } });
  const datos = {
    descripcion: normalizarDescripcion(descripcion),
    almacenOrigenId: almacenOrigenId ? BigInt(almacenOrigenId) : null,
    almacenDestinoId: almacenDestinoId ? BigInt(almacenDestinoId) : null,
    llevaKardexOrigen,
    llevaKardexDestino,
    esCustodia: false,
    tipoConceptoId: BigInt(tipoConceptoId),
    tipoMovimientoId: BigInt(tipoMovimientoId),
    tipoAlmacenId: referencia.tipoAlmacenId,
    activo: true,
  };
  const descripcionArmada = await construirDescripcionArmada(datos, tx);
  const concepto = await tx.conceptoMovAlmacen.create({ data: { ...datos, descripcionArmada } });
  return { concepto, creado: true };
};

/** Serie activa del documento de almacén según el tipo de almacén; si no hay una exacta, la primera activa de la empresa (se avisa). */
export const serieDocumento = async (tx, { empresaId, tipoDocumentoId, almacenId, avisos }) => {
  const almacen = await tx.almacen.findUnique({ where: { id: BigInt(almacenId) }, select: { nombre: true, tipoAlmacenId: true } });
  if (!almacen) throw new NotFoundError(`El almacén ${almacenId} no existe.`);
  const base = { empresaId: BigInt(empresaId), tipoDocumentoId: BigInt(tipoDocumentoId), activo: true };
  let serie = await tx.serieDoc.findFirst({ where: { ...base, tipoAlmacenId: almacen.tipoAlmacenId }, orderBy: { id: "asc" } });
  if (!serie) {
    serie = await tx.serieDoc.findFirst({ where: base, orderBy: { id: "asc" } });
    if (serie) avisos?.push(`No había una serie del documento de almacén ${tipoDocumentoId} para el tipo de almacén de "${almacen.nombre}": se usó la serie ${serie.serie}. Cree la serie correspondiente en Series de Documentos si desea separarlas.`);
  }
  if (!serie) throw new ValidationError(`No hay una serie activa para el documento de almacén ${tipoDocumentoId} en esta empresa: créela en Series de Documentos.`);
  return serie;
};

/** Peso del detalle a partir del factor de conversión de la unidad de medida del producto. */
export const pesoPorFactor = (producto, cantidad) => num(cantidad) * num(producto?.unidadMedida?.factorConversion);

/**
 * Transfiere lotes de stock al almacén de destino.
 * @param lineas [{ saldoId, cantidad, costo? }]  costo opcional: si falta se usa el costo promedio del almacén de origen
 * @returns { movimientos, porSaldo: Map(saldoId -> { detalleId, movimientoId, saldo }), enDestino: [lineas que ya estaban en el destino], conceptosCreados, avisos }
 */
export const transferirEnTransaccion = async (tx, { empresaId, almacenDestinoId, lineas, fecha, observaciones, parteProduccionId = null, tipoConceptoId = TIPO_CONCEPTO.ALMACEN, descripcionConcepto = "TRANSFERENCIA ENTRE ALMACENES", usuarioId }) => {
  if (!almacenDestinoId) throw new ValidationError("Seleccione el almacén de destino.");
  if (!Array.isArray(lineas) || lineas.length === 0) throw new ValidationError("Indique al menos un lote a transferir.");
  const { empresa, personalRespAlmacen } = await contextoEmpresa(tx, empresaId);
  const avisos = [];
  const conceptosCreados = [];

  const saldos = await tx.saldosDetProductoCliente.findMany({ where: { id: { in: lineas.map((l) => BigInt(l.saldoId)) } } });
  const saldoPorId = new Map(saldos.map((s) => [String(s.id), s]));
  const productos = new Map((await tx.producto.findMany({ where: { id: { in: [...new Set(saldos.map((s) => s.productoId))] } }, select: { id: true, descripcionArmada: true, unidadMedida: { select: { factorConversion: true } } } })).map((p) => [String(p.id), p]));
  const almacenes = new Map((await tx.almacen.findMany({ where: { id: { in: [...new Set([...saldos.map((s) => s.almacenId), BigInt(almacenDestinoId)])] } }, select: { id: true, nombre: true } })).map((a) => [String(a.id), a.nombre]));

  const aTransferir = [];
  const enDestino = [];
  for (const l of lineas) {
    const s = saldoPorId.get(String(l.saldoId));
    if (!s) throw new ValidationError(`El lote ${l.saldoId} ya no existe: vuelva a abrir la selección de lotes.`);
    if (String(s.empresaId) !== String(empresa.id) || s.esCustodia || String(s.clienteId) !== String(empresa.entidadComercialId)) {
      throw new ValidationError(`El lote ${l.saldoId} no es mercadería propia de ${empresa.razonSocial}: solo se transfiere stock propio.`);
    }
    const producto = productos.get(String(s.productoId));
    const cantidad = r4(l.cantidad);
    if (!(cantidad > 0)) throw new ValidationError(`Indique la cantidad a transferir de ${producto.descripcionArmada}.`);
    if (cantidad > num(s.saldoCantidad) + TOLERANCIA) {
      throw new ValidationError(`${producto.descripcionArmada} (lote "${s.lote || "-"}" en ${almacenes.get(String(s.almacenId))}): solo hay ${num(s.saldoCantidad)} y quiere transferir ${cantidad}.`);
    }
    if (String(s.almacenId) === String(almacenDestinoId)) enDestino.push({ ...l, saldo: s });
    else aTransferir.push({ ...l, cantidad, saldo: s, producto });
  }

  const movimientos = [];
  const porSaldo = new Map();
  const grupos = new Map();
  aTransferir.forEach((l) => {
    const k = String(l.saldo.almacenId);
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(l);
  });
  for (const [almacenOrigenId, grupo] of grupos) {
    const { concepto, creado } = await obtenerOCrearConcepto(tx, {
      tipoMovimientoId: TIPO_MOVIMIENTO.TRANSFERENCIA,
      tipoConceptoId,
      almacenOrigenId: BigInt(almacenOrigenId),
      almacenDestinoId: BigInt(almacenDestinoId),
      descripcion: descripcionConcepto,
    });
    if (creado) conceptosCreados.push(concepto.descripcionArmada);
    const serie = await serieDocumento(tx, { empresaId, tipoDocumentoId: TIPO_DOCUMENTO_ALMACEN.TRANSFERENCIA, almacenId: almacenOrigenId, avisos });

    // Costo de la línea: el escrito por el usuario o, si no hay, el costo promedio del almacén de origen
    const costosPromedio = new Map(
      (await tx.saldosProductoCliente.findMany({ where: { empresaId: empresa.id, almacenId: BigInt(almacenOrigenId), productoId: { in: grupo.map((g) => g.saldo.productoId) }, custodia: false, clienteId: empresa.entidadComercialId }, select: { productoId: true, costoUnitarioPromedio: true } })).map((c) => [String(c.productoId), num(c.costoUnitarioPromedio)]),
    );
    const detalles = grupo.map((l) => {
      const s = l.saldo;
      const proporcion = num(s.saldoCantidad) > 0 ? l.cantidad / num(s.saldoCantidad) : 1;
      return {
        productoId: s.productoId,
        cantidad: l.cantidad,
        peso: num(s.saldoPeso) > 0 ? r4(num(s.saldoPeso) * proporcion) : pesoPorFactor(l.producto, l.cantidad),
        // El lote conserva sus datos al llegar al almacén de destino
        lote: s.lote || "",
        fechaProduccion: s.fechaProduccion,
        fechaVencimiento: s.fechaVencimiento,
        fechaIngreso: s.fechaIngreso,
        nroSerie: s.nroSerie || "",
        nroContenedor: s.numContenedor || "",
        estadoMercaderiaId: s.estadoId,
        estadoCalidadId: s.estadoCalidadId,
        entidadComercialId: s.clienteId,
        esCustodia: false,
        empresaId: empresa.id,
        costoUnitario: l.costo !== undefined && l.costo !== null && l.costo !== "" ? r4(l.costo) : r4(costosPromedio.get(String(s.productoId)) || 0),
        ubicacionFisicaOrigenId: s.ubicacionFisicaId || null,
        permitirDimensionesNulas: true,
      };
    });
    const resultado = await crearMovimientoAlmacenService.crearMovimientoAlmacenCompleto(
      {
        empresaId: empresa.id,
        tipoDocumentoId: TIPO_DOCUMENTO_ALMACEN.TRANSFERENCIA,
        conceptoMovAlmacenId: concepto.id,
        serieDocId: serie.id,
        fechaDocumento: fecha ? new Date(fecha) : new Date(),
        entidadComercialId: empresa.entidadComercialId,
        estadoDocAlmacenId: ESTADO_MOVIMIENTO_PENDIENTE,
        esCustodia: false,
        personalRespAlmacen,
        parteProduccionId: parteProduccionId ? BigInt(parteProduccionId) : null,
        observaciones: observaciones || `Transferencia de ${almacenes.get(almacenOrigenId)} a ${almacenes.get(String(almacenDestinoId))}`,
      },
      detalles,
      usuarioId,
      tx,
    );
    const detallesCreados = await tx.detalleMovimientoAlmacen.findMany({ where: { movimientoAlmacenId: resultado.movimiento.id }, orderBy: { id: "asc" }, select: { id: true } });
    grupo.forEach((l, i) => porSaldo.set(String(l.saldoId), { detalleId: detallesCreados[i].id, movimientoId: resultado.movimiento.id, saldo: l.saldo }));
    movimientos.push({ id: Number(resultado.movimiento.id), numeroDocumento: resultado.movimiento.numeroDocumento, almacenOrigen: almacenes.get(almacenOrigenId), almacenDestino: almacenes.get(String(almacenDestinoId)), lineas: grupo.length });
  }
  return { movimientos, porSaldo, enDestino, conceptosCreados, avisos };
};

/** Transferencia independiente (pantalla "Transferir insumos entre almacenes/plantas"): al costo promedio del almacén de origen. */
export const transferirStock = async (datos, usuarioId) => {
  try {
    return await prisma.$transaction(
      async (tx) => {
        const r = await transferirEnTransaccion(tx, {
          empresaId: datos.empresaId,
          almacenDestinoId: datos.almacenDestinoId,
          lineas: (datos.lineas || []).map((l) => ({ saldoId: l.saldoId, cantidad: l.cantidad })),
          fecha: datos.fecha,
          observaciones: datos.observaciones,
          usuarioId,
        });
        if (r.movimientos.length === 0) throw new ValidationError("Todos los lotes elegidos ya están en el almacén de destino: no hay nada que transferir.");
        return {
          movimientos: r.movimientos,
          conceptosCreados: r.conceptosCreados,
          avisos: r.avisos,
          mensaje: `Se generó ${r.movimientos.length === 1 ? "la transferencia" : "las transferencias"} ${r.movimientos.map((m) => m.numeroDocumento).join(", ")}.${r.conceptosCreados.length ? ` Se creó el concepto de movimiento: ${r.conceptosCreados.join("; ")}.` : ""}`,
        };
      },
      { timeout: 120000, maxWait: 15000 },
    );
  } catch (err) {
    manejarError(err, "transferir el stock entre almacenes");
  }
};

export default { transferirStock };
