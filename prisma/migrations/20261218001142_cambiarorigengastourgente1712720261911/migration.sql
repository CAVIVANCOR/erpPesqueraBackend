-- AlterTable
ALTER TABLE "LiquidacionPescaConsumoMovimiento" ADD COLUMN     "activoAfectoIdAnterior" BIGINT,
ADD COLUMN     "documentoOrigenIdAnterior" BIGINT,
ADD COLUMN     "moduloOrigenIdAnterior" BIGINT,
ADD COLUMN     "origenReasignado" BOOLEAN NOT NULL DEFAULT false;
