import prisma from "../../config/prismaClient.js";
import { NotFoundError, ValidationError, ConflictError, DatabaseError } from "../../utils/errors.js";
import { TIPO_LIBRO } from "../../utils/tiposLibroContable.js";
import { ESTADO_ASIENTO_CONTABLE } from "../../utils/estados.constants.js";
import { SUBMODULO_ORIGEN } from "../../utils/submodulos.constants.js";
import { MONEDA_SOLES_ID } from "../../utils/letrasCambio.constants.js";
import { num, r2, obtenerCuentas, exigirCentroCosto, obtenerPeriodoAbierto, crearAsientoLetra } from "./letraCambioBase.service.js";

/**
 * ═══════════════════════════════════════════════════════════
 * SERVICIO: PROVISIÓN DEL INTERÉS DEL FACTORING DE INTERÉS DIFERIDO (Continental)
 * ═══════════════════════════════════════════════════════════
 *
 * El banco deposita el bruto y carga el interés días después. Para que el gasto caiga en el mes al que corresponde, a fin de mes se PROVISIONA el interés
 * (monto ingresado por el usuario: solo se conoce aproximado):
 *     PROVISIÓN (sin caja):  DEBE 673111 intereses  ·  HABER cuenta de pasivo elegida (por defecto la del factoring, 454911 / 454912)
 *     CARGO DEL BANCO ("Solo interés" en el pago de cuotas): DEBE la provisión vigente + DEBE 673111 por la diferencia / HABER banco
 *
 * No hay tabla propia: cada provisión es un asiento ligado al préstamo cuya línea del pasivo lleva el documento origen "PROV-INT-<préstamo>". El saldo
 * provisionado de un préstamo es lo acreditado menos lo debitado en esas líneas; el cargo del banco lo consume al debitar la misma cuenta con el mismo
 * documento. Así la reversión del cargo (por operación) devuelve la provisión sola, y una provisión solo se anula si no fue consumida.
 */

const GLOSA_PROVISION = "PROVISION DE INTERESES DE FACTORING";
const CUENTA_GASTO_INTERESES = "673111";
// Pasivo por defecto: la deuda del factoring (el interés provisionado es parte de lo que se le debe al banco)
const CUENTA_PASIVO_FACTORING = { [MONEDA_SOLES_ID]: "454911", 2: "454912" };

export const claveProvision = (prestamo) => `PROV-INT-${prestamo.numeroPrestamo}`;

const aCent = (v) => BigInt(Math.round(num(v) * 100));

/** Saldo provisionado y no consumido de un préstamo (en céntimos de la moneda del préstamo) y la cuenta de pasivo donde está. */
export async function saldoProvision(db, prestamo) {
  const extranjera = Number(prestamo.monedaId) !== MONEDA_SOLES_ID;
  const lineas = await db.detalleAsientoContable.findMany({
    where: { numeroDocumentoOrigen: claveProvision(prestamo), asientoContable: { empresaId: prestamo.empresaId } },
    select: { planCuentaId: true, debe: true, haber: true, debeMonedaExtranjera: true, haberMonedaExtranjera: true },
  });
  const porCuenta = new Map();
  for (const l of lineas) {
    const clave = String(l.planCuentaId);
    const debe = extranjera ? l.debeMonedaExtranjera : l.debe;
    const haber = extranjera ? l.haberMonedaExtranjera : l.haber;
    porCuenta.set(clave, (porCuenta.get(clave) || 0n) + aCent(haber) - aCent(debe));
  }
  let mejor = null;
  for (const [cuentaId, saldoCent] of porCuenta) {
    if (saldoCent > 0n && (!mejor || saldoCent > mejor.saldoCent)) mejor = { cuentaId: BigInt(cuentaId), saldoCent };
  }
  return mejor;
}

const esFactoringDiferidoDeVentas = (prestamo) =>
  Boolean(prestamo.tipoPrestamo?.esFactoring) && !prestamo.tipoPrestamo?.esFactoringCompras && prestamo.interesDescontado === false;

/**
 * Registra la provisión del interés de un préstamo de factoring de interés diferido.
 * @param {{prestamoId:number, fecha:string|Date, monto:number, cuentaPasivoId?:number, tipoCambio?:number, glosa?:string, usuarioId?:number}} datos
 */
