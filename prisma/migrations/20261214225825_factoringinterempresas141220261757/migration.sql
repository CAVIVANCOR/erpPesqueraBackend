-- CreateEnum
CREATE TYPE "EstadoCesionFactoring" AS ENUM ('PENDIENTE', 'ACEPTADA', 'RECHAZADA', 'ANULADA');

-- CreateTable
CREATE TABLE "CesionFactoringRelacionada" (
    "id" BIGSERIAL NOT NULL,
    "prestamoCedenteId" BIGINT NOT NULL,
    "empresaCedenteId" BIGINT NOT NULL,
    "empresaDeudoraId" BIGINT NOT NULL,
    "estado" "EstadoCesionFactoring" NOT NULL DEFAULT 'PENDIENTE',
    "fechaCesion" TIMESTAMP(3) NOT NULL,
    "prestamoDeudorId" BIGINT,
    "aceptadaPor" BIGINT,
    "fechaAceptacion" TIMESTAMP(3),
    "rechazadaPor" BIGINT,
    "fechaRechazo" TIMESTAMP(3),
    "motivoRechazo" TEXT,
    "anuladaPor" BIGINT,
    "fechaAnulacion" TIMESTAMP(3),
    "motivoAnulacion" TEXT,
    "observaciones" TEXT,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "CesionFactoringRelacionada_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CesionFactoringRelacionadaDet" (
    "id" BIGSERIAL NOT NULL,
    "cesionId" BIGINT NOT NULL,
    "cuotaCedenteId" BIGINT NOT NULL,
    "cuentaPorCobrarId" BIGINT NOT NULL,
    "cuentaPorPagarId" BIGINT,
    "cuotaDeudoraId" BIGINT,
    "montoCedido" DECIMAL(18,2) NOT NULL,
    "aplicadaEnCedente" BOOLEAN NOT NULL DEFAULT false,
    "fechaAplicacionCedente" TIMESTAMP(3),
    "aplicadaPor" BIGINT,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CesionFactoringRelacionadaDet_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CesionFactoringRelacionada_empresaDeudoraId_estado_idx" ON "CesionFactoringRelacionada"("empresaDeudoraId", "estado");

-- CreateIndex
CREATE INDEX "CesionFactoringRelacionada_empresaCedenteId_idx" ON "CesionFactoringRelacionada"("empresaCedenteId");

-- CreateIndex
CREATE UNIQUE INDEX "CesionFactoringRelacionada_prestamoCedenteId_empresaDeudora_key" ON "CesionFactoringRelacionada"("prestamoCedenteId", "empresaDeudoraId");

-- CreateIndex
CREATE INDEX "CesionFactoringRelacionadaDet_cuentaPorPagarId_idx" ON "CesionFactoringRelacionadaDet"("cuentaPorPagarId");

-- CreateIndex
CREATE INDEX "CesionFactoringRelacionadaDet_cuentaPorCobrarId_idx" ON "CesionFactoringRelacionadaDet"("cuentaPorCobrarId");

-- CreateIndex
CREATE UNIQUE INDEX "CesionFactoringRelacionadaDet_cesionId_cuotaCedenteId_key" ON "CesionFactoringRelacionadaDet"("cesionId", "cuotaCedenteId");

-- AddForeignKey
ALTER TABLE "CesionFactoringRelacionada" ADD CONSTRAINT "CesionFactoringRelacionada_prestamoCedenteId_fkey" FOREIGN KEY ("prestamoCedenteId") REFERENCES "PrestamoBancario"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CesionFactoringRelacionada" ADD CONSTRAINT "CesionFactoringRelacionada_prestamoDeudorId_fkey" FOREIGN KEY ("prestamoDeudorId") REFERENCES "PrestamoBancario"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CesionFactoringRelacionada" ADD CONSTRAINT "CesionFactoringRelacionada_empresaCedenteId_fkey" FOREIGN KEY ("empresaCedenteId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CesionFactoringRelacionada" ADD CONSTRAINT "CesionFactoringRelacionada_empresaDeudoraId_fkey" FOREIGN KEY ("empresaDeudoraId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CesionFactoringRelacionadaDet" ADD CONSTRAINT "CesionFactoringRelacionadaDet_cesionId_fkey" FOREIGN KEY ("cesionId") REFERENCES "CesionFactoringRelacionada"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CesionFactoringRelacionadaDet" ADD CONSTRAINT "CesionFactoringRelacionadaDet_cuotaCedenteId_fkey" FOREIGN KEY ("cuotaCedenteId") REFERENCES "CuotaPrestamo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CesionFactoringRelacionadaDet" ADD CONSTRAINT "CesionFactoringRelacionadaDet_cuotaDeudoraId_fkey" FOREIGN KEY ("cuotaDeudoraId") REFERENCES "CuotaPrestamo"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CesionFactoringRelacionadaDet" ADD CONSTRAINT "CesionFactoringRelacionadaDet_cuentaPorCobrarId_fkey" FOREIGN KEY ("cuentaPorCobrarId") REFERENCES "CuentaPorCobrar"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CesionFactoringRelacionadaDet" ADD CONSTRAINT "CesionFactoringRelacionadaDet_cuentaPorPagarId_fkey" FOREIGN KEY ("cuentaPorPagarId") REFERENCES "CuentaPorPagar"("id") ON DELETE SET NULL ON UPDATE CASCADE;
