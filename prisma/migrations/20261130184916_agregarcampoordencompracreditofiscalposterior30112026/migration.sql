-- AlterTable
ALTER TABLE "OrdenCompra" ADD COLUMN     "periodoCreditoFiscalId" BIGINT;

-- CreateIndex
CREATE INDEX "OrdenCompra_periodoCreditoFiscalId_idx" ON "OrdenCompra"("periodoCreditoFiscalId");

-- AddForeignKey
ALTER TABLE "OrdenCompra" ADD CONSTRAINT "OrdenCompra_periodoCreditoFiscalId_fkey" FOREIGN KEY ("periodoCreditoFiscalId") REFERENCES "PeriodoContable"("id") ON DELETE SET NULL ON UPDATE CASCADE;