export async function registrarProvision(datos) {
  try {
    if (!datos.prestamoId) throw new ValidationError("Seleccione el préstamo cuyo interés se provisiona.");
    if (!datos.fecha) throw new ValidationError("Indique la fecha de la provisión (normalmente el último día del mes).");
    const monto = r2(datos.monto);
    if (!(monto > 0)) throw new ValidationError("El monto del interés a provisionar debe ser mayor a cero.");

    return await prisma.$transaction(async (tx) => {
      const prestamo = await tx.prestamoBancario.findUnique({
        where: { id: BigInt(datos.prestamoId) },
        include: { banco: { select: { nombre: true, enlaceEntidadComercialId: true } }, moneda: { select: { id: true, simbolo: true } }, tipoPrestamo: { select: { esFactoring: true, esFactoringCompras: true } } },
      });
      if (!prestamo) throw new NotFoundError("El préstamo indicado no existe.");
      if (!esFactoringDiferidoDeVentas(prestamo)) {
        throw new ValidationError(`El préstamo ${prestamo.numeroPrestamo} no es un factoring de interés diferido: solo ese caso se provisiona (el interés descontado ya se contabiliza al desembolsar).`);
      }
      const fecha = new Date(datos.fecha);
      const periodo = await obtenerPeriodoAbierto(tx, prestamo.empresaId, fecha, "la empresa del préstamo");
      const extranjera = Number(prestamo.monedaId) !== MONEDA_SOLES_ID;
      const tc = extranjera ? num(datos.tipoCambio) : 1;
      if (extranjera && !(tc > 0)) throw new ValidationError("El préstamo es en moneda extranjera: ingrese el tipo de cambio (venta) de la fecha de la provisión.");
      const aSoles = (importe) => (extranjera ? r2(importe * tc) : r2(importe));

      const cuentaGasto = (await obtenerCuentas(tx, [CUENTA_GASTO_INTERESES]))(CUENTA_GASTO_INTERESES);
      let cuentaPasivo;
      if (datos.cuentaPasivoId) {
        cuentaPasivo = await tx.planCuentasContable.findUnique({ where: { id: BigInt(datos.cuentaPasivoId) } });
        if (!cuentaPasivo || !cuentaPasivo.activo) throw new ValidationError("La cuenta de pasivo elegida para la provisión no existe o está inactiva.");
      } else {
        const codigo = CUENTA_PASIVO_FACTORING[Number(prestamo.monedaId)];
        if (!codigo) throw new ValidationError("No hay una cuenta de pasivo por defecto para la moneda del préstamo: elija la cuenta de la provisión.");
        cuentaPasivo = (await obtenerCuentas(tx, [codigo]))(codigo);
      }
      const submodulo = await tx.submoduloSistema.findUnique({ where: { id: SUBMODULO_ORIGEN.PRESTAMO_BANCARIO } });
      if (!submodulo) throw new ValidationError("No se encontró el submódulo de Préstamos Bancarios para registrar la provisión.");

      const glosa = (datos.glosa && String(datos.glosa).trim()) || `${GLOSA_PROVISION} ${prestamo.banco?.nombre || ""} - PRESTAMO ${prestamo.numeroPrestamo} AL ${fecha.toLocaleDateString("es-PE")}`;
      const entidadBanco = prestamo.banco?.enlaceEntidadComercialId || null;
      const asiento = await crearAsientoLetra(tx, {
        empresaId: prestamo.empresaId,
        periodo,
        fecha,
        glosa,
        tipoLibroId: TIPO_LIBRO.DIARIO,
        submodulo,
        procesoOrigenId: prestamo.id,
        monedaId: prestamo.monedaId,
        tipoCambio: tc,
        totalCabecera: monto,
        usuarioId: datos.usuarioId,
        lineas: [
          { planCuentaId: cuentaGasto.id, debe: aSoles(monto), haber: 0, debeME: extranjera ? monto : null, entidadComercialId: entidadBanco, centroCostoId: exigirCentroCosto(cuentaGasto) },
          {
            planCuentaId: cuentaPasivo.id,
            debe: 0,
            haber: aSoles(monto),
            haberME: extranjera ? monto : null,
            entidadComercialId: entidadBanco,
            numeroDocumentoOrigen: claveProvision(prestamo),
            fechaDocumentoOrigen: fecha,
          },
        ],
      });
      await tx.prestamoBancario.update({ where: { id: prestamo.id }, data: { asientosContables: { connect: { id: asiento.id } } } });
      return {
        asiento: { id: asiento.id, numeroAsiento: asiento.numeroAsiento },
        prestamo: { id: prestamo.id, numeroPrestamo: prestamo.numeroPrestamo },
        monto,
        cuentaPasivo: cuentaPasivo.codigoCuenta,
        saldoProvisionado: Number((await saldoProvision(tx, prestamo))?.saldoCent || 0n) / 100,
      };
    }, { timeout: 30000 });
  } catch (err) {
    if (err instanceof ValidationError || err instanceof NotFoundError || err instanceof ConflictError) throw err;
    if (err.code && String(err.code).startsWith("P")) throw new DatabaseError("Error al registrar la provisión del interés del factoring", err.message);
    throw err;
  }
}

