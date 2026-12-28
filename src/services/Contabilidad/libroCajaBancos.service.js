import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, DatabaseError } from "../../utils/errors.js";
import { ESTADO_ASIENTO_CONTABLE } from "../../utils/estados.constants.js";

/**
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * LIBRO DE CAJA Y BANCOS OFICIAL (SUNAT)
 *   Formato 1.1 - Detalle de los movimientos del EFECTIVO (cajas: cuentas 101, 102 y 103)
 *   Formato 1.2 - Detalle de los movimientos de la CUENTA CORRIENTE (bancos: cuentas 104 a 107)
 * ═══════════════════════════════════════════════════════════════════════════════════════════
 * Es un libro CONTABLE: sale de los ASIENTOS (Libro Diario) de las cuentas de efectivo y debe coincidir con el Libro Mayor y el Balance de Comprobación. Por cada línea de efectivo:
 * número de registro (asiento), fecha de la operación, descripción, documento de la transacción, la CUENTA CONTABLE ASOCIADA (contrapartida del mismo asiento), deudor, acreedor y saldo,
 * en SOLES. Una línea con varias contrapartidas se reparte en una fila por contrapartida, proporcional al importe de cada una.
 *
 * ENRIQUECIMIENTO desde Tesorería: cuando el asiento nace de un movimiento de caja (submódulo Movimientos de Caja), se agregan del movimiento el medio de pago, la razón social, el
 * N° de operación y la cuenta corriente (banco y N° de cuenta) a la que pertenece la línea. En el formato 1.2 el libro se agrupa por cuenta bancaria; una línea que no se puede
 * atribuir a una cuenta corriente (p. ej. un desembolso de préstamo) sale bajo "SIN CUENTA CORRIENTE IDENTIFICADA" de su cuenta contable.
 *
 * OFICIAL = solo asientos APROBADOS. Con incluirPendientes = true (etapa de prueba, con confirmación del usuario) entran también los PENDIENTES y el libro sale como BORRADOR.
 * Fiscal excluye los asientos gerenciales; Gerencial muestra todos. Nunca incluye anulados.
 * La versión desde Tesorería (controlTesoreriaCajaBancos.service.js) sirve para cruzar ambas; sus diferencias se concilian en conciliacionCajaBancos.service.js.
 */

export const FORMATOS_LIBRO = {
  "1.1": { prefijos: ["101", "102", "103"], titulo: "Formato 1.1 - Libro de Caja y Bancos - Detalle de los Movimientos del Efectivo", codigo: "CTLIBR11" },
  "1.2": { prefijos: ["104", "105", "106", "107"], titulo: "Formato 1.2 - Libro de Caja y Bancos - Detalle de los Movimientos de la Cuenta Corriente", codigo: "CTLIBR12" },
};
const MESES = ["ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO", "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE"];
const MS_DIA = 24 * 3600 * 1000;
const SIN_IDENTIFICAR = "SIN CUENTA CORRIENTE IDENTIFICADA";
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
const filtroPrefijos = (prefijos) => ({ OR: prefijos.map((prefijo) => ({ codigoCuenta: { startsWith: prefijo } })) });

