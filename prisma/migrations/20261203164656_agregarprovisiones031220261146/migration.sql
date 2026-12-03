-- AlterTable
ALTER TABLE "Planilla" ADD COLUMN     "tipoPlanilla" VARCHAR(15) NOT NULL DEFAULT 'ORDINARIA';

-- CreateTable
CREATE TABLE "ProvisionBeneficio" (
    "id" BIGSERIAL NOT NULL,
    "empresaId" BIGINT NOT NULL,
    "personalId" BIGINT NOT NULL,
    "anio" INTEGER NOT NULL,
    "mes" INTEGER NOT NULL,
    "tipoBeneficio" VARCHAR(15) NOT NULL,
    "base" DECIMAL(14,2) NOT NULL,
    "monto" DECIMAL(14,2) NOT NULL,
    "esSaldoInicial" BOOLEAN NOT NULL DEFAULT false,
    "cierrePlanillaId" BIGINT,
    "asientoContableId" BIGINT,
    "planillaLiquidacionId" BIGINT,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "ProvisionBeneficio_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProvisionBeneficio_empresaId_anio_mes_idx" ON "ProvisionBeneficio"("empresaId", "anio", "mes");

-- CreateIndex
CREATE INDEX "ProvisionBeneficio_personalId_planillaLiquidacionId_idx" ON "ProvisionBeneficio"("personalId", "planillaLiquidacionId");

-- CreateIndex
CREATE UNIQUE INDEX "ProvisionBeneficio_personalId_anio_mes_tipoBeneficio_key" ON "ProvisionBeneficio"("personalId", "anio", "mes", "tipoBeneficio");

-- AddForeignKey
ALTER TABLE "ProvisionBeneficio" ADD CONSTRAINT "ProvisionBeneficio_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProvisionBeneficio" ADD CONSTRAINT "ProvisionBeneficio_personalId_fkey" FOREIGN KEY ("personalId") REFERENCES "Personal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProvisionBeneficio" ADD CONSTRAINT "ProvisionBeneficio_cierrePlanillaId_fkey" FOREIGN KEY ("cierrePlanillaId") REFERENCES "CierrePlanilla"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProvisionBeneficio" ADD CONSTRAINT "ProvisionBeneficio_planillaLiquidacionId_fkey" FOREIGN KEY ("planillaLiquidacionId") REFERENCES "Planilla"("id") ON DELETE SET NULL ON UPDATE CASCADE;
