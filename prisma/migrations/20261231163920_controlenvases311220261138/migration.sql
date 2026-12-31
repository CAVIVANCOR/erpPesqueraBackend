-- AlterTable
ALTER TABLE "DetalleParteProduccion" ADD COLUMN     "abolladasFabrica" DECIMAL(18,3),
ADD COLUMN     "mermaCierre" DECIMAL(18,3),
ADD COLUMN     "mermaMaquina" DECIMAL(18,3),
ADD COLUMN     "produccionBuena" DECIMAL(18,3),
ADD COLUMN     "unidadesPorEmpaque" DECIMAL(18,3);
