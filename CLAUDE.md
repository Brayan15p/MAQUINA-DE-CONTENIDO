# Content OS — instrucciones para Claude Code

## Comandos
- Tests: `DATABASE_URL=postgres://postgres:postgres@localhost:5432/content_os_test npm test`
  (Postgres local; la suite recrea el esquema y solo corre contra bases `*_test`).
- Typecheck: `npm run typecheck`

## Reglas no negociables
- Nunca publicar en una red real. El único adaptador habilitado es `DryRunAdapter`.
  Añadir uno real exige autorización explícita del usuario por cuenta.
- Ningún cambio puede debilitar las invariantes de `docs/adr/0002-publication-intent.md`.
  Si una prueba de `test/dispatcher.test.ts` falla, se arregla el código, no la prueba.
- Todo `Dispatcher` de producción lleva `guards: [provenanceGuard, qcGuard]`. Sin derechos
  vigentes, con afirmaciones factuales sin respaldo o sin QC aprobado no se publica (ADR 0004, 0005).
- Cambiar un umbral de QC exige subir `QC_VERSION`. No se relaja un umbral para que pase una prueba.
- No reintentar automáticamente un resultado ambiguo. Ante la duda: `unknown` + reconciliar.
- Invariantes de seguridad en la base (constraints/triggers) además del código.
- No editar migraciones ya aplicadas; crear una nueva `migrations/NNN_*.sql`.
- Ninguna funcionalidad se declara terminada sin pruebas ejecutadas.
- Dependencias nuevas solo con justificación en un ADR.

## Convenciones
- TypeScript estricto, ESM, `node:test`. Dinero en micros (`bigint`).
- Cada transición de estado registra un evento en `events` (append-only).
- Decisiones relevantes → `docs/adr/NNNN-titulo.md`. Progreso → `docs/backlog.md`.
