-- CreateTable
CREATE TABLE "TurnoAdicionalPersonal" (
    "id" BIGSERIAL NOT NULL,
    "empresaId" BIGINT NOT NULL,
    "personalId" BIGINT NOT NULL,
    "fecha" DATE NOT NULL,
    "cantidad" INTEGER NOT NULL DEFAULT 1,
    "observaciones" VARCHAR(250),
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "TurnoAdicionalPersonal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TurnoAdicionalPersonal_empresaId_fecha_idx" ON "TurnoAdicionalPersonal"("empresaId", "fecha");

-- CreateIndex
CREATE UNIQUE INDEX "TurnoAdicionalPersonal_personalId_fecha_key" ON "TurnoAdicionalPersonal"("personalId", "fecha");

-- AddForeignKey
ALTER TABLE "TurnoAdicionalPersonal" ADD CONSTRAINT "TurnoAdicionalPersonal_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TurnoAdicionalPersonal" ADD CONSTRAINT "TurnoAdicionalPersonal_personalId_fkey" FOREIGN KEY ("personalId") REFERENCES "Personal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
