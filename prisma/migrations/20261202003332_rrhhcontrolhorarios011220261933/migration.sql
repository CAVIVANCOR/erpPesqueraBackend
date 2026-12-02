-- CreateTable
CREATE TABLE "CalendarioLaboralDia" (
    "id" BIGSERIAL NOT NULL,
    "empresaId" BIGINT NOT NULL,
    "fecha" DATE NOT NULL,
    "tipoDia" VARCHAR(20) NOT NULL,
    "descripcion" VARCHAR(100),
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "CalendarioLaboralDia_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HorarioTrabajo" (
    "id" BIGSERIAL NOT NULL,
    "empresaId" BIGINT NOT NULL,
    "nombre" VARCHAR(80) NOT NULL,
    "descripcion" VARCHAR(250),
    "laboraEnFeriados" BOOLEAN NOT NULL DEFAULT false,
    "activo" BOOLEAN NOT NULL DEFAULT true,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "HorarioTrabajo_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HorarioTrabajoDia" (
    "id" BIGSERIAL NOT NULL,
    "horarioId" BIGINT NOT NULL,
    "diaSemana" INTEGER NOT NULL,
    "laborable" BOOLEAN NOT NULL DEFAULT true,
    "horaEntrada" VARCHAR(5),
    "horasJornada" DECIMAL(4,2) NOT NULL DEFAULT 0,
    "toleranciaMinutos" INTEGER NOT NULL DEFAULT 10,

    CONSTRAINT "HorarioTrabajoDia_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PersonalHorario" (
    "id" BIGSERIAL NOT NULL,
    "personalId" BIGINT NOT NULL,
    "horarioId" BIGINT NOT NULL,
    "vigenteDesde" DATE NOT NULL,
    "vigenteHasta" DATE,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "PersonalHorario_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AsistenciaResolucion" (
    "id" BIGSERIAL NOT NULL,
    "empresaId" BIGINT NOT NULL,
    "personalId" BIGINT NOT NULL,
    "fecha" DATE NOT NULL,
    "resolucion" VARCHAR(25) NOT NULL,
    "horasPorCompensar" DECIMAL(6,2),
    "fechaLimiteCompensacion" DATE,
    "perdonada" BOOLEAN NOT NULL DEFAULT false,
    "observacionCierre" VARCHAR(250),
    "suspensionLaboralId" BIGINT,
    "observaciones" VARCHAR(250),
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "AsistenciaResolucion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CalendarioLaboralDia_fecha_idx" ON "CalendarioLaboralDia"("fecha");

-- CreateIndex
CREATE UNIQUE INDEX "CalendarioLaboralDia_empresaId_fecha_key" ON "CalendarioLaboralDia"("empresaId", "fecha");

-- CreateIndex
CREATE UNIQUE INDEX "HorarioTrabajo_empresaId_nombre_key" ON "HorarioTrabajo"("empresaId", "nombre");

-- CreateIndex
CREATE UNIQUE INDEX "HorarioTrabajoDia_horarioId_diaSemana_key" ON "HorarioTrabajoDia"("horarioId", "diaSemana");

-- CreateIndex
CREATE INDEX "PersonalHorario_personalId_vigenteDesde_idx" ON "PersonalHorario"("personalId", "vigenteDesde");

-- CreateIndex
CREATE INDEX "AsistenciaResolucion_empresaId_fecha_idx" ON "AsistenciaResolucion"("empresaId", "fecha");

-- CreateIndex
CREATE UNIQUE INDEX "AsistenciaResolucion_personalId_fecha_key" ON "AsistenciaResolucion"("personalId", "fecha");

-- AddForeignKey
ALTER TABLE "CalendarioLaboralDia" ADD CONSTRAINT "CalendarioLaboralDia_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HorarioTrabajo" ADD CONSTRAINT "HorarioTrabajo_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HorarioTrabajoDia" ADD CONSTRAINT "HorarioTrabajoDia_horarioId_fkey" FOREIGN KEY ("horarioId") REFERENCES "HorarioTrabajo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PersonalHorario" ADD CONSTRAINT "PersonalHorario_personalId_fkey" FOREIGN KEY ("personalId") REFERENCES "Personal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PersonalHorario" ADD CONSTRAINT "PersonalHorario_horarioId_fkey" FOREIGN KEY ("horarioId") REFERENCES "HorarioTrabajo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AsistenciaResolucion" ADD CONSTRAINT "AsistenciaResolucion_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AsistenciaResolucion" ADD CONSTRAINT "AsistenciaResolucion_personalId_fkey" FOREIGN KEY ("personalId") REFERENCES "Personal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
