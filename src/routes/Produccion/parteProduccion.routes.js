import express from "express";
import * as controller from "../../controllers/Produccion/parteProduccion.controller.js";
import { autenticarJWT } from "../../middlewares/authMiddleware.js";
import { checkPermission } from "../../middlewares/checkPermission.js";

const router = express.Router();

/**
 * Parte de producción de conservas. Submódulo de permisos: 'parte-produccion'.
 * Consultar y armar: ver. Guardar: crear / editar. Procesar y transferir: crear. Revertir y eliminar: eliminar.
 */
// Rutas fijas ANTES de /:id
router.get("/lotes-stock", autenticarJWT, checkPermission("parte-produccion", "ver"), controller.lotesStock);
router.get("/facturas-compra", autenticarJWT, checkPermission("parte-produccion", "ver"), controller.facturasCompra);
router.get("/producto/:id", autenticarJWT, checkPermission("parte-produccion", "ver"), controller.productoInfo);
router.post("/transferir-stock", autenticarJWT, checkPermission("parte-produccion", "crear"), controller.transferir);

router.get("/", autenticarJWT, checkPermission("parte-produccion", "ver"), controller.listar);
router.post("/", autenticarJWT, checkPermission("parte-produccion", "crear"), controller.crear);
router.get("/:id", autenticarJWT, checkPermission("parte-produccion", "ver"), controller.obtener);
router.put("/:id", autenticarJWT, checkPermission("parte-produccion", "editar"), controller.actualizar);
router.delete("/:id", autenticarJWT, checkPermission("parte-produccion", "eliminar"), controller.eliminar);
router.get("/:id/vista-previa-proceso", autenticarJWT, checkPermission("parte-produccion", "ver"), controller.vistaPreviaProceso);
router.post("/:id/procesar", autenticarJWT, checkPermission("parte-produccion", "crear"), controller.procesar);
router.post("/:id/revertir", autenticarJWT, checkPermission("parte-produccion", "eliminar"), controller.revertir);

export default router;
