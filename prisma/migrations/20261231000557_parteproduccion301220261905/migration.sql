-- CreateTable
CREATE TABLE "ParteProduccionProducto" (
    "id" BIGSERIAL NOT NULL,
    "parteProduccionId" BIGINT NOT NULL,
    "productoId" BIGINT NOT NULL,
    "almacenId" BIGINT NOT NULL,
    "cantidad" DECIMAL(18,3) NOT NULL,
    "latas" DECIMAL(18,3),
    "porcentajeCosto" DECIMAL(9,4) NOT NULL,
    "costoTotal" DECIMAL(18,2) NOT NULL,
    "costoUnitario" DECIMAL(18,4) NOT NULL,
    "detalleMovimientoAlmacenId" BIGINT,

    CONSTRAINT "ParteProduccionProducto_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ParteProduccionProducto_parteProduccionId_idx" ON "ParteProduccionProducto"("parteProduccionId");

-- AddForeignKey
ALTER TABLE "ParteProduccionProducto" ADD CONSTRAINT "ParteProduccionProducto_parteProduccionId_fkey" FOREIGN KEY ("parteProduccionId") REFERENCES "ParteProduccion"("id") ON DELETE CASCADE ON UPDATE CASCADE;
