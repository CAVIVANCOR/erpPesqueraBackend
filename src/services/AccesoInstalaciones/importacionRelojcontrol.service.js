import prisma from '../../config/prismaClient.js';
import { ValidationError, DatabaseError } from '../../utils/errors.js';

/**
 * Importación de marcaciones de asistencia desde Relojcontrol.com hacia el control de acceso a instalaciones
 * (AccesoInstalacion + AccesoInstalacionDetalle). Una jornada de un trabajador = un acceso con sus movimientos.
 *
 * Reglas de la API (manual "API REST - Envío de marcaciones"):
 *  - POST {URL_CONSULTA} con { apiKey, inicio, termino, identificador } (identificador null = todos los empleados).
 *  - Rango máximo de 31 días y una sola consulta cada 30 segundos (si no: codigoRespuesta -7).
 *  - El campo `tipo` del reloj NO es confiable (en la práctica la primera marca del día llega muchas veces como "salida"),
 *    por eso cada marca se interpreta por su ORDEN dentro del día y nunca por su `tipo`.
 *
 * Garantías de la importación (se puede ejecutar las veces que se quiera):
 *  - NUNCA duplica: una marca ya traída (mismo trabajador e instante, o con su clave [RC:segundos] en las observaciones del movimiento)
 *    no se vuelve a importar, y un día que ya tiene un acceso no se vuelve a crear.
 *  - NUNCA modifica ni borra: lo corregido por RRHH en el control de acceso se conserva. Si el reloj trae marcas nuevas de un día ya
 *    importado, solo se informan para que RRHH las revise; no se tocan los accesos existentes.
 *  - Solo importa días ya terminados (anteriores a hoy): el día en curso aún no tiene todas sus marcas y fijaría una salida prematura.
 *  - Dos importaciones simultáneas se serializan con un bloqueo de base de datos para que no creen la misma jornada dos veces.
 */

const URL_CONSULTA = 'https://app.relojcontrol.com/api/consultaMarcaciones/consulta';
const MAX_DIAS_RANGO = 31;
// La API admite una consulta cada 30 s; el margen evita el código -7 cuando hay varias ApiKey distintas.
const ESPERA_ENTRE_CONSULTAS_MS = 31000;
// Perú no tiene horario de verano: las marcas llegan sin zona horaria y se interpretan siempre en UTC-5,
// sin depender de la zona horaria del servidor.
const OFFSET_PERU = '-05:00';
const DESFASE_PERU_MS = 5 * 60 * 60 * 1000;
// Dos marcas del mismo trabajador a menos de este tiempo se consideran una doble pulsación del reloj.
const VENTANA_DOBLE_MARCA_MS = 60 * 1000;
// Número fijo del bloqueo de base de datos que serializa las importaciones y los registros manuales de asistencia (pg_advisory_xact_lock):
// ambos crean jornadas y no deben cruzarse.
export const BLOQUEO_IMPORTACION = 7310262;
// Las observaciones del acceso empiezan con esta marca: identifica lo importado frente a lo registrado a mano en portería.
export const MARCA_IMPORTACION = 'Importado de Relojcontrol';
const AVISO_ABIERTO = ' | REVISAR: falta la marca de salida definitiva';

const MENSAJES_API = {
  '-1': 'Relojcontrol informó un error desconocido.',
  '-2': 'Relojcontrol rechazó el formato de fecha enviado.',
  '-3': 'Relojcontrol informó un error en la consulta.',
  '-4': 'Relojcontrol tuvo un error interno; intente de nuevo más tarde.',
  '-5': 'Relojcontrol no encontró la ApiKey: revísela en la ficha de la empresa.',
  '-6': 'Relojcontrol informó que la fecha está fuera de rango.',
  '-7': 'Relojcontrol permite una consulta cada 30 segundos: espere un momento y vuelva a intentarlo.',
};

const dormir = (ms) => new Promise((resolver) => setTimeout(resolver, ms));

// Fecha (yyyy-MM-dd) en hora de Perú a partir de un instante.
const diaPeru = (instante) => new Date(instante.getTime() - DESFASE_PERU_MS).toISOString().slice(0, 10);

// Clave que identifica una marca del reloj dentro de las observaciones de su movimiento.
const claveMarca = (instante) => `[RC:${Math.round(instante.getTime() / 1000)}]`;

/**
 * La API documenta dd-MM-yyyy'T'HH:mm:ss pero en la práctica responde yyyy-MM-dd'T'HH:mm:ss: se aceptan ambos.
 * Devuelve el instante real y el día (yyyy-MM-dd) en hora de Perú.
 */
