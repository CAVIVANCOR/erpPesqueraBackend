# Preferencias del proyecto (ERP Pesquera)

## Errores al usuario
- El sistema siempre debe informar al usuario de los errores que ocurren, de forma ESPECÍFICA, para que pueda corregirlos.
  No usar mensajes genéricos como "No se pudo guardar".
- Backend: lanzar errores con mensaje concreto (qué dato, qué registro, qué hacer). `errorHandler` responde `mensaje` y `message`.
- Frontend: mostrar el mensaje del servidor en un toast rojo. Usar `src/utils/mensajeError.js` (`mensajeDeError(error, accionFallida)`).
- Datos obligatorios: toast que nombre el campo obligatorio.

## Operaciones de Tesorería
- Todos los movimientos de caja nacen en Tesorería Pendientes con `refOperacionEspecializadaMovCaja`.
- La reversión se hace por operación (`/api/tesoreria/operaciones`), no por movimiento suelto.
- ITF y comisión bancaria SIEMPRE son movimientos de caja (egresos) y asientos aparte y adicionales: nunca se restan del monto principal ni del depósito del banco.
- Factoring: el banco financia el 100 % de cada factura; todas se cancelan (canje) por su saldo completo aunque el monto del préstamo no las cubra (solo se avisa).
  La modalidad del interés la define el préstamo (`PrestamoBancario.interesDescontado`): DESCONTADO por adelantado (el banco deposita el neto: un ingreso, un asiento,
  cuotas solo de capital) o DIFERIDO en las cuotas (el banco deposita el bruto, sin descuento). En ambos, el pasivo 454911 va por el bruto. El factoring admite N cuotas (normalmente 1).
- Terminología de préstamos con accionistas y terceros: solo "Prestamista" y "Deudor" (valores internos OTORGADO = la empresa es el Prestamista, RECIBIDO = la empresa es el Deudor); operaciones: Desembolso y Devolución.
- Orden de la cadena de saldos de cuenta: fecha e id (el id desempata; siempre `orderBy: [{ fecha: 'desc' }, { id: 'desc' }]`).
- Tarjetas de crédito empresariales: cada tarjeta es una `CuentaCorriente` cuyo `TipoCuentaCorriente.esTarjetaCredito = true`, con cuenta contable 454611 (soles) / 454612 (dólares),
  `limiteCredito`, `diaCierre` y `diaPago`. El saldo negativo de la tarjeta es la deuda; disponible = límite + saldo (`obtenerSaldoCuenta`).
  Compra: pago normal de la CxP o gasto con la cuenta tarjeta (DEBE 421201 / HABER 454611, movimiento de caja reversible). Pago de la tarjeta: transferencia interna
  banco → tarjeta (DEBE 454611 / HABER banco). Intereses y comisiones que el banco carga a la tarjeta: Gastos Bancarios sobre la cuenta tarjeta (DEBE 673111 o 679401 / HABER 454611).
  No hay cronograma por compra: las cuotas se pagan con el monto del estado de cuenta. Un `PrestamoBancario` de tipo `esTarjetaCredito` no se desembolsa en caja.
  El saldo consolidado de caja excluye las tarjetas; su deuda, línea, disponible y fechas de cierre y pago se informan aparte (`tarjetasCredito`).
- Factoring de ventas: una cuota por factura (`CuotaPrestamo.cuentaPorCobrarId`), creadas en Préstamo Bancario con el vencimiento escrito por el usuario; el desembolso toma las facturas
  de las cuotas (un préstamo sin cuotas amarradas conserva la selección manual). El cobro del cliente cancela el capital de SU cuota; si MEGUI paga la cuota, vuelve a cartera solo esa factura.
  Servicio: `facturasCuotaPrestamo.service.js`. Interés descontado = `montoAprobado - montoDesembolsado` del préstamo.
