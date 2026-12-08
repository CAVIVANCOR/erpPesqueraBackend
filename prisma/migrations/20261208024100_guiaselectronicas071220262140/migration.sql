-- AlterTable
ALTER TABLE "ConceptoMovAlmacen" ADD COLUMN     "codigoMotivoTrasladoSunat" VARCHAR(2);

-- AlterTable
ALTER TABLE "Empresa" ADD COLUMN     "greClientId" VARCHAR(80),
ADD COLUMN     "greClientSecret" VARCHAR(120),
ADD COLUMN     "greSolClave" VARCHAR(120),
ADD COLUMN     "greSolUsuario" VARCHAR(40);

-- AlterTable
ALTER TABLE "EntidadComercial" ADD COLUMN     "registroMtc" VARCHAR(30);

-- AlterTable
ALTER TABLE "MovimientoAlmacen" ADD COLUMN     "conductorId" BIGINT,
ADD COLUMN     "estadoGuiaSunat" VARCHAR(40),
ADD COLUMN     "mensajeGuiaSunat" VARCHAR(500),
ADD COLUMN     "ticketGuiaSunat" VARCHAR(100),
ADD COLUMN     "urlGuiaCdr" TEXT,
ADD COLUMN     "urlGuiaPdf" TEXT,
ADD COLUMN     "urlGuiaXml" TEXT;

-- AlterTable
ALTER TABLE "VehiculoEntidad" ADD COLUMN     "tuceCertificado" VARCHAR(30);

-- CreateTable
CREATE TABLE "ConductorEntidad" (
    "id" BIGSERIAL NOT NULL,
    "entidadComercialId" BIGINT NOT NULL,
    "codigoTipoDocumento" VARCHAR(1) NOT NULL DEFAULT '1',
    "numeroDocumento" VARCHAR(15) NOT NULL,
    "nombres" VARCHAR(100) NOT NULL,
    "apellidos" VARCHAR(100) NOT NULL,
    "numeroLicencia" VARCHAR(20) NOT NULL,
    "cesado" BOOLEAN NOT NULL DEFAULT false,
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "creadoPor" BIGINT,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,
    "actualizadoPor" BIGINT,

    CONSTRAINT "ConductorEntidad_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ConductorEntidad_entidadComercialId_numeroDocumento_key" ON "ConductorEntidad"("entidadComercialId", "numeroDocumento");