const parsearMarca = (texto) => {
  const t = String(texto || '').trim();
  let iso = null;
  const m = t.match(/^(\d{2})-(\d{2})-(\d{4})T(\d{2}:\d{2}:\d{2})/);
  if (m) iso = `${m[3]}-${m[2]}-${m[1]}T${m[4]}`;
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(t)) iso = t.slice(0, 19);
  if (!iso) return null;
  const instante = new Date(`${iso}${OFFSET_PERU}`);
  return Number.isNaN(instante.getTime()) ? null : { instante, dia: iso.slice(0, 10) };
};

async function consultarRelojcontrol(apiKey, inicio, termino) {
  let respuesta;
  try {
    respuesta = await fetch(URL_CONSULTA, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey, inicio, termino, identificador: null }),
    });
  } catch (err) {
    throw new ValidationError(`No se pudo conectar con Relojcontrol (${err.message}). Verifique la conexión a internet del servidor.`);
  }
  if (!respuesta.ok) throw new ValidationError(`Relojcontrol respondió HTTP ${respuesta.status}. Intente de nuevo más tarde.`);
  const json = await respuesta.json();
  const codigo = json.codigoRespuesta ?? json.respuesta;
  if (codigo !== 0) {
    throw new ValidationError(MENSAJES_API[String(codigo)] || `Relojcontrol devolvió el código ${codigo}${json.descripcion ? ` (${json.descripcion})` : ''}.`);
  }
  return Array.isArray(json.marcaciones) ? json.marcaciones : [];
}

const buscarPorNombre = async (modelo, nombre, etiqueta) => {
  const fila = await modelo.findFirst({ where: { nombre: { equals: nombre, mode: 'insensitive' }, activo: true } });
  if (!fila) throw new ValidationError(`Falta el catálogo "${etiqueta}" llamado "${nombre}" (activo). Créelo antes de importar marcaciones.`);
  return fila;
};

/**
 * Movimientos de una jornada según el número de marcas, en orden cronológico:
 * ingreso inicial; luego alternan salida temporal / ingreso temporal; si el total es par la última es la salida definitiva.
 * Con un total impar la jornada queda abierta (sin salida definitiva) y se marca para revisión de RRHH: no se inventa ninguna hora.
 */
const nombreMovimiento = (indice, total) => {
  if (indice === 0) return 'INGRESO INICIAL';
  if (total % 2 === 0 && indice === total - 1) return 'SALIDA DEFINITIVA';
  return indice % 2 === 1 ? 'SALIDA TEMPORAL' : 'INGRESO TEMPORAL';
};

/**
 * Importa (o simula) las marcaciones del rango y las convierte en accesos del personal.
 * @param {{desde: string|Date, hasta: string|Date, simular?: boolean}} params
 */
