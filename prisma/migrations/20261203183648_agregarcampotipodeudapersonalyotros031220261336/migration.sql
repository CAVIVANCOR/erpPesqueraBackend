-- AlterTable
ALTER TABLE "DeudaConPersonal" ADD COLUMN     "canjeadaPorPlanillaId" BIGINT;

-- AlterTable
ALTER TABLE "TipoDeudaPersonal" ADD COLUMN     "tipoBeneficioProvision" VARCHAR(25);

-- CreateIndex
CREATE INDEX "DeudaConPersonal_canjeadaPorPlanillaId_idx" ON "DeudaConPersonal"("canjeadaPorPlanillaId");
