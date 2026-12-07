-- CreateTable
CREATE TABLE "PrestamoPersonal" (
    "id" BIGSERIAL NOT NULL,
    "empresaId" BIGINT NOT NULL,
    "personalId" BIGINT NOT NULL,
    "numeroPrestamo" VARCHAR(30) NOT NULL,
    "monedaId" BIGINT NOT NULL,
    "montoPrestamo" DECIMAL(18,2) NOT NULL,
    "numeroCuotas" INTEGER NOT NULL,
    "periodicidadDias" INTEGER NOT NULL,
    "fechaPrimeraCuota" TIMESTAMP(3) NOT NULL,
    "motivo" VARCHAR(250),
    "estadoId" BIGINT NOT NULL,
    "solicitadoPorPersonalId" BIGINT,
    "aprobadoPorPersonalId" BIGINT,
    "aprobadoEn" TIMESTAMP(3),
    "fechaDesembolso" TIMESTAMP(3),
    "movimientoCajaDesembolsoId" BIGINT,
    "asientoDesembolsoId" BIGINT,
    "saldoPendiente" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "PrestamoPersonal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CuotaPrestamoPersonal" (
    "id" BIGSERIAL NOT NULL,
    "prestamoPersonalId" BIGINT NOT NULL,
    "numeroCuota" INTEGER NOT NULL,
    "fechaVencimiento" TIMESTAMP(3) NOT NULL,
    "montoCuota" DECIMAL(18,2) NOT NULL,
    "montoCobrado" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "saldoPendiente" DECIMAL(18,2) NOT NULL,
    "estadoId" BIGINT NOT NULL,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CuotaPrestamoPersonal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CobroCuotaPrestamoPersonal" (
    "id" BIGSERIAL NOT NULL,
    "cuotaPrestamoPersonalId" BIGINT NOT NULL,
    "fechaCobro" TIMESTAMP(3) NOT NULL,
    "monto" DECIMAL(18,2) NOT NULL,
    "tipoCobro" VARCHAR(20) NOT NULL,
    "deudaConPersonalId" BIGINT,
    "movimientoCajaId" BIGINT,
    "asientoContableId" BIGINT,
    "planillaLiquidacionId" BIGINT,
    "revertido" BOOLEAN NOT NULL DEFAULT false,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,

    CONSTRAINT "CobroCuotaPrestamoPersonal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PrestamoPersonal_personalId_fechaDesembolso_idx" ON "PrestamoPersonal"("personalId", "fechaDesembolso");

-- CreateIndex
CREATE INDEX "PrestamoPersonal_empresaId_estadoId_idx" ON "PrestamoPersonal"("empresaId", "estadoId");

-- CreateIndex
CREATE UNIQUE INDEX "PrestamoPersonal_empresaId_numeroPrestamo_key" ON "PrestamoPersonal"("empresaId", "numeroPrestamo");

-- CreateIndex
CREATE INDEX "CuotaPrestamoPersonal_fechaVencimiento_estadoId_idx" ON "CuotaPrestamoPersonal"("fechaVencimiento", "estadoId");

-- CreateIndex
CREATE UNIQUE INDEX "CuotaPrestamoPersonal_prestamoPersonalId_numeroCuota_key" ON "CuotaPrestamoPersonal"("prestamoPersonalId", "numeroCuota");

-- CreateIndex
CREATE INDEX "CobroCuotaPrestamoPersonal_cuotaPrestamoPersonalId_idx" ON "CobroCuotaPrestamoPersonal"("cuotaPrestamoPersonalId");

-- AddForeignKey
ALTER TABLE "PrestamoPersonal" ADD CONSTRAINT "PrestamoPersonal_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrestamoPersonal" ADD CONSTRAINT "PrestamoPersonal_personalId_fkey" FOREIGN KEY ("personalId") REFERENCES "Personal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrestamoPersonal" ADD CONSTRAINT "PrestamoPersonal_monedaId_fkey" FOREIGN KEY ("monedaId") REFERENCES "Moneda"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CuotaPrestamoPersonal" ADD CONSTRAINT "CuotaPrestamoPersonal_prestamoPersonalId_fkey" FOREIGN KEY ("prestamoPersonalId") REFERENCES "PrestamoPersonal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CobroCuotaPrestamoPersonal" ADD CONSTRAINT "CobroCuotaPrestamoPersonal_cuotaPrestamoPersonalId_fkey" FOREIGN KEY ("cuotaPrestamoPersonalId") REFERENCES "CuotaPrestamoPersonal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
