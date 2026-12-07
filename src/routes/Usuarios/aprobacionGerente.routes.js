import { Router } from 'express';
import * as controller from '../../controllers/Usuarios/aprobacionGerente.controller.js';

const router = Router();

router.get('/gerente/:empresaId', controller.obtenerGerenteEmpresa);

export default router;