export async function generar({ empresaId, fechaDesde, fechaHasta, esGerencial = false, formato = "1.1", incluirPendientes = false }) {
  try {
    const config = FORMATOS_LIBRO[formato];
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

    const estados = incluirPendientes ? [ESTADO_ASIENTO_CONTABLE.APROBADO, ESTADO_ASIENTO_CONTABLE.PENDIENTE] : [ESTADO_ASIENTO_CONTABLE.APROBADO];
    const filtroAsiento = { empresaId: BigInt(empresaId), ...(esGerencial ? {} : { esGerencial: false }) };
    const cuentaEfectivo = { planCuenta: filtroPrefijos(config.prefijos) };

    // Asientos pendientes del periodo que NO entran (para que la pantalla pregunte si se quieren incluir como borrador)
    const pendientesExcluidos = incluirPendientes
      ? 0
      : await prisma.asientoContable.count({
          where: { ...filtroAsiento, estadoId: ESTADO_ASIENTO_CONTABLE.PENDIENTE, fechaAsiento: { gte: desde, lt: hastaExclusivo }, detalles: { some: cuentaEfectivo } },
        });

    // Todas las líneas de efectivo hasta el fin del periodo: lo anterior forma el saldo anterior y lo del periodo es el detalle
    const lineas = await prisma.detalleAsientoContable.findMany({
      where: { ...cuentaEfectivo, asientoContable: { ...filtroAsiento, estadoId: { in: estados }, fechaAsiento: { lt: hastaExclusivo } } },
      include: {
        planCuenta: { select: { id: true, codigoCuenta: true, nombreCuenta: true } },
        tipoDocumentoOrigen: { select: { codigo: true } },
        entidadComercial: { select: { razonSocial: true } },
        asientoContable: {
          select: { id: true, numeroAsiento: true, fechaAsiento: true, glosa: true, estadoId: true, esSaldoInicial: true, submoduloOrigenId: true, procesoOrigenId: true, moneda: { select: { codigoSunat: true } } },
        },
      },
      orderBy: [{ asientoContable: { fechaAsiento: "asc" } }, { asientoContable: { numeroAsiento: "asc" } }, { numeroLinea: "asc" }],
    });

    // Contrapartidas: las demás líneas de los asientos que tocan efectivo dentro del periodo
    const idsPeriodo = [...new Set(lineas.filter((l) => l.asientoContable.fechaAsiento >= desde).map((l) => l.asientoContableId))];
    const todas = idsPeriodo.length
      ? await prisma.detalleAsientoContable.findMany({
          where: { asientoContableId: { in: idsPeriodo } },
          select: { id: true, asientoContableId: true, debe: true, haber: true, numeroDocumentoOrigen: true, fechaDocumentoOrigen: true, tipoDocumentoOrigen: { select: { codigo: true } }, entidadComercial: { select: { razonSocial: true } }, planCuenta: { select: { codigoCuenta: true, nombreCuenta: true } } },
        })
      : [];
    const lineasDe = new Map();
    for (const l of todas) lineasDe.set(String(l.asientoContableId), [...(lineasDe.get(String(l.asientoContableId)) || []), l]);

    // Enriquecimiento con el movimiento de caja que originó el asiento y atribución de cada línea a su cuenta corriente
    const submodulo = await prisma.submoduloSistema.findFirst({ where: { nombreModeloOrigen: "MovimientoCaja", activo: true }, select: { id: true } });
    const idsMovimientos = [...new Set(lineas.filter((l) => submodulo && l.asientoContable.submoduloOrigenId === submodulo.id && l.asientoContable.procesoOrigenId).map((l) => l.asientoContable.procesoOrigenId))];
    const [movimientos, cuentasCorrientes] = await Promise.all([
      idsMovimientos.length
        ? prisma.movimientoCaja.findMany({
            where: { id: { in: idsMovimientos } },
            select: { id: true, refOperacionEspecializadaMovCaja: true, descripcion: true, numeroOperacionPagoBanco: true, fechaOperacionPagoBanco: true, fechaOperacionMovCaja: true, medioPago: { select: { codigo: true } }, entidadComercial: { select: { razonSocial: true } } },
          })
        : [],
      prisma.cuentaCorriente.findMany({
        where: { empresaId: BigInt(empresaId), cuentaContable: filtroPrefijos(config.prefijos) },
        select: { id: true, numeroCuenta: true, descripcion: true, banco: { select: { nombre: true } }, moneda: { select: { codigoSunat: true } }, cuentaContable: { select: { codigoCuenta: true } } },
      }),
    ]);
    // En una transferencia entre cuentas propias el asiento cuelga de un solo movimiento de la operación: la cuenta corriente de cada línea se busca en todos los movimientos de la misma operación
    const refs = [...new Set(movimientos.map((m) => m.refOperacionEspecializadaMovCaja).filter(Boolean))];
    const movimientosOperacion = refs.length ? await prisma.movimientoCaja.findMany({ where: { refOperacionEspecializadaMovCaja: { in: refs } }, select: { id: true, refOperacionEspecializadaMovCaja: true } }) : [];
    const saldosMov = movimientosOperacion.length
      ? await prisma.saldoCuentaCorriente.findMany({
          where: { movimientoCajaId: { in: movimientosOperacion.map((m) => m.id) } },
          select: { movimientoCajaId: true, cuentaCorrienteId: true, cuentaCorriente: { select: { cuentaContable: { select: { codigoCuenta: true } } } } },
        })
      : [];
    const operacionDe = new Map(movimientosOperacion.map((m) => [String(m.id), String(m.refOperacionEspecializadaMovCaja)]));
    const movimientoPorId = new Map(movimientos.map((m) => [String(m.id), m]));
    const cuentaCorrientePorId = new Map(cuentasCorrientes.map((c) => [String(c.id), c]));
    const cuentasDeContable = new Map();
    for (const cc of cuentasCorrientes) cuentasDeContable.set(cc.cuentaContable.codigoCuenta, [...(cuentasDeContable.get(cc.cuentaContable.codigoCuenta) || []), cc]);

    /** Cuenta corriente de una línea: la del movimiento que la originó; si no, la cuenta cuyo N° figura en la glosa; si no, la única de esa cuenta contable. */
    const cuentaCorrienteDe = (linea) => {
      const codigo = linea.planCuenta.codigoCuenta;
      const asiento = linea.asientoContable;
      if (submodulo && asiento.submoduloOrigenId === submodulo.id && asiento.procesoOrigenId) {
        const operacion = operacionDe.get(String(asiento.procesoOrigenId));
        const delCodigo = saldosMov.filter((s) => s.cuentaCorriente?.cuentaContable?.codigoCuenta === codigo && (String(s.movimientoCajaId) === String(asiento.procesoOrigenId) || (operacion && operacionDe.get(String(s.movimientoCajaId)) === operacion)));
        const fila = delCodigo.find((s) => String(s.movimientoCajaId) === String(asiento.procesoOrigenId)) || delCodigo[0];
        if (fila) return cuentaCorrientePorId.get(String(fila.cuentaCorrienteId)) || null;
      }
      const candidatas = cuentasDeContable.get(codigo) || [];
      const texto = `${linea.glosa || ""} ${asiento.glosa || ""}`;
      const porGlosa = candidatas.find((c) => c.numeroCuenta && c.numeroCuenta !== "S/N" && texto.includes(c.numeroCuenta));
      if (porGlosa) return porGlosa;
      return candidatas.length === 1 ? candidatas[0] : null;
    };

    const grupos = new Map();
    const asegurarGrupo = (linea, cc) => {
      const clave = `${linea.planCuentaId}|${cc ? cc.id : 0}`;
      if (!grupos.has(clave)) {
        grupos.set(clave, {
          codigo: linea.planCuenta.codigoCuenta,
          nombre: linea.planCuenta.nombreCuenta,
          banco: cc?.banco?.nombre || "",
          numeroCuenta: cc ? cc.numeroCuenta || "" : SIN_IDENTIFICAR,
          descripcionCuenta: cc?.descripcion || "",
          moneda: cc ? codigoMoneda(cc.moneda) : null,
          saldoAnterior: 0,
          corrido: 0,
          movimientos: [],
        });
      }
      return grupos.get(clave);
    };

    const asientosPendientesIncluidos = new Set();
    for (const linea of lineas) {
      const cc = cuentaCorrienteDe(linea);
      const grupo = asegurarGrupo(linea, cc);
      const esDeudor = Number(linea.debe) > 0;
      const importe = r2(esDeudor ? linea.debe : linea.haber);
      const asiento = linea.asientoContable;
      grupo.moneda = grupo.moneda || codigoMoneda(asiento.moneda);
      if (asiento.fechaAsiento < desde) {
        grupo.corrido = r2(grupo.corrido + (esDeudor ? importe : -importe));
        grupo.saldoAnterior = grupo.corrido;
        continue;
      }
      if (importe === 0) continue;
      if (Number(asiento.estadoId) === ESTADO_ASIENTO_CONTABLE.PENDIENTE) asientosPendientesIncluidos.add(String(asiento.id));

      // Contrapartidas del mismo asiento (lado contrario); si no hay, una sola fila sin cuenta asociada
      const lineasAsiento = lineasDe.get(String(linea.asientoContableId)) || [];
      const contrarias = lineasAsiento.filter((l) => String(l.id) !== String(linea.id) && (esDeudor ? Number(l.haber) > 0 : Number(l.debe) > 0));
      const totalContrario = contrarias.reduce((a, l) => a + Number(esDeudor ? l.haber : l.debe), 0);
      const reparto = contrarias.length > 0 && totalContrario > 0
        ? contrarias.map((l) => ({ linea: l, importe: r2((importe * Number(esDeudor ? l.haber : l.debe)) / totalContrario) }))
        : [{ linea: null, importe }];
      const diferencia = r2(importe - reparto.reduce((a, x) => a + x.importe, 0)); // la última fila absorbe los centavos del redondeo
      if (diferencia !== 0) reparto[reparto.length - 1].importe = r2(reparto[reparto.length - 1].importe + diferencia);

      const mov = submodulo && asiento.submoduloOrigenId === submodulo.id ? movimientoPorId.get(String(asiento.procesoOrigenId)) : null;
      for (const { linea: contraria, importe: parte } of reparto) {
        const conDocumento = [linea, contraria].find((l) => l?.numeroDocumentoOrigen);
        grupo.corrido = r2(grupo.corrido + (esDeudor ? parte : -parte));
        grupo.movimientos.push({
          numeroRegistro: asiento.numeroAsiento,
          fechaOperacion: asiento.fechaAsiento,
          medioPago: mov?.medioPago?.codigo || "",
          descripcion: linea.glosa || mov?.descripcion || asiento.glosa || "",
          razonSocial: mov?.entidadComercial?.razonSocial || linea.entidadComercial?.razonSocial || contraria?.entidadComercial?.razonSocial || "",
          tipoDocumento: conDocumento?.tipoDocumentoOrigen?.codigo || "",
          numeroDocumento: conDocumento?.numeroDocumentoOrigen || mov?.numeroOperacionPagoBanco || "",
          fechaDocumento: conDocumento?.fechaDocumentoOrigen || mov?.fechaOperacionPagoBanco || null,
          moneda: grupo.moneda,
          cuentaAsociadaCodigo: contraria?.planCuenta?.codigoCuenta || "",
          cuentaAsociadaNombre: contraria?.planCuenta?.nombreCuenta || "",
          deudor: esDeudor ? parte : 0,
          acreedor: esDeudor ? 0 : parte,
          saldo: grupo.corrido,
        });
      }
    }

    const cuentas = [...grupos.values()]
      .map((g) => ({
        codigo: g.codigo,
        nombre: g.nombre,
        banco: g.banco,
        numeroCuenta: g.numeroCuenta,
        descripcionCuenta: g.descripcionCuenta,
        moneda: g.moneda || "MN",
        saldoAnterior: g.saldoAnterior,
        movimientos: g.movimientos,
        totalDeudor: r2(g.movimientos.reduce((a, m) => a + m.deudor, 0)),
        totalAcreedor: r2(g.movimientos.reduce((a, m) => a + m.acreedor, 0)),
        saldoFinal: g.corrido,
      }))
      .filter((c) => c.movimientos.length > 0 || c.saldoAnterior !== 0)
      .sort((a, b) => String(a.codigo).localeCompare(String(b.codigo)) || String(a.numeroCuenta).localeCompare(String(b.numeroCuenta)));

    return {
      empresa,
      periodo: textoPeriodo(desde, hasta),
      fechaDesde: desde,
      fechaHasta: hasta,
      formato,
      titulo: config.titulo,
      codigoLibro: config.codigo,
      libro: esGerencial ? "GERENCIAL" : "FISCAL",
      expresadoEn: "SOLES",
      // El libro es oficial solo con asientos aprobados; con pendientes es un borrador para uso interno
      oficial: !incluirPendientes,
      borrador: incluirPendientes,
      pendientesIncluidos: asientosPendientesIncluidos.size,
      pendientesExcluidos,
      cuentas,
    };
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof ValidationError) throw err;
    if (err.code && String(err.code).startsWith("P")) throw new DatabaseError("Error de base de datos al generar el Libro de Caja y Bancos", err.message);
    throw err;
  }
}

export default { generar };
