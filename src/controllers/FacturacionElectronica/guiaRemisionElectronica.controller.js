import guiaRemisionService from '../../services/FacturacionElectronica/guiaRemisionElectronica.service.js';
import toJSONBigInt from '../../utils/toJSONBigInt.js';

const responder = (funcion, estado = 200) => async (req, res, next) => {
  try {
    res.status(estado).json(toJSONBigInt(await funcion(req)));
  } catch (err) {
    next(err);
  }
};

/** Emite la guía de remisión electrónica del movimiento de almacén (envía a SUNAT y consulta el ticket). */
export const generar = responder((req) => guiaRemisionService.generar(Number(req.params.movimientoId)), 201);
/** Consulta el ticket de una guía pendiente. */
export const consultar = responder((req) => guiaRemisionService.consultar(Number(req.params.movimientoId)));
/** Datos de la guía para imprimir el PDF (sin credenciales). */
export const datosPdf = responder((req) => guiaRemisionService.datosParaPdf(Number(req.params.movimientoId)));

/** Descarga el XML firmado (tipo=xml) o el CDR (tipo=cdr) de la guía. */
export async function descargar(req, res, next) {
  try {
    res.download(await guiaRemisionService.rutaArchivo(Number(req.params.movimientoId), req.params.tipo === 'cdr' ? 'cdr' : 'xml'));
  } catch (err) {
    next(err);
  }
}
