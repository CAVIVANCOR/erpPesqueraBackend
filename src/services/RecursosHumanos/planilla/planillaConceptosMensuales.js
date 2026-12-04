/**
 * Reglas contables compartidas entre la aprobación de gerencia de cada PERIODICIDAD de planilla y el CIERRE MENSUAL.
 *
 * Decisión del propietario (la contadora lo valida):
 *  - POR PERIODICIDAD (cada quincena o mes pagado): se contabiliza la remuneración (gasto contra remuneraciones por pagar) y se genera
 *    la deuda con el personal por el NETO que se le paga al trabajador.
 *  - AL MES (consolidando todas las planillas cuya fecha fin cae en el mes, igual que PLAME y AFPnet): AFP/ONP y renta de 5ta
 *    retenidas al trabajador, aportes del empleador (EsSalud) y provisiones (CTS, gratificación, vacaciones). Nada de esto se
 *    contabiliza antes del cierre mensual.
 *
 * Este archivo es la ÚNICA fuente de esa clasificación y de la resolución de cuentas, para que ambos procesos usen exactamente
 * la misma regla y no puedan diverger.
 */

/**
 * Un concepto es MENSUAL (se contabiliza en el cierre del mes) si es una retención de pensión (AFP/ONP), la renta de 5ta,
 * un aporte del empleador o una provisión. Todo lo demás (ingresos y descuentos propios del trabajador) es por periodicidad.
 *
 * @param {{esDescuento?: boolean, esAporteEmpleador?: boolean, esProvision?: boolean, claveMotor?: string|null}} concepto
 */
export const esConceptoMensual = (concepto) => {
  if (!concepto) return false;
  if (concepto.esAporteEmpleador || concepto.esProvision) return true;
  const motor = concepto.claveMotor || '';
  return Boolean(concepto.esDescuento) && (motor.startsWith('PENSION_') || motor === 'RENTA_5TA');
};

/**
 * Retención mensual descontada al trabajador (AFP/ONP, 5ta): reduce lo que se le paga en la periodicidad, aunque su
 * contabilización espere al cierre del mes. Los aportes del empleador y las provisiones NO se descuentan al trabajador.
 */
export const esRetencionAlTrabajador = (concepto) => esConceptoMensual(concepto) && !concepto.esAporteEmpleador && !concepto.esProvision;

/**
 * Un aporte del empleador SIN cuentas contables es un concepto meramente informativo (ej. SCTR: el empleador ya pagó el seguro
 * del trabajador; no es una deuda ni se contabiliza desde planilla). Se muestra en la boleta pero no genera asiento ni deuda.
 */
export const esConceptoInformativo = (concepto) => Boolean(concepto?.esAporteEmpleador) && (concepto.cuentas?.length ?? 0) === 0;

/**
 * Cuentas Debe/Haber de una fila (concepto de un trabajador) según su categoría (empleado, obrero o pescador).
 * Los conceptos de pensión acreditan la cuenta de SU entidad (417101, 403201...), que depende del trabajador y su categoría.
 *
 * @returns {{debe: number, haber: number} | {faltante: string}}
 */
export const resolverCuentasFila = (trabajador, fila) => {
  const concepto = fila.conceptoPlanilla;
  const categoria = trabajador.esPescador ? 'pescador' : trabajador.esObrero ? 'obrero' : 'empleado';
  const cuentas = concepto.cuentas.find(
    (c) => Boolean(c.esPescador) === trabajador.esPescador && Boolean(c.esObrero) === (trabajador.esPescador ? false : trabajador.esObrero),
  );
  const esPension = Boolean(concepto.claveMotor?.startsWith('PENSION_'));
  const entidad = trabajador.personal.entidadPension;
  const cuentaEntidad = esPension ? (trabajador.esObrero || trabajador.esPescador ? entidad?.cuentaPasivoObreroId : entidad?.cuentaPasivoEmpleadoId) : null;
  const cuentaHaber = cuentaEntidad || cuentas?.cuentaPasivoId;
  if (!cuentas?.cuentaGastoId || !cuentaHaber) {
    return {
      faltante:
        esPension && !cuentaEntidad && !cuentas?.cuentaPasivoId
          ? `${concepto.codigo} (${categoria}; la entidad ${entidad?.descripcion || 'de pensión'} no tiene cuenta para esta categoría)`
          : `${concepto.codigo} (${categoria})`,
    };
  }
  return { debe: Number(cuentas.cuentaGastoId), haber: Number(cuentaHaber) };
};

