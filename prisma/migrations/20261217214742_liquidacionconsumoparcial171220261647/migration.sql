-- DropIndex
DROP INDEX "LiquidacionPescaConsumo_novedadPescaConsumoId_embarcacionId_key";

-- AlterTable
ALTER TABLE "LiquidacionPescaConsumo" ADD COLUMN     "esParcial" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "LiquidacionPescaConsumoMovimiento" (
    "id" BIGSERIAL NOT NULL,
    "liquidacionPescaConsumoId" BIGINT NOT NULL,
    "detMovsEntregaRendirId" BIGINT NOT NULL,

    CONSTRAINT "LiquidacionPescaConsumoMovimiento_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LiquidacionPescaConsumoMovimiento_detMovsEntregaRendirId_key" ON "LiquidacionPescaConsumoMovimiento"("detMovsEntregaRendirId");

-- CreateIndex
CREATE INDEX "LiquidacionPescaConsumoMovimiento_liquidacionPescaConsumoId_idx" ON "LiquidacionPescaConsumoMovimiento"("liquidacionPescaConsumoId");

-- CreateIndex
CREATE INDEX "LiquidacionPescaConsumo_novedadPescaConsumoId_embarcacionId_idx" ON "LiquidacionPescaConsumo"("novedadPescaConsumoId", "embarcacionId");

-- AddForeignKey
ALTER TABLE "LiquidacionPescaConsumoMovimiento" ADD CONSTRAINT "LiquidacionPescaConsumoMovimiento_liquidacionPescaConsumoI_fkey" FOREIGN KEY ("liquidacionPescaConsumoId") REFERENCES "LiquidacionPescaConsumo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiquidacionPescaConsumoMovimiento" ADD CONSTRAINT "LiquidacionPescaConsumoMovimiento_detMovsEntregaRendirId_fkey" FOREIGN KEY ("detMovsEntregaRendirId") REFERENCES "DetMovsEntregaRendir"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
