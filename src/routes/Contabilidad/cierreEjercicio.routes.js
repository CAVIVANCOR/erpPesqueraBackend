import express from "express";
import * as cierreEjercicioController from "../../controllers/Contabilidad/cierreEjercicio.controller.js";
import { autenticarJWT } from "../../middlewares/authMiddleware.js";
import { checkPermission } from "../../middlewares/checkPermission.js";

const router = express.Router();

/**
 * Cierre del ejercicio (asiento de cierre de gestión contra la 89 y asiento de apertura del año siguiente).
 * Permisos del submódulo de asientos contables: ver (vista previa), crear (generar) y eliminar (revertir).
 */
router.get("/vista-previa", autenticarJWT, checkPermission("asientoContable", "ver"), cierreEjercicioController.vistaPrevia);
router.post("/generar", autenticarJWT, checkPermission("asientoContable", "crear"), cierreEjercicioController.generar);
router.post("/revertir", autenticarJWT, checkPermission("asientoContable", "eliminar"), cierreEjercicioController.revertir);

export default router;