const importar = async ({ desde, hasta, simular = false }) => {
  try {
    const fDesde = new Date(desde);
    const fHasta = new Date(hasta);
    if (Number.isNaN(fDesde.getTime()) || Number.isNaN(fHasta.getTime())) throw new ValidationError('Indique las fechas desde y hasta de las marcaciones a importar.');
    const diaDesde = diaPeru(fDesde);
    const diaHasta = diaPeru(fHasta);
    if (diaHasta < diaDesde) throw new ValidationError('La fecha hasta no puede ser anterior a la fecha desde.');
    const dias = Math.round((new Date(`${diaHasta}T00:00:00Z`) - new Date(`${diaDesde}T00:00:00Z`)) / 86400000) + 1;
    if (dias > MAX_DIAS_RANGO) throw new ValidationError(`Relojcontrol permite consultar hasta ${MAX_DIAS_RANGO} días por vez; el rango elegido tiene ${dias}. Importe por partes.`);
    const hoy = diaPeru(new Date());

    // Las empresas del grupo pueden compartir la misma ApiKey (misma cuenta de Relojcontrol): se consulta una vez por clave distinta.
    const empresas = await prisma.empresa.findMany({ where: { relojcontrolActivo: true }, select: { id: true, razonSocial: true, relojcontrolApiKey: true } });
    const claves = [...new Set(empresas.map((e) => String(e.relojcontrolApiKey || '').trim()).filter(Boolean))];
    if (claves.length === 0) throw new ValidationError('Ninguna empresa tiene activo Relojcontrol con su ApiKey. Actívelo y cargue la ApiKey en la ficha de la empresa.');

    const inicio = `${diaDesde}T00:00:00`;
    const termino = `${diaHasta}T23:59:59`;
    const recibidas = [];
    for (let i = 0; i < claves.length; i++) {
      if (i > 0) await dormir(ESPERA_ENTRE_CONSULTAS_MS);
      recibidas.push(...(await consultarRelojcontrol(claves[i], inicio, termino)));
    }

    const tipoPersona = await buscarPorNombre(prisma.tipoPersona, 'EMPLEADO', 'Tipo de persona');
    const tipoAcceso = await buscarPorNombre(prisma.tipoAccesoInstalacion, 'INGRESO', 'Tipo de acceso');
    const tiposMovimiento = {};
    for (const nombre of ['INGRESO INICIAL', 'SALIDA TEMPORAL', 'INGRESO TEMPORAL', 'SALIDA DEFINITIVA']) {
      tiposMovimiento[nombre] = (await buscarPorNombre(prisma.tipoMovimientoAcceso, nombre, 'Tipo de movimiento de acceso')).id;
    }

    // Se agrupa por trabajador (DNI) y día; las marcas de una misma persona se ordenan por hora y se descartan las dobles pulsaciones.
    const grupos = new Map();
    const nombresReloj = new Map();
    let marcasValidas = 0;
    for (const marca of recibidas) {
      const parseada = parsearMarca(marca.fechaHora);
      const dni = String(marca.rut || marca.codigoFicha || '').trim();
      if (!parseada || !dni) continue;
      nombresReloj.set(dni, `${marca.nombres || ''} ${marca.apellidos || ''}`.trim());
      const clave = `${dni}|${parseada.dia}`;
      if (!grupos.has(clave)) grupos.set(clave, { dni, dia: parseada.dia, marcas: [] });
      grupos.get(clave).marcas.push({ instante: parseada.instante, reloj: marca.numeroReloj });
      marcasValidas++;
    }
    grupos.forEach((g) => {
      g.marcas.sort((a, b) => a.instante - b.instante);
      g.marcas = g.marcas.filter((m, i) => i === 0 || m.instante - g.marcas[i - 1].instante > VENTANA_DOBLE_MARCA_MS);
    });

    // Solo se consideran las fichas con "Marca asistencia" activo: quien no marca no entra en la importación aunque el reloj lo registre.
    const personal = await prisma.personal.findMany({
      where: { marcaAsistencia: true },
      select: { id: true, nombres: true, apellidos: true, numeroDocumento: true, tipoDocumentoId: true, empresaId: true, sedeEmpresaId: true, cesado: true },
    });
    const personalPorDni = new Map();
    personal.forEach((p) => {
      const dni = String(p.numeroDocumento || '').trim();
      if (dni) personalPorDni.set(dni, [...(personalPorDni.get(dni) || []), p]);
    });
    // Para explicar por qué un DNI del reloj no se importa: ficha que no marca asistencia frente a ficha inexistente.
    const dnisQueNoMarcan = new Set(
      (await prisma.personal.findMany({ where: { marcaAsistencia: false }, select: { numeroDocumento: true } }))
        .map((p) => String(p.numeroDocumento || '').trim())
        .filter(Boolean),
    );

    // Las fichas que no marcan asistencia nunca llegan a `personalPorDni`: se cuentan como "sin ficha" con su motivo.
    const resultado = {
      simulacion: simular, desde: diaDesde, hasta: diaHasta, marcasRecibidas: recibidas.length, marcasUsadas: marcasValidas,
      trabajadoresReloj: new Set([...grupos.values()].map((g) => g.dni)).size,
      accesosCreados: 0, yaImportadas: 0, jornadasEnCurso: 0, completos: 0, abiertos: 0,
      detalleAbiertos: [], conMarcasNuevas: [], sinFicha: [], sinSede: [], conRegistroManual: [], dniRepetidos: [],
    };
    const sinFichaVistos = new Map();

    const procesarGrupo = async (db, grupo) => {
      if (grupo.dia >= hoy) {
        resultado.jornadasEnCurso++;
        return;
      }
      const fichas = personalPorDni.get(grupo.dni);
      if (!fichas) {
        const previo = sinFichaVistos.get(grupo.dni) || {
          dni: grupo.dni,
          nombre: nombresReloj.get(grupo.dni) || '',
          marcas: 0,
          motivo: dnisQueNoMarcan.has(grupo.dni) ? 'Su ficha tiene "Marca asistencia" desactivado' : 'No existe ficha en Personal',
        };
        previo.marcas += grupo.marcas.length;
        sinFichaVistos.set(grupo.dni, previo);
        return;
      }
      // Si hubiera más de una ficha que marca asistencia con el mismo DNI, se prefiere la no cesada y se avisa para unificarlas.
      const ficha = fichas.find((p) => !p.cesado) || fichas[0];
      if (fichas.length > 1 && !resultado.dniRepetidos.some((d) => d.dni === grupo.dni)) {
        resultado.dniRepetidos.push({ dni: grupo.dni, nombre: nombresReloj.get(grupo.dni) || '', fichas: fichas.length });
      }
      const nombre = `${ficha.nombres || ''} ${ficha.apellidos || ''}`.trim();

      const inicioDia = new Date(`${grupo.dia}T00:00:00${OFFSET_PERU}`);
      const finDia = new Date(inicioDia.getTime() + 86400000);
      const existentes = await db.accesoInstalacion.findMany({
        where: { personalIngresoId: ficha.id, fechaHora: { gte: inicioDia, lt: finDia } },
        select: { id: true, observaciones: true, detalles: { select: { fechaHora: true, observaciones: true } } },
      });

      if (existentes.length > 0) {
        // Ese día ya hay un acceso (importado antes, corregido por RRHH o registrado a mano): no se crea otro ni se modifica.
        const instantes = new Set();
        const claves = new Set();
        existentes.forEach((a) => a.detalles.forEach((d) => {
          instantes.add(d.fechaHora.getTime());
          const c = String(d.observaciones || '').match(/\[RC:\d+\]/);
          if (c) claves.add(c[0]);
        }));
        const faltantes = grupo.marcas.filter((m) => !instantes.has(m.instante.getTime()) && !claves.has(claveMarca(m.instante)));
        if (faltantes.length === 0) {
          resultado.yaImportadas++;
        } else if (existentes.every((a) => String(a.observaciones || '').toUpperCase().startsWith(MARCA_IMPORTACION.toUpperCase()))) {
          // El formulario de accesos guarda las observaciones en mayúsculas: la marca se compara sin distinguir mayúsculas.
          resultado.conMarcasNuevas.push({ dni: grupo.dni, nombre, dia: grupo.dia, nuevas: faltantes.length, marcas: faltantes.map((m) => m.instante.toISOString()) });
        } else {
          resultado.conRegistroManual.push({ dni: grupo.dni, nombre, dia: grupo.dia });
        }
        return;
      }

      if (!ficha.sedeEmpresaId) {
        if (!resultado.sinSede.some((s) => s.dni === grupo.dni)) resultado.sinSede.push({ dni: grupo.dni, nombre });
        return;
      }

      const total = grupo.marcas.length;
      const cerrado = total % 2 === 0 && total >= 2;
      if (!cerrado) {
        resultado.abiertos++;
        resultado.detalleAbiertos.push({ dni: grupo.dni, nombre, dia: grupo.dia, marcas: total, ultimaMarca: grupo.marcas[total - 1].instante.toISOString() });
      } else resultado.completos++;
      resultado.accesosCreados++;
      if (simular) return;

      await db.accesoInstalacion.create({
        data: {
          sedeId: ficha.sedeEmpresaId,
          empresaId: ficha.empresaId,
          tipoAccesoId: tipoAcceso.id,
          tipoPersonaId: tipoPersona.id,
          fechaHora: grupo.marcas[0].instante,
          nombrePersona: nombre,
          tipoDocIdentidadId: ficha.tipoDocumentoId,
          numeroDocumento: grupo.dni,
          personalIngresoId: ficha.id,
          fechaHoraSalidaDefinitiva: cerrado ? grupo.marcas[total - 1].instante : null,
          accesoSellado: cerrado,
          observaciones: `${MARCA_IMPORTACION}${cerrado ? '' : AVISO_ABIERTO}`,
          detalles: {
            create: grupo.marcas.map((m, i) => ({
              fechaHora: m.instante,
              tipoMovimientoId: tiposMovimiento[nombreMovimiento(i, total)],
              observaciones: `Marca Relojcontrol${m.reloj !== undefined && m.reloj !== null ? ` (reloj ${m.reloj})` : ''} ${claveMarca(m.instante)}`,
            })),
          },
        },
      });
    };

    const listaGrupos = [...grupos.values()].sort((a, b) => a.dia.localeCompare(b.dia) || a.dni.localeCompare(b.dni));
    if (simular) {
      for (const g of listaGrupos) await procesarGrupo(prisma, g);
    } else {
      // Todo o nada. El bloqueo hace que otra importación simultánea espere y vea lo ya creado, así nunca se duplica una jornada.
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BLOQUEO_IMPORTACION})`;
        for (const g of listaGrupos) await procesarGrupo(tx, g);
      }, { timeout: 120000, maxWait: 60000 });
    }
    resultado.sinFicha = [...sinFichaVistos.values()];
    return resultado;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    if (err.code && String(err.code).startsWith('P')) throw new DatabaseError('Error de base de datos al importar las marcaciones', err.message);
    throw err;
  }
};

export default { importar };
