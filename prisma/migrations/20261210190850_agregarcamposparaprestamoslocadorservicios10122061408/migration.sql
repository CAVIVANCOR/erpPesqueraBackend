-- AlterTable
ALTER TABLE "CobroCuotaPrestamoPersonal" ADD COLUMN     "pagoCuentaPorPagarId" BIGINT;

-- AlterTable
ALTER TABLE "PrestamoPersonal" ADD COLUMN     "esLocador" BOOLEAN NOT NULL DEFAULT false;