- Factoring indirecto (compras): el proveedor cedió sus facturas a un banco; MEGUI las paga al banco. Es un `PrestamoBancario` de tipo `TipoPrestamo.esFactoringCompras` con banco y SIN cuenta corriente,
  una cuota por factura de compra (`CuotaPrestamo.cuentaPorPagarId`, todas de un mismo proveedor, sin detracción/retención/percepción), vencimiento escrito por el usuario, cuotas solo de capital (tasa 0 permitida).
  Servicios: `facturasCuotaPrestamo.service.js` (cuotas) y `factoringIndirectoPrestamo.service.js` (desembolso e intereses).
  DESEMBOLSO sin caja (Tesorería Pendientes → `DesembolsoFactoringIndirectoForm`): por factura, pago de CxP con medio FACTORING (sin movimiento, ligado al préstamo, con número de operación), CxP CANJEADA y asiento
  DEBE 421201/421202 (proveedor) / HABER 421203/421204 (banco); el préstamo pasa a DESEMBOLSADO. Las cuotas ya no se editan.
  PAGO de cuota: flujo normal de pago de cuotas, capital a 421203/421204 a nombre del banco (parcial permitido). REVERSIÓN: por operación en `/api/tesoreria/operaciones`; el motor reconoce las operaciones sin caja por los
  pagos de canje (`reversionOperacionCaja.service.js`) y bloquea si hay cuotas pagadas (revertir primero esos pagos).
  INTERESES: el banco los cobra al proveedor y el proveedor emite una factura (compra "INTERES FINANCIEROS") que se paga al proveedor como cualquier CxP y se enlaza con la cuota (`CuotaPrestamo.cuentaPorPagarInteresId`).
- Factoring de VENTAS con interés DIFERIDO (Continental; `interesDescontado = false`): el banco deposita el bruto y carga el interés días después con un importe que solo se conoce al cargarse (un solo importe por varias facturas).
  El pago de cuotas tiene `aplicarA` por cuota: AUTO (orden comisión, seguro, interés, capital), CAPITAL o INTERES; lo ya pagado se lleva por componente desde `PagoCuotaPrestamo`.
  "Solo interés" en este factoring es el cargo REAL: el monto reemplaza al interés aproximado de la cuota (`montoInteres`/`montoTotal`) y se asienta DEBE 673111 / HABER banco con la fecha del cargo. Pagar "Solo capital" recompra la factura sin esperar el cargo.
  PROVISIÓN (`provisionInteresFactoring.service.js`): a fin de mes, asiento sin caja DEBE 673111 / HABER pasivo elegido (por defecto 454911/454912) con el monto ingresado; el cargo del banco consume esa provisión (DEBE pasivo + DEBE 673111 por la diferencia). Se liga por el documento origen `PROV-INT-<préstamo>`; se anula solo si ningún cargo la consumió.
  Aviso en Tesorería Pendientes: `InteresesFactoringPendientesAlerta` (cuotas sin cargo de interés).
- Factoring INDIRECTO (compras, `esFactoringCompras`, que gana sobre `esFactoring` si el tipo tiene ambos): el interés de la cuota se paga con el capital contra 373101 y se devenga solo en el mismo pago (DEBE 673111 / HABER 373101, asiento sin caja ligado al movimiento).
- CESIÓN DE FACTORING ENTRE EMPRESAS RELACIONADAS (`cesionFactoringRelacionada.service.js`, tablas `CesionFactoringRelacionada` y `...Det`): si un factoring de ventas incluye facturas emitidas a otra empresa del mismo ERP (el RUC del cliente es el de una `Empresa`), el desembolso crea una cesión PENDIENTE
  (una por préstamo y empresa deudora) y vincula cada factura con su CxP en la deudora por RUC del proveedor y número de documento. La deudora ACEPTA (Tesorería Pendientes): en una transacción crea su factoring indirecto (una cuota por factura con el capital cedido; puede ser menor al saldo y el resto sigue por pagar a la cedente)
  y lo desembolsa sin caja (D 421201 / H 421203). Cuando la deudora paga la cuota al banco, la cedente cierra con `liquidarPorCobro` (aviso "pagada al banco por empresa relacionada"). Mientras la cesión está PENDIENTE no se paga al proveedor lo cedido (`validarFacturaNoCedida`).
  Reversión: la del desembolso de la cedente anula la cesión PENDIENTE o se bloquea si ya está ACEPTADA; la del desembolso de la deudora devuelve la cesión a PENDIENTE y elimina el préstamo que creó la aceptación (hooks en `reversionOperacionCaja.service.js`).
  Reporte: Contabilidad > Conciliación entre Relacionadas (submódulo `conciliacion-relacionadas`).
- Warrant (préstamo con garantía de mercadería en un AGD): NO tiene campo en `TipoPrestamo`; se reconoce por el id 15 del tipo "WARRANT" (`TIPO_PRESTAMO_WARRANT_ID` en `utils/warrant.constants.js`,
  `esPrestamoWarrant(prestamo)`; los pendientes devuelven `esWarrant`). Pasivo 454915 (soles) / 454916 (dólares), siempre por el BRUTO (capital + interés). Es el CASO E de `operacionPrestamo.service.js`.
  DESEMBOLSO: caja normal (DEBE banco / HABER 454915 por el capital) + asiento SIN caja con los intereses totales del cronograma (DEBE 373101 / HABER 454915); se rechaza si el cronograma no tiene intereses.
  PAGO DE CUOTA: capital e interés al DEBE de 454915 / HABER banco + asiento SIN caja de devengo del interés imputado en ese pago (DEBE 673111 / HABER 373101). Seguro, comisión y mora como en un préstamo estándar.
  Los asientos sin caja se ligan al movimiento de caja de la operación, por eso la reversión por operación los elimina sin lógica propia. Servicio: `warrantPrestamo.service.js` (solo arma los asientos; `crearAsiento` los crea).
  Pendiente (otro módulo): traslado de mercadería al AGD y reingreso en Almacén (DEBE 281101 / HABER 201111 y viceversa).
