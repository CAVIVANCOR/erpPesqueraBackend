import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, DatabaseError } from "../../utils/errors.js";
import { ESTADO_ASIENTO_CONTABLE } from "../../utils/estados.constants.js";

/**
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * CONTROL DE TESORERIA - MOVIMIENTO DE CAJAS (1.1) Y DE CUENTAS CORRIENTES (1.2)
 * NO es el libro oficial: es el mismo formato del Libro de Caja y Bancos armado desde TESORERIA, para cruzarlo con el libro oficial (libroCajaBancos.service.js, que sale de
 * los asientos). En teoría ambos coinciden, porque cada movimiento de caja genera su asiento; las diferencias son lo que hay que conciliar (conciliacionCajaBancos.service.js).
 *   Formato 1.1 - cajas (cuentas 101, 102 y 103); Formato 1.2 - cuentas corrientes bancarias (cuentas 104 a 107)
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * La fuente son los MOVIMIENTOS DE CAJA de Tesorería: por cada cuenta corriente (caja o banco con su cuenta contable) se toma su libro de saldos (SaldoCuentaCorriente: la
 * cadena de saldos que se actualiza con cada movimiento) y de cada movimiento su fecha, descripción, medio de pago, entidad (razón social), N° de operación, importe y moneda.
 * La CUENTA CONTABLE ASOCIADA sale del asiento que generó ese movimiento (submódulo Movimientos de Caja + id del movimiento): sus líneas del lado contrario a la caja o banco.
 * Una salida repartida en varias cuentas (proveedor y comisión, por ejemplo) se muestra en una fila por contrapartida, en proporción a su importe; un movimiento sin
 * asiento sale con la cuenta asociada en blanco.
 *
 * Los importes están en la MONEDA DE CADA CUENTA (MN soles, US dólares), igual que su saldo en Tesorería; la columna MON la indica.
 * SALDO ANTERIOR = saldo de la cuenta al iniciar el periodo (el saldo inicial cargado en Tesorería más los movimientos previos). Fiscal excluye los movimientos gerenciales;
 * Gerencial muestra todos. El saldo corrido se recalcula sobre lo que se incluye, de modo que cada cuenta cuadra: saldo anterior + deudor - acreedor = saldo.
 */

const FORMATOS = {
  "1.1": { prefijos: ["101", "102", "103"], titulo: "CONTROL DE TESORERIA (no es el libro oficial) - Movimientos del Efectivo (Formato 1.1)", codigo: "CONTROL11" },
  "1.2": { prefijos: ["104", "105", "106", "107"], titulo: "CONTROL DE TESORERIA (no es el libro oficial) - Movimientos de la Cuenta Corriente (Formato 1.2)", codigo: "CONTROL12" },
};
const MESES = ["ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO", "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE"];
const MS_DIA = 24 * 3600 * 1000;
const r2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

