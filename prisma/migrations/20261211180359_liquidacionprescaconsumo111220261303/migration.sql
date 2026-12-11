-- CreateTable
CREATE TABLE "LiquidacionPescaConsumo" (
    "id" BIGSERIAL NOT NULL,
    "novedadPescaConsumoId" BIGINT NOT NULL,
    "embarcacionId" BIGINT NOT NULL,
    "numeroLiquidacion" VARCHAR(30),
    "fechaLiquidacion" TIMESTAMP(3),
    "porcentajeBaseLiqPesca" DECIMAL(7,2),
    "cantPersonalCalcComisionMotorista" DECIMAL(7,2),
    "cantDivisoriaCalcComisionMotorista" DECIMAL(7,2),
    "precioxKgCalculoComisionPatron" DECIMAL(10,2),
    "precioKatanaPorKg" DECIMAL(10,2),
    "precioGalonPetroleo" DECIMAL(10,2),
    "urlLiquidacionPdf" TEXT,
    "observaciones" VARCHAR(250),
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "LiquidacionPescaConsumo_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LiquidacionPescaConsumoLinea" (
    "id" BIGSERIAL NOT NULL,
    "liquidacionPescaConsumoId" BIGINT NOT NULL,
    "descargaFaenaConsumoId" BIGINT NOT NULL,
    "nroCubetas" DECIMAL(10,2),
    "kgPorCubeta" DECIMAL(10,3),
    "precioPorKg" DECIMAL(10,2),

    CONSTRAINT "LiquidacionPescaConsumoLinea_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LiquidacionPescaConsumo_embarcacionId_idx" ON "LiquidacionPescaConsumo"("embarcacionId");

-- CreateIndex
CREATE UNIQUE INDEX "LiquidacionPescaConsumo_novedadPescaConsumoId_embarcacionId_key" ON "LiquidacionPescaConsumo"("novedadPescaConsumoId", "embarcacionId");

-- CreateIndex
CREATE INDEX "LiquidacionPescaConsumoLinea_descargaFaenaConsumoId_idx" ON "LiquidacionPescaConsumoLinea"("descargaFaenaConsumoId");

-- CreateIndex
CREATE UNIQUE INDEX "LiquidacionPescaConsumoLinea_liquidacionPescaConsumoId_desc_key" ON "LiquidacionPescaConsumoLinea"("liquidacionPescaConsumoId", "descargaFaenaConsumoId");

-- AddForeignKey
ALTER TABLE "LiquidacionPescaConsumo" ADD CONSTRAINT "LiquidacionPescaConsumo_novedadPescaConsumoId_fkey" FOREIGN KEY ("novedadPescaConsumoId") REFERENCES "NovedadPescaConsumo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiquidacionPescaConsumo" ADD CONSTRAINT "LiquidacionPescaConsumo_embarcacionId_fkey" FOREIGN KEY ("embarcacionId") REFERENCES "Embarcacion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiquidacionPescaConsumoLinea" ADD CONSTRAINT "LiquidacionPescaConsumoLinea_liquidacionPescaConsumoId_fkey" FOREIGN KEY ("liquidacionPescaConsumoId") REFERENCES "LiquidacionPescaConsumo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiquidacionPescaConsumoLinea" ADD CONSTRAINT "LiquidacionPescaConsumoLinea_descargaFaenaConsumoId_fkey" FOREIGN KEY ("descargaFaenaConsumoId") REFERENCES "DescargaFaenaConsumo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
