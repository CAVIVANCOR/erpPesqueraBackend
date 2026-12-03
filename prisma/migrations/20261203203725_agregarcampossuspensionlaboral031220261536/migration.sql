/*
  Warnings:

  - A unique constraint covering the columns `[personalId,anio,mes,tipoBeneficio,esAplicacion]` on the table `ProvisionBeneficio` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "ProvisionBeneficio_personalId_anio_mes_tipoBeneficio_key";

-- AlterTable
ALTER TABLE "ProvisionBeneficio" ADD COLUMN     "esAplicacion" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "SuspensionLaboral" ADD COLUMN     "adelantoAprobadoGerenteEn" TIMESTAMP(3),
ADD COLUMN     "adelantoAprobadoGerentePor" BIGINT,
ADD COLUMN     "adelantoAprobadoJefeEn" TIMESTAMP(3),
ADD COLUMN     "adelantoAprobadoJefePor" BIGINT,
ADD COLUMN     "esAdelantoVacacional" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE UNIQUE INDEX "ProvisionBeneficio_personalId_anio_mes_tipoBeneficio_esApli_key" ON "ProvisionBeneficio"("personalId", "anio", "mes", "tipoBeneficio", "esAplicacion");