// Las fechas se guardan a medianoche de Perú (UTC-5, sin horario de verano): el día local empieza a las 05:00 UTC. El cliente envía el día con su medianoche local.
const textoPeriodo = (desde, hasta) => {
  const d = new Date(desde.getTime() - 5 * 3600 * 1000);
  const h = new Date(hasta.getTime() - 5 * 3600 * 1000);
  const mismoMes = d.getUTCFullYear() === h.getUTCFullYear() && d.getUTCMonth() === h.getUTCMonth();
  const ultimoDia = new Date(Date.UTC(h.getUTCFullYear(), h.getUTCMonth() + 1, 0)).getUTCDate();
  if (mismoMes && d.getUTCDate() === 1 && h.getUTCDate() === ultimoDia) return `${MESES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  const f = (x) => `${String(x.getUTCDate()).padStart(2, "0")}/${String(x.getUTCMonth() + 1).padStart(2, "0")}/${x.getUTCFullYear()}`;
  return `${f(d)} AL ${f(h)}`;
};

const codigoMoneda = (moneda) => (!moneda || moneda.codigoSunat === "PEN" ? "MN" : String(moneda.codigoSunat || "").slice(0, 2));

export async function generarControlTesoreria({ empresaId, fechaDesde, fechaHasta, esGerencial = false, formato = "1.1" }) {
  try {
    const config = FORMATOS[formato];
    if (!config) throw new ValidationError("El formato del Libro de Caja y Bancos debe ser 1.1 (efectivo) o 1.2 (cuenta corriente).");
    if (!empresaId) throw new ValidationError("Seleccione la empresa del Libro de Caja y Bancos.");
    const desde = fechaDesde ? new Date(fechaDesde) : null;
    const hasta = fechaHasta ? new Date(fechaHasta) : null;
    if (!desde || Number.isNaN(desde.getTime()) || !hasta || Number.isNaN(hasta.getTime())) {
      throw new ValidationError("Indique el rango de fechas (desde y hasta) del Libro de Caja y Bancos.");
    }
    if (hasta < desde) throw new ValidationError("La fecha hasta no puede ser anterior a la fecha desde.");
    const hastaExclusivo = new Date(hasta.getTime() + MS_DIA);

    const empresa = await prisma.empresa.findUnique({ where: { id: BigInt(empresaId) }, select: { razonSocial: true, ruc: true } });
    if (!empresa) throw new NotFoundError("La empresa no existe.");

    // Cajas o bancos de la empresa con su cuenta contable del formato pedido
    const cuentasCorrientes = await prisma.cuentaCorriente.findMany({
      where: { empresaId: BigInt(empresaId), cuentaContable: { OR: config.prefijos.map((prefijo) => ({ codigoCuenta: { startsWith: prefijo } })) } },
      select: {
        id: true,
        numeroCuenta: true,
        descripcion: true,
        banco: { select: { nombre: true } },
        moneda: { select: { codigoSunat: true } },
        cuentaContable: { select: { codigoCuenta: true, nombreCuenta: true } },
      },
    });
    if (cuentasCorrientes.length === 0) {
      return { empresa, periodo: textoPeriodo(desde, hasta), formato, titulo: config.titulo, codigoLibro: config.codigo, libro: esGerencial ? "GERENCIAL" : "FISCAL", expresadoEn: "MONEDA DE CADA CUENTA (MN = SOLES, US = DOLARES)", cuentas: [] };
    }

    // Libro de saldos de todas esas cuentas hasta el fin del periodo: lo anterior fija el saldo anterior y lo del periodo es el detalle
    const filas = await prisma.saldoCuentaCorriente.findMany({
      where: { empresaId: BigInt(empresaId), cuentaCorrienteId: { in: cuentasCorrientes.map((c) => c.id) }, fecha: { lt: hastaExclusivo } },
      orderBy: [{ fecha: "asc" }, { id: "asc" }],
      select: {
        id: true,
        cuentaCorrienteId: true,
        fecha: true,
        ingresos: true,
        egresos: true,
        saldoAnterior: true,
        saldoActual: true,
        movimientoCajaId: true,
        movimientoCaja: {
          select: {
            id: true,
            esGerencial: true,
            refOperacionEspecializadaMovCaja: true,
            fechaOperacionMovCaja: true,
            descripcion: true,
            numeroOperacionPagoBanco: true,
            fechaOperacionPagoBanco: true,
            medioPago: { select: { codigo: true } },
            entidadComercial: { select: { razonSocial: true } },
          },
        },
      },
    });

    // Asientos de los movimientos del periodo (para la cuenta asociada y el documento)
    const submodulo = await prisma.submoduloSistema.findFirst({ where: { nombreModeloOrigen: "MovimientoCaja", activo: true }, select: { id: true } });
    // Una transferencia entre cuentas propias son dos movimientos (salida y entrada) de la misma operación (refOperacionEspecializadaMovCaja) y su asiento cuelga de uno solo:
    // el otro usa el asiento de su operación
    const filasPeriodo = filas.filter((f) => f.movimientoCajaId && f.fecha >= desde);
    const refs = [...new Set(filasPeriodo.map((f) => f.movimientoCaja?.refOperacionEspecializadaMovCaja).filter(Boolean))];
    const hermanos = refs.length ? await prisma.movimientoCaja.findMany({ where: { refOperacionEspecializadaMovCaja: { in: refs } }, select: { id: true, refOperacionEspecializadaMovCaja: true } }) : [];
    const hermanosDeRef = new Map();
    for (const h of hermanos) hermanosDeRef.set(String(h.refOperacionEspecializadaMovCaja), [...(hermanosDeRef.get(String(h.refOperacionEspecializadaMovCaja)) || []), h.id]);
    const idsMovimientos = [...new Set([...filasPeriodo.map((f) => f.movimientoCajaId), ...hermanos.map((h) => h.id)])];
    const asientos = submodulo && idsMovimientos.length
      ? await prisma.asientoContable.findMany({
          where: { submoduloOrigenId: submodulo.id, procesoOrigenId: { in: idsMovimientos }, estadoId: { not: ESTADO_ASIENTO_CONTABLE.ANULADO } },
          orderBy: { id: "asc" },
          select: {
            numeroAsiento: true,
            procesoOrigenId: true,
            glosa: true,
            detalles: {
              select: {
                debe: true,
                haber: true,
                numeroDocumentoOrigen: true,
                fechaDocumentoOrigen: true,
                tipoDocumentoOrigen: { select: { codigo: true } },
                planCuenta: { select: { codigoCuenta: true, nombreCuenta: true } },
              },
            },
          },
        })
      : [];
    const asientosDe = new Map();
    for (const a of asientos) asientosDe.set(String(a.procesoOrigenId), [...(asientosDe.get(String(a.procesoOrigenId)) || []), a]);

    const filasDe = new Map();
    for (const f of filas) filasDe.set(String(f.cuentaCorrienteId), [...(filasDe.get(String(f.cuentaCorrienteId)) || []), f]);

    const resultado = [];
    for (const cc of cuentasCorrientes) {
      const filasCuenta = filasDe.get(String(cc.id)) || [];
      const codigoContable = cc.cuentaContable.codigoCuenta;
      const moneda = codigoMoneda(cc.moneda);
      let corrido = 0;
      let saldoAnterior = null;
      let hayFilasPrevias = false;
      const movimientos = [];

      for (const fila of filasCuenta) {
        const mov = fila.movimientoCaja;
        // Fila sin movimiento = saldo inicial cargado en Tesorería: fija el punto de partida si es lo primero que tiene la cuenta
        if (!fila.movimientoCajaId || !mov) {
          if (!hayFilasPrevias) corrido = r2(fila.saldoActual);
          hayFilasPrevias = true;
          continue;
        }
        // Sin saldo inicial cargado, la cuenta arranca con el saldo anterior de su primer movimiento
        if (!hayFilasPrevias) corrido = r2(fila.saldoAnterior);
        hayFilasPrevias = true;
        // Fiscal: sin movimientos gerenciales (el saldo corrido se recalcula sobre lo incluido)
        if (!esGerencial && mov.esGerencial) continue;
        const ingreso = r2(fila.ingresos);
        const egreso = r2(fila.egresos);
        if (fila.fecha < desde) {
          corrido = r2(corrido + ingreso - egreso);
          continue;
        }
        if (saldoAnterior === null) saldoAnterior = corrido;

        const esIngreso = ingreso > 0;
        const importe = esIngreso ? ingreso : egreso;
        // Asiento propio; si no tiene, el de otro movimiento de su misma operación que toque esta cuenta (transferencia entre cuentas propias)
        const asientosHermanos = (hermanosDeRef.get(String(mov.refOperacionEspecializadaMovCaja)) || [])
          .filter((id) => String(id) !== String(mov.id))
          .flatMap((id) => asientosDe.get(String(id)) || [])
          .filter((a) => a.detalles.some((d) => d.planCuenta.codigoCuenta === codigoContable));
        const asientosMov = asientosDe.get(String(mov.id)) || (asientosHermanos.length ? asientosHermanos.slice(0, 1) : []);
        const lineas = asientosMov.flatMap((a) => a.detalles.map((d) => ({ ...d, numeroAsiento: a.numeroAsiento })));
        // Contrapartidas: líneas de otras cuentas, del lado contrario al de la caja o banco (ingreso: haber; salida: debe)
        const contrarias = lineas.filter((l) => l.planCuenta.codigoCuenta !== codigoContable && (esIngreso ? Number(l.haber) > 0 : Number(l.debe) > 0));
        const totalContrario = contrarias.reduce((a, l) => a + Number(esIngreso ? l.haber : l.debe), 0);
        const reparto = contrarias.length > 0 && totalContrario > 0
          ? contrarias.map((l) => ({ linea: l, importe: r2((importe * Number(esIngreso ? l.haber : l.debe)) / totalContrario) }))
          : [{ linea: null, importe }];
        // Ajuste de centavos por redondeo: la última fila absorbe la diferencia
        const diferencia = r2(importe - reparto.reduce((a, x) => a + x.importe, 0));
        if (diferencia !== 0) reparto[reparto.length - 1].importe = r2(reparto[reparto.length - 1].importe + diferencia);

        const lineaDeCaja = lineas.find((l) => l.planCuenta.codigoCuenta === codigoContable);
        const numeroRegistro = lineaDeCaja?.numeroAsiento || asientosMov[0]?.numeroAsiento || `MC-${mov.id}`;
        const descripcion = mov.descripcion || asientosMov[0]?.glosa || "";
        for (const { linea: contraria, importe: parte } of reparto) {
          // Documento de la transacción: el de la contrapartida o de la caja/banco en el asiento; si no hay, el N° de operación bancaria del movimiento
          const conDocumento = [contraria, lineaDeCaja].find((l) => l?.numeroDocumentoOrigen);
          corrido = r2(corrido + (esIngreso ? parte : -parte));
          movimientos.push({
            numeroRegistro,
            fechaOperacion: mov.fechaOperacionMovCaja || fila.fecha,
            medioPago: mov.medioPago?.codigo || "",
            descripcion,
            razonSocial: mov.entidadComercial?.razonSocial || "",
            tipoDocumento: conDocumento?.tipoDocumentoOrigen?.codigo || "",
            numeroDocumento: conDocumento?.numeroDocumentoOrigen || mov.numeroOperacionPagoBanco || "",
            fechaDocumento: conDocumento?.fechaDocumentoOrigen || mov.fechaOperacionPagoBanco || null,
            moneda,
            cuentaAsociadaCodigo: contraria?.planCuenta?.codigoCuenta || "",
            cuentaAsociadaNombre: contraria?.planCuenta?.nombreCuenta || "",
            deudor: esIngreso ? parte : 0,
            acreedor: esIngreso ? 0 : parte,
            saldo: corrido,
          });
        }
      }
      if (saldoAnterior === null) saldoAnterior = corrido; // sin movimientos en el periodo: el saldo anterior es el saldo vigente

      const totalDeudor = r2(movimientos.reduce((a, m) => a + m.deudor, 0));
      const totalAcreedor = r2(movimientos.reduce((a, m) => a + m.acreedor, 0));
      if (movimientos.length === 0 && saldoAnterior === 0) continue;
      resultado.push({
        codigo: codigoContable,
        nombre: cc.cuentaContable.nombreCuenta,
        banco: cc.banco?.nombre || "",
        numeroCuenta: cc.numeroCuenta || "",
        descripcionCuenta: cc.descripcion || "",
        moneda,
        saldoAnterior,
        movimientos,
        totalDeudor,
        totalAcreedor,
        saldoFinal: corrido,
        // Saldo que Tesorería tiene en su libro de saldos (solo comparable cuando se incluye todo): si no coincide con la suma de los movimientos se avisa en el reporte
        saldoTesoreria: esGerencial && filasCuenta.length > 0 ? r2(filasCuenta[filasCuenta.length - 1].saldoActual) : null,
      });
    }
    resultado.sort((a, b) => String(a.codigo).localeCompare(String(b.codigo)) || String(a.numeroCuenta).localeCompare(String(b.numeroCuenta)));

    return {
      empresa,
      periodo: textoPeriodo(desde, hasta),
      fechaDesde: desde,
      fechaHasta: hasta,
      formato,
      titulo: config.titulo,
      codigoLibro: config.codigo,
      libro: esGerencial ? "GERENCIAL" : "FISCAL",
      expresadoEn: "MONEDA DE CADA CUENTA (MN = SOLES, US = DOLARES)",
      cuentas: resultado,
    };
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && String(err.code).startsWith("P")) throw new DatabaseError("Error de base de datos al generar el control de Tesorería de caja y bancos", err.message);
    throw err;
  }
}

export default { generarControlTesoreria };
