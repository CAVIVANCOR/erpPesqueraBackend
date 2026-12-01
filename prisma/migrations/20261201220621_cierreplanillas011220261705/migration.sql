-- AlterTable
ALTER TABLE "Planilla" ADD COLUMN     "cierrePlanillaId" BIGINT;

-- CreateTable
CREATE TABLE "CierrePlanilla" (
    "id" BIGSERIAL NOT NULL,
    "empresaId" BIGINT NOT NULL,
    "anio" INTEGER NOT NULL,
    "mes" INTEGER NOT NULL,
    "periodoContableId" BIGINT NOT NULL,
    "asientoContableId" BIGINT,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "CierrePlanilla_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CronogramaVencimiento" (
    "id" BIGSERIAL NOT NULL,
    "entidadRecaudadoraId" BIGINT NOT NULL,
    "anio" INTEGER NOT NULL,
    "mes" INTEGER NOT NULL,
    "ultimoDigitoRuc" INTEGER,
    "fechaVencimiento" DATE NOT NULL,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "CronogramaVencimiento_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CierrePlanilla_empresaId_anio_mes_key" ON "CierrePlanilla"("empresaId", "anio", "mes");

-- CreateIndex
CREATE INDEX "CronogramaVencimiento_anio_mes_idx" ON "CronogramaVencimiento"("anio", "mes");

-- CreateIndex
CREATE UNIQUE INDEX "CronogramaVencimiento_entidadRecaudadoraId_anio_mes_ultimoD_key" ON "CronogramaVencimiento"("entidadRecaudadoraId", "anio", "mes", "ultimoDigitoRuc");

-- AddForeignKey
ALTER TABLE "CierrePlanilla" ADD CONSTRAINT "CierrePlanilla_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CierrePlanilla" ADD CONSTRAINT "CierrePlanilla_periodoContableId_fkey" FOREIGN KEY ("periodoContableId") REFERENCES "PeriodoContable"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CronogramaVencimiento" ADD CONSTRAINT "CronogramaVencimiento_entidadRecaudadoraId_fkey" FOREIGN KEY ("entidadRecaudadoraId") REFERENCES "EntidadComercial"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Planilla" ADD CONSTRAINT "Planilla_cierrePlanillaId_fkey" FOREIGN KEY ("cierrePlanillaId") REFERENCES "CierrePlanilla"("id") ON DELETE SET NULL ON UPDATE CASCADE;