- Movimientos de rendición sin proceso (p. ej. gerencia): origen TESORERÍA (módulo con modelo `DetMovsEntregaRendir`) y el propio id; al generar la compra pasa a COMPRAS + id de la OC.
  Su unidad de negocio es la marcada `UnidadNegocio.esGastosGenerales`.

## Esquema de base de datos (PROHIBIDO modificar: solo lo hace el usuario)
- NUNCA editar `prisma/schema.prisma`, NUNCA crear ni ejecutar migraciones (`prisma migrate`, `db push`, SQL de estructura). Solo el usuario modifica el esquema.
- Si un cambio necesita un campo o modelo nuevo: proponerlo por escrito (modelo, campo, tipo, valor por defecto y línea donde iría), esperar a que el usuario lo aplique y migre, y recién entonces implementar el código que lo usa.
- Aunque el usuario diga "implementa todo", el esquema sigue siendo solo del usuario.

## Fechas (CRÍTICO: error grave ya cometido, no repetir)
- Frontend: toda fecha que se envía al backend para guardarse (fecha de operación, pago, desembolso, emisión, vencimiento, etc.)
  se envía con `fecha.toISOString()` (medianoche local). NUNCA como texto `YYYY-MM-DD`, ni con `aISO`/`toISOString().split("T")[0]`/`slice(0, 10)`:
  el servidor lo interpreta como UTC y en Perú (UTC-5) la fecha retrocede un día en movimientos, asientos y saldos.
- El formato `YYYY-MM-DD` solo se permite para CONSULTAS (p. ej. tipo de cambio SUNAT), nunca para datos que se persisten.
- Al crear cualquier formulario o diálogo nuevo con fechas: copiar el patrón de `OperacionPrestamoForm.jsx` (`fecha.toISOString()`) y
  revisar TODOS los campos de fecha del payload antes de dar el trabajo por terminado.
- Backend: los cálculos por fecha de los módulos de letras usan UTC (`getUTC*`); una fecha ISO de medianoche local cae en el mismo día UTC.

- LIQUIDACION DE IMPUESTOS (`liquidacionImpuesto.service.js`, Contabilidad): IGV y pago a cuenta de Renta por empresa y periodo (BORRADOR > APROBADA). Ventas = PreFacturas facturadas fiscales (Registro de Ventas; NC restan; exportaciones, exoneradas e inafectas = no gravadas); compras = Registro de Compras del periodo (regla de detraccion) por tasa 18 / 10.5; retenciones de IGV = Retencion de ventas sin aplicar (comprobantes completos).
  IGV = IGV ventas - IGV compras - credito anterior - retenciones; Renta = (B.I. gravadas + no gravadas) x % vigente (PorcentajeRentaEmpresa) - retenciones - pagos anticipados - saldo a favor. Redondeo SUNAT a soles enteros (Res. 025-2000: primer decimal >= 5 sube) SOLO al tributo. Los saldos a favor se arrastran de la liquidacion aprobada anterior.
  Aprobar crea solo DEUDA (sin asiento) con el tipo de deuda tributaria activo cuya cuenta es 401111 (IGV) / 401711 (Renta), vence segun CronogramaVencimiento, usa el IGV de compras (declararPeriodoRegistroCompras) y marca las retenciones aplicadas. Reabrir exige deudas sin pagos y sin liquidacion posterior aprobada. Permisos: submodulo liquidacion-impuestos (aprobar = aprobar, reabrir = reactivar).

- LIQUIDACION DE PESCA CONSUMO (`liquidacionPescaConsumo.service.js`): el petroleo y la katana se valorizan POR FAENA (tabla `LiquidacionPescaConsumoFaena`: precioGalonPetroleo y precioKatanaPorKg editables). Prioridad del precio de cada faena: el editado en esa faena > el editado a nivel de liquidacion (aplica a todas) > el de la faena (galon de la faena; katana = precio promedio por kg de lo que descargo). Los kg de katana del rango de TN de la embarcacion se reparten entre las faenas segun sus kg descargados (la ultima toma el resto). Pantalla: `LiquidacionEmbarcacionDialog.jsx`, tabla "Precios por faena".

