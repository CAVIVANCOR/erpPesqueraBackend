-- AlterTable
ALTER TABLE "MovimientoAlmacen" ADD COLUMN     "parteProduccionId" BIGINT;

-- CreateTable
CREATE TABLE "ParteProduccion" (
    "id" BIGSERIAL NOT NULL,
    "empresaId" BIGINT NOT NULL,
    "numeroParte" VARCHAR(20) NOT NULL,
    "fechaParte" TIMESTAMP(3) NOT NULL,
    "etiqueta" VARCHAR(100),
    "almacenProcesoId" BIGINT NOT NULL,
    "almacenProductoTerminadoId" BIGINT NOT NULL,
    "productoTerminadoId" BIGINT NOT NULL,
    "cajas" DECIMAL(18,3) NOT NULL,
    "latas" DECIMAL(18,3),
    "pesoMateriaPrimaKg" DECIMAL(18,3) NOT NULL,
    "rendimiento" DECIMAL(18,2),
    "costoTotal" DECIMAL(18,2) NOT NULL,
    "costoUnitarioCaja" DECIMAL(18,4) NOT NULL,
    "estadoId" BIGINT NOT NULL,
    "observaciones" TEXT,
    "responsableId" BIGINT,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "ParteProduccion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DetalleParteProduccion" (
    "id" BIGSERIAL NOT NULL,
    "parteProduccionId" BIGINT NOT NULL,
    "seccion" VARCHAR(20) NOT NULL,
    "origen" VARCHAR(10) NOT NULL,
    "productoId" BIGINT,
    "descripcion" VARCHAR(255),
    "proveedorId" BIGINT,
    "almacenOrigenId" BIGINT,
    "saldoDetProductoClienteId" BIGINT,
    "guiaIngresoPlanta" VARCHAR(40),
    "guiaFactura" VARCHAR(40),
    "fechaIngresoPlanta" TIMESTAMP(3),
    "cubetas" DECIMAL(18,3),
    "kgPorCubeta" DECIMAL(18,3),
    "ordenCompraId" BIGINT,
    "detalleOrdenCompraId" BIGINT,
    "cantidad" DECIMAL(18,4) NOT NULL,
    "pesoKg" DECIMAL(18,3),
    "precioUnitario" DECIMAL(18,4) NOT NULL,
    "costoKardexReferencia" DECIMAL(18,4),
    "subtotal" DECIMAL(18,2) NOT NULL,
    "igv" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(18,2) NOT NULL,
    "detalleMovimientoAlmacenId" BIGINT,

    CONSTRAINT "DetalleParteProduccion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ParteProduccion_empresaId_numeroParte_key" ON "ParteProduccion"("empresaId", "numeroParte");

-- CreateIndex
CREATE INDEX "DetalleParteProduccion_parteProduccionId_idx" ON "DetalleParteProduccion"("parteProduccionId");

-- AddForeignKey
ALTER TABLE "MovimientoAlmacen" ADD CONSTRAINT "MovimientoAlmacen_parteProduccionId_fkey" FOREIGN KEY ("parteProduccionId") REFERENCES "ParteProduccion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ParteProduccion" ADD CONSTRAINT "ParteProduccion_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DetalleParteProduccion" ADD CONSTRAINT "DetalleParteProduccion_parteProduccionId_fkey" FOREIGN KEY ("parteProduccionId") REFERENCES "ParteProduccion"("id") ON DELETE CASCADE ON UPDATE CASCADE;
