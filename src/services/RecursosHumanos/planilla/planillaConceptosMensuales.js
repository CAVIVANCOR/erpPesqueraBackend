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
 * Cuentas por pagar (Haber) de los ingresos de la boleta que están afectos a AFP/ONP, con su peso en céntimos. Un ajuste negativo resta de su cuenta
 * y una cuenta que queda en cero o negativo no recibe retención. Es la base para repartir la retención de pensión.
 */
const pasivosAfectosAPension = (trabajador) => {
  const porCuenta = new Map();
  for (const fila of trabajador.conceptos) {
    if (fila.naturaleza !== 'INGRESO' || !fila.conceptoPlanilla?.afectaAfpOnp || esConceptoInformativo(fila.conceptoPlanilla)) continue;
    const resuelto = resolverCuentasFila(trabajador, fila);
    if (resuelto.faltante) continue;
    porCuenta.set(resuelto.haber, (porCuenta.get(resuelto.haber) || 0) + Math.round(Number(fila.monto) * 100));
  }
  return [...porCuenta.entries()].filter(([, peso]) => peso > 0).map(([cuentaId, peso]) => ({ cuentaId, peso }));
};

/** Reparte céntimos enteros en proporción a los pesos; el resto del redondeo va a la cuenta de mayor peso para que la suma sea exacta. */
const repartirProporcional = (centimos, pesos) => {
  const total = pesos.reduce((s, p) => s + p.peso, 0);
  const partes = pesos.map((p) => ({ cuentaId: p.cuentaId, peso: p.peso, centimos: Math.floor((centimos * p.peso) / total) }));
  const resto = centimos - partes.reduce((s, p) => s + p.centimos, 0);
  partes.sort((a, b) => b.peso - a.peso)[0].centimos += resto;
  return partes.map(({ cuentaId, centimos: c }) => ({ cuentaId, centimos: c }));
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
      // Retención de pensión (AFP/ONP): el Debe NO va todo a la cuenta configurada del concepto (sueldos por pagar). Se reparte entre las cuentas por
      // pagar de los ingresos afectos que la generan (criterio de la contadora): la AFP/ONP de las vacaciones reduce 411501 y la de los sueldos, 411101.
      // El total del asiento y el neto del trabajador no cambian; solo la cuenta del pasivo contra la que se descuenta.
      const esRetencionPension = Boolean(fila.conceptoPlanilla.esDescuento) && String(fila.conceptoPlanilla.claveMotor || '').startsWith('PENSION_');
      const pasivosDeIngresos = esRetencionPension ? pasivosAfectosAPension(trabajador) : [];
      const repartoDebe = pasivosDeIngresos.length > 0 ? repartirProporcional(centimos, pasivosDeIngresos) : [{ cuentaId: resuelto.debe, centimos }];
      netoPorCuenta.set(resuelto.haber, (netoPorCuenta.get(resuelto.haber) || 0) - centimos);
      const nombreTrabajador = `${trabajador.personal?.apellidos || ''} ${trabajador.personal?.nombres || ''}`.trim();
      for (const parte of repartoDebe) {
        netoPorCuenta.set(parte.cuentaId, (netoPorCuenta.get(parte.cuentaId) || 0) + parte.centimos);
        origenes.push({ personalId: Number(trabajador.personalId), trabajador: nombreTrabajador, cuentaId: parte.cuentaId, centimos: parte.centimos, conceptoCodigo: fila.conceptoPlanilla.codigo });
      }
      origenes.push({ personalId: Number(trabajador.personalId), trabajador: nombreTrabajador, cuentaId: resuelto.haber, centimos: -centimos, conceptoCodigo: fila.conceptoPlanilla.codigo });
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
      // Centro de costo del trabajador (ficha de Personal): su cuenta es el Debe del asiento de destino del cierre mensual
      centroCosto: { select: { id: true, Codigo: true, Nombre: true, cuentaContableId: true } },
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
          esDescuento: true, esAporteEmpleador: true, esProvision: true, afectaAfpOnp: true, cuentas: true,
          cuentaParaGratificacion: true, cuentaParaCts: true, cuentaParaVacaciones: true,
        },
      },
    },
  },
};
