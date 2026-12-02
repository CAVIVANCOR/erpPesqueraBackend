/*
  Warnings:

  - You are about to drop the column `entidadRecaudadoraId` on the `CronogramaVencimiento` table. All the data in the column will be lost.
  - You are about to drop the column `ultimoDigitoRuc` on the `CronogramaVencimiento` table. All the data in the column will be lost.
  - A unique constraint covering the columns `[empresaId,anio,mes]` on the table `CronogramaVencimiento` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `empresaId` to the `CronogramaVencimiento` table without a default value. This is not possible if the table is not empty.

*/
-- DropForeignKey
ALTER TABLE "CronogramaVencimiento" DROP CONSTRAINT "CronogramaVencimiento_entidadRecaudadoraId_fkey";

-- DropIndex
DROP INDEX "CronogramaVencimiento_entidadRecaudadoraId_anio_mes_ultimoD_key";

-- AlterTable
ALTER TABLE "CronogramaVencimiento" DROP COLUMN "entidadRecaudadoraId",
DROP COLUMN "ultimoDigitoRuc",
ADD COLUMN     "empresaId" BIGINT NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "CronogramaVencimiento_empresaId_anio_mes_key" ON "CronogramaVencimiento"("empresaId", "anio", "mes");

-- AddForeignKey
ALTER TABLE "CronogramaVencimiento" ADD CONSTRAINT "CronogramaVencimiento_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
