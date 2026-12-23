-- AlterTable
ALTER TABLE "Retencion" ADD COLUMN     "esSaldoInicial" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "fechaDocumentoOrigen" TIMESTAMP(3),
ADD COLUMN     "numeroDocumentoOrigen" VARCHAR(40),
ADD COLUMN     "tipoDocumentoOrigenId" BIGINT;

-- CreateIndex
CREATE INDEX "Retencion_esSaldoInicial_idx" ON "Retencion"("esSaldoInicial");
