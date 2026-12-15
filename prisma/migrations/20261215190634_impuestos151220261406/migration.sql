-- CreateEnum
CREATE TYPE "EstadoLiquidacionImpuesto" AS ENUM ('BORRADOR', 'APROBADA', 'ANULADA');

-- CreateTable
CREATE TABLE "LiquidacionImpuesto" (
    "id" BIGSERIAL NOT NULL,
    "empresaId" BIGINT NOT NULL,
    "periodoContableId" BIGINT NOT NULL,
    "estado" "EstadoLiquidacionImpuesto" NOT NULL DEFAULT 'BORRADOR',
    "igvVentas" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "igvCompras" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "igvResultante" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "creditoMesAnterior" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "retencionesPeriodo" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "retencionesAnteriores" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "retencionesAplicadas" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "saldoRetencionesIgv" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "igvAPagar" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "saldoFavorIgv" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "baseRenta" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "porcentajeRenta" DECIMAL(7,4) NOT NULL DEFAULT 0,
    "rentaCalculada" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "retencionesRenta" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "pagosAnticipadosRenta" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "saldoFavorRentaAnterior" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "rentaAPagar" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "saldoFavorRenta" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "totalAPagar" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "deudaIgvId" BIGINT,
    "deudaRentaId" BIGINT,
    "observaciones" TEXT,
    "aprobadaPor" BIGINT,
    "aprobadaEn" TIMESTAMP(3),
    "reabiertaPor" BIGINT,
    "reabiertaEn" TIMESTAMP(3),
    "motivoReapertura" TEXT,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "LiquidacionImpuesto_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LiquidacionImpuestoDet" (
    "id" BIGSERIAL NOT NULL,
    "liquidacionId" BIGINT NOT NULL,
    "concepto" VARCHAR(30) NOT NULL,
    "tasaIgv" DECIMAL(5,2),
    "baseImponible" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "igv" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "cantidadDocumentos" INTEGER NOT NULL DEFAULT 0,
    "orden" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "LiquidacionImpuestoDet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PorcentajeRentaEmpresa" (
    "id" BIGSERIAL NOT NULL,
    "empresaId" BIGINT NOT NULL,
    "porcentaje" DECIMAL(7,4) NOT NULL,
    "vigenteDesde" DATE NOT NULL,
    "vigenteHasta" DATE,
    "observaciones" TEXT,
    "activo" BOOLEAN NOT NULL DEFAULT true,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "PorcentajeRentaEmpresa_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LiquidacionImpuesto_empresaId_estado_idx" ON "LiquidacionImpuesto"("empresaId", "estado");

-- CreateIndex
CREATE UNIQUE INDEX "LiquidacionImpuesto_empresaId_periodoContableId_key" ON "LiquidacionImpuesto"("empresaId", "periodoContableId");

-- CreateIndex
CREATE INDEX "LiquidacionImpuestoDet_liquidacionId_idx" ON "LiquidacionImpuestoDet"("liquidacionId");

-- CreateIndex
CREATE INDEX "PorcentajeRentaEmpresa_empresaId_vigenteDesde_idx" ON "PorcentajeRentaEmpresa"("empresaId", "vigenteDesde");

-- AddForeignKey
ALTER TABLE "LiquidacionImpuesto" ADD CONSTRAINT "LiquidacionImpuesto_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiquidacionImpuesto" ADD CONSTRAINT "LiquidacionImpuesto_periodoContableId_fkey" FOREIGN KEY ("periodoContableId") REFERENCES "PeriodoContable"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiquidacionImpuesto" ADD CONSTRAINT "LiquidacionImpuesto_deudaIgvId_fkey" FOREIGN KEY ("deudaIgvId") REFERENCES "DeudaTributaria"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiquidacionImpuesto" ADD CONSTRAINT "LiquidacionImpuesto_deudaRentaId_fkey" FOREIGN KEY ("deudaRentaId") REFERENCES "DeudaTributaria"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LiquidacionImpuestoDet" ADD CONSTRAINT "LiquidacionImpuestoDet_liquidacionId_fkey" FOREIGN KEY ("liquidacionId") REFERENCES "LiquidacionImpuesto"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PorcentajeRentaEmpresa" ADD CONSTRAINT "PorcentajeRentaEmpresa_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
