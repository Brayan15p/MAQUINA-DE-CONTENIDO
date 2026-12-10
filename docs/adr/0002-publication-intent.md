# ADR 0002 — Intención estable, huella de aprobación y envíos ambiguos

Fecha: 2026-12-10 · Estado: aceptada · Corrige el defecto de V3 (`account + version + slot`)

## Decisión
1. **Identidad estable** `(account_id, content_id, purpose)`, con restricción UNIQUE.
   Reprogramar o editar actualiza la misma fila (revision + 1); nunca crea un duplicado.
   Una republicación aprobada explícitamente usa otro `purpose`.
2. **Huella de aprobación** = SHA-256 del JSON canónico de cuenta, contenido, payload
   exacto y ventana. Una aprobación se guarda contra esa huella; cualquier cambio la
   anula sin tocarla. Aprobar exige presentar la huella que el revisor vio.
3. **Dispatcher**: vuelve a verificar kill switch, huella, aprobación y ventana en el
   momento de enviar. Marca `submitting` y hace commit *antes* de la llamada externa.
4. **Ambigüedad**: timeout tras enviar, excepción del adaptador o lease vencido en
   `submitting` ⇒ `unknown` + outbox en cuarentena. Nunca se reintenta solo.
   `reconcile` consulta la plataforma por la clave de idempotencia; si no encuentra
   nada, solo `operatorResubmit` (humano, tras `reconcile.not_found`) puede reenviar.
5. **Fencing**: cada lease incrementa `fence`; un worker que perdió su lease no puede
   escribir el resultado (queda como evidencia `dispatch.stale_result`).
6. **Reintentos** solo para errores que el adaptador garantiza como *no aceptados*
   (429/5xx antes de aceptar), con backoff exponencial con jitter y presupuesto finito.
7. **Dry-run por defecto**. Un adaptador real se habilitará por cuenta, tras verificar
   sus permisos y cuotas (I02) y con autorización explícita.

## Límites conocidos
- Las aprobaciones son registros en la base, no firmas criptográficas. Falta autenticación.
- La exactitud de la reconciliación depende de que cada plataforma permita buscar por
  clave de idempotencia; donde no exista, la búsqueda será heurística y lo indicará.
