-- CreateTable
CREATE TABLE "LiquidacionPescaConsumoFaena" (
    "id" BIGSERIAL NOT NULL,
    "liquidacionPescaConsumoId" BIGINT NOT NULL,
    "faenaPescaConsumoId" BIGINT NOT NULL,
    "precioGalonPetroleo" DECIMAL(10,2),
    "precioKatanaPorKg" DECIMAL(10,2),

    CONSTRAINT "LiquidacionPescaConsumoFaena_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LiquidacionPescaConsumoFaena_faenaPescaConsumoId_idx" ON "LiquidacionPescaConsumoFaena"("faenaPescaConsumoId");

-- CreateIndex
CREATE UNIQUE INDEX "LiquidacionPescaConsumoFaena_liquidacionPescaConsumoId_faen_key" ON "LiquidacionPescaConsumoFaena"("liquidacionPescaConsumoId", "faenaPescaConsumoId");

-- AddForeignKey
ALTER TABLE "LiquidacionPescaConsumoFaena" ADD CONSTRAINT "LiquidacionPescaConsumoFaena_liquidacionPescaConsumoId_fkey" FOREIGN KEY ("liquidacionPescaConsumoId") REFERENCES "LiquidacionPescaConsumo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiquidacionPescaConsumoFaena" ADD CONSTRAINT "LiquidacionPescaConsumoFaena_faenaPescaConsumoId_fkey" FOREIGN KEY ("faenaPescaConsumoId") REFERENCES "FaenaPescaConsumo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