- LIQUIDACION DE PESCA CONSUMO PARCIAL: se liquida por partes. `LiquidacionPescaConsumo.esParcial = true` = parcial (sin katana ni numero; sus faenas son las filas de `LiquidacionPescaConsumoFaena` y sus gastos/adelantos las de `LiquidacionPescaConsumoMovimiento`); `esParcial = false` = la FINAL de la embarcacion (una sola, validada en el servicio): suma las parciales mas lo que ninguna incluyo y agrega la KATANA (premio final, una vez con las TN totales). Una faena y un gasto pertenecen a una sola liquidacion. Los gastos y adelantos se leen de `DetMovsEntregaRendir` (modulo PESCA DE CONSUMO buscado por nombre, `documentoOrigenId` = id de la novedad, de la embarcacion, marcados para liquidacion de tripulantes y validados por Tesoreria); `DetMovsEntRendirPescaConsumo` esta en desuso y no se usa; tampoco `DetMovsEntregaRendir.embarcacionId` (la embarcacion se identifica por su activo, `activoAfectoId` = `Embarcacion.activoId`). GASTOS URGENTES (origen COMPRAS o TESORERIA, sin asignacion) son candidatos de una parcial: al guardarla pasan a PESCA DE CONSUMO + id de la novedad + activo de la embarcacion (tambien `OrdenCompra.activoAfectoId` y las lineas del asiento que llevaban el activo anterior; el movimiento de caja no se toca). `LiquidacionPescaConsumoMovimiento` guarda lo anterior (`origenReasignado`, `...Anterior`) y quitar el gasto de la parcial o eliminarla lo restaura; no se cambia activo en asientos de periodo cerrado.

## Datos insertados por SQL (CRITICO: errores ya cometidos, no repetir)
- La base de PRODUCCION es SQL_ASCII: una tilde enviada desde un cliente con otra codificacion queda como bytes invalidos en UTF-8 y rompe las consultas (se cayeron /modulos-sistema y /submodulos-sistema).
- Todo script SQL, seed o dato de catalogo que se entregue va en MAYUSCULAS y SIN TILDES (ni enie: usar N), 100 % ASCII; nunca escapes U&, tildes ni caracteres no ASCII. Aplica a nombres, descripciones, glosas y mensajes del script. Solo las rutas y claves tecnicas conservan su formato (por ejemplo conciliacion-relacionadas).
- NO crear archivos .sql en disco sin autorizacion explicita del usuario: los scripts SQL se entregan en el chat, listos para copiar y pegar.

## Forma de trabajo
- Producción crítica: no ejecutar verificaciones innecesarias; sí probar con rollback cuando se toquen flujos contables.
- Cuando el usuario pida aplicar una corrección (o confirme "procede"), se aplica directamente en los archivos, sin volver a pedir aprobación.
- Todo código nuevo o modificado lleva comentarios profesionales que expliquen el porqué (no el qué): reglas contables, convenciones copiadas de otros servicios, casos límite.

## Componentes genéricos (estándar permanente, definido por el propietario)
- En TODA pantalla, ficha, diálogo y lista nueva o modificada se usan SIEMPRE los componentes genéricos ya implementados (costaron mucho tiempo y dinero); nunca se reemplazan por controles sueltos ni se duplican.
- Asientos contables: la ficha de creación/edición (`src/components/contabilidad/asientoContable/`: `AsientoContableForm`, `DetalleDialog`, `useAsientoLogic`) y su lista (`src/pages/contabilidad/AsientoContable.jsx`) usan los genéricos: `PlanCuentaContableSelector` para la cuenta contable (devuelve `onChange(id, cuenta)`), `EntidadComercialSelector`, `CentroCostoSelector`, `AuditoriaDialog`, `CrearEntidadComercialButton`, etc. Antes de agregar un campo, buscar su selector o componente genérico en `src/components/common/`.
- Genéricos más usados: `PlanCuentaContableSelector`, `CuentaCorrienteSelector`, `TipoMovimientoSelector`, `EmpresaSelector`, `PDFDocumentManager` / `PDFGeneratedUploader` / `PDFActionButtons`, `TemporaryPDFViewer` / `TemporaryExcelViewer`, `AplicarAnticiposPanel`, `AprobacionGerenteDialog`, `IrACxCEditar` / `IrACxPEditar` / `IrAPreFacturaEditar` / `IrAOrdenCompraEditar`, `EstadoCuentaProveedorDialog`, `BooleanToggleButton`, `AuditoriaDialog`.
