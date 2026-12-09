-- AlterTable
ALTER TABLE "DescargaFaenaPesca" ADD COLUMN     "preFacturaId" BIGINT;

-- CreateIndex
CREATE INDEX "DescargaFaenaPesca_preFacturaId_idx" ON "DescargaFaenaPesca"("preFacturaId");

-- AddForeignKey
ALTER TABLE "DescargaFaenaPesca" ADD CONSTRAINT "DescargaFaenaPesca_preFacturaId_fkey" FOREIGN KEY ("preFacturaId") REFERENCES "PreFactura"("id") ON DELETE SET NULL ON UPDATE CASCADE;
