/*
  Warnings:

  - You are about to alter the column `precioUnitarioCompra` on the `DetalleOrdenCompra` table. The data in that column could be lost. The data in that column will be cast from `Decimal(18,6)` to `Decimal(18,8)`.

*/
-- AlterTable
ALTER TABLE "DetalleOrdenCompra" ALTER COLUMN "precioUnitarioCompra" SET DATA TYPE DECIMAL(18,8);