/**
 * Acumula las líneas contables de las filas que cumplan `incluirFila`.
 *  - netoPorCuenta: céntimos por cuenta (Debe positivo, Haber negativo): base del asiento.
 *  - haberTributario: céntimos acreditados por cuenta SOLO por retenciones y aportes (no provisiones): base de las deudas tributarias
 *    del cierre mensual (se cruza con TipoDeudaTributaria.cuentaContableId).
 *  - sinCuentas: conceptos sin cuentas configuradas (se informa al usuario para que los corrija).
 * Se trabaja en céntimos enteros para que el asiento cuadre exactamente.
 */
export const acumularLineas = (trabajadores, incluirFila) => {
  const netoPorCuenta = new Map();
  const haberTributario = new Map();
  const sinCuentas = new Set();
  // origenes: de qué trabajador sale cada céntimo de cada cuenta (Debe positivo, Haber negativo). Solo sirve para que el cierre mensual
  // muestre de dónde salen los totales de las líneas del asiento; no interviene en ningún cálculo contable.
  const origenes = [];
  for (const trabajador of trabajadores) {
    for (const fila of trabajador.conceptos) {
      const centimos = Math.round(Number(fila.monto) * 100);
      if (centimos === 0 || esConceptoInformativo(fila.conceptoPlanilla) || !incluirFila(fila)) continue;
      const resuelto = resolverCuentasFila(trabajador, fila);
      if (resuelto.faltante) {
        sinCuentas.add(resuelto.faltante);
        continue;
      }
      netoPorCuenta.set(resuelto.debe, (netoPorCuenta.get(resuelto.debe) || 0) + centimos);
      netoPorCuenta.set(resuelto.haber, (netoPorCuenta.get(resuelto.haber) || 0) - centimos);
      const nombreTrabajador = `${trabajador.personal?.apellidos || ''} ${trabajador.personal?.nombres || ''}`.trim();
      origenes.push(
        { personalId: Number(trabajador.personalId), trabajador: nombreTrabajador, cuentaId: resuelto.debe, centimos },
        { personalId: Number(trabajador.personalId), trabajador: nombreTrabajador, cuentaId: resuelto.haber, centimos: -centimos },
      );
      // Deuda tributaria solo por retenciones (AFP/ONP, 5ta) y aportes del empleador. Las cuentas por pagar al trabajador (sueldos, vacaciones,
      // movilidad, gratificación, CTS) están en el asiento consolidado, pero NO son tributos: se pagan como deuda con el personal.
      if (!fila.conceptoPlanilla.esProvision && esConceptoMensual(fila.conceptoPlanilla)) {
        haberTributario.set(resuelto.haber, (haberTributario.get(resuelto.haber) || 0) + centimos);
      }
    }
  }
  return { netoPorCuenta, haberTributario, sinCuentas, origenes };
};

/** Selección de datos que necesitan la aprobación por periodicidad y el cierre mensual (misma forma para ambos). */
export const incluirTrabajadoresParaContabilidad = {
  personal: {
    select: {
      id: true, nombres: true, apellidos: true,
      entidadPension: { select: { descripcion: true, cuentaPasivoEmpleadoId: true, cuentaPasivoObreroId: true } },
      // Las provisiones de beneficios no alcanzan a quien se liquida en cada boleta
      tipoContrato: { select: { liquidaBeneficiosEnCadaPago: true } },
    },
  },
  contratoPersonal: { select: { esLocacionServicios: true, liquidaBeneficiosEnBoleta: true } },
  conceptos: {
    include: {
      conceptoPlanilla: {
        select: {
          id: true, codigo: true, claveMotor: true, tipoDeudaId: true, pasivoEsDelTrabajador: true,
          esDescuento: true, esAporteEmpleador: true, esProvision: true, cuentas: true,
          cuentaParaGratificacion: true, cuentaParaCts: true, cuentaParaVacaciones: true,
        },
      },
    },
  },
};