/** Provisiones de un préstamo con su asiento y lo que queda sin consumir. */
export async function listarProvisiones(prestamoId) {
  const prestamo = await prisma.prestamoBancario.findUnique({ where: { id: BigInt(prestamoId) }, select: { id: true, numeroPrestamo: true, empresaId: true, monedaId: true, moneda: { select: { simbolo: true } } } });
  if (!prestamo) throw new NotFoundError("El préstamo indicado no existe.");
  const extranjera = Number(prestamo.monedaId) !== MONEDA_SOLES_ID;
  const lineas = await prisma.detalleAsientoContable.findMany({
    where: { numeroDocumentoOrigen: claveProvision(prestamo), asientoContable: { empresaId: prestamo.empresaId } },
    include: { asientoContable: { select: { id: true, numeroAsiento: true, fechaAsiento: true, glosa: true, estado: { select: { descripcion: true } } } }, planCuenta: { select: { codigoCuenta: true } } },
    orderBy: { id: "asc" },
  });
  const provisiones = lineas
    .filter((l) => num(extranjera ? l.haberMonedaExtranjera : l.haber) > 0)
    .map((l) => ({
      asientoId: l.asientoContable.id,
      numeroAsiento: l.asientoContable.numeroAsiento,
      fecha: l.asientoContable.fechaAsiento,
      estado: l.asientoContable.estado?.descripcion,
      cuenta: l.planCuenta.codigoCuenta,
      monto: num(extranjera ? l.haberMonedaExtranjera : l.haber),
    }));
  const saldo = await saldoProvision(prisma, prestamo);
  return { prestamo: { id: prestamo.id, numeroPrestamo: prestamo.numeroPrestamo, simbolo: prestamo.moneda?.simbolo }, provisiones, saldo: Number(saldo?.saldoCent || 0n) / 100 };
}

/** Anula una provisión: solo si su asiento sigue PENDIENTE, el período está abierto y ningún cargo del banco la consumió. */
export async function anularProvision({ asientoId }) {
  try {
    return await prisma.$transaction(async (tx) => {
      const asiento = await tx.asientoContable.findUnique({
        where: { id: BigInt(asientoId) },
        include: { detalles: true, prestamos: { select: { id: true, numeroPrestamo: true, empresaId: true, monedaId: true } }, periodoContable: { select: { estadoId: true, nombrePeriodo: true } } },
      });
      if (!asiento || !String(asiento.glosa).startsWith(GLOSA_PROVISION)) throw new NotFoundError("El asiento indicado no es una provisión de intereses de factoring.");
      const prestamo = asiento.prestamos[0];
      if (!prestamo) throw new ValidationError("La provisión no está ligada a ningún préstamo.");
      if (Number(asiento.estadoId) !== Number(ESTADO_ASIENTO_CONTABLE.PENDIENTE)) {
        throw new ConflictError(`No se puede anular: el asiento ${asiento.numeroAsiento} ya no está PENDIENTE. Anúlelo primero en Contabilidad.`);
      }
      const extranjera = Number(prestamo.monedaId) !== MONEDA_SOLES_ID;
      const linea = asiento.detalles.find((d) => d.numeroDocumentoOrigen === claveProvision(prestamo));
      const monto = linea ? num(extranjera ? linea.haberMonedaExtranjera : linea.haber) : 0;
      const saldo = await saldoProvision(tx, prestamo);
      if (!saldo || saldo.saldoCent < aCent(monto)) {
        throw new ConflictError(`No se puede anular la provisión ${asiento.numeroAsiento}: un cargo de interés del banco ya la consumió. Revierta primero ese cargo en Revertir Operación.`);
      }
      await tx.detalleAsientoContable.deleteMany({ where: { asientoContableId: asiento.id } });
      await tx.asientoContable.delete({ where: { id: asiento.id } });
      return { anulada: true, numeroAsiento: asiento.numeroAsiento, monto };
    }, { timeout: 30000 });
  } catch (err) {
    if (err instanceof ValidationError || err instanceof NotFoundError || err instanceof ConflictError) throw err;
    if (err.code && String(err.code).startsWith("P")) throw new DatabaseError("Error al anular la provisión del interés del factoring", err.message);
    throw err;
  }
}

export default { registrarProvision, listarProvisiones, anularProvision, saldoProvision, claveProvision };
