# Content OS (Máquina de Contenido)

Sistema operado por software para investigar, crear, verificar, distribuir y aprender
con contenido, sin perder la voz humana del creador. Arquitectura de referencia:
**Content OS V4** (`docs/backlog.md`).

## Estado actual

Primera pieza construida: **el plano de control de publicación**, la parte donde un
error cuesta reputación (publicar algo no aprobado, publicar dos veces, gastar sin límite).

| Capacidad | Backlog | Estado |
|---|---|---|
| Intención de publicación estable + huella de aprobación | I05 | ✅ probado en Postgres |
| Outbox transaccional, leases con fencing, reconciliación | I05 / I07 | ✅ probado |
| Reservas de presupuesto atómicas | I06 | ✅ probado (sin scheduler/colas justas aún) |
| Kill switch global y por cuenta | — | ✅ probado |
| Ledger de eventos append-only | — | ✅ probado |
| Adaptador **dry-run** por defecto (sin red) | — | ✅ |
| CIR + grafo de activos con caché por contenido y linaje | I03 | ✅ probado, render real con ffmpeg |
| Ledger de evidencia y derechos, puerta de publicación | I04 | ✅ probado |
| QC de medios como puerta de publicación | I08 | ✅ probado con muestra de defectos |
| CI en cada PR | I12 | ✅ GitHub Actions |
| End-to-end: 1 grabación → 1 post, 3 clips, 1 carrusel | I10 | ✅ (ADR 0007) |
| Adaptadores reales, benchmarks | I02, I13… | ⏳ pendiente |

Nada publica en redes reales. No hay adaptador real implementado.

## Ejecutar

Requiere Node ≥ 22, PostgreSQL ≥ 14 y ffmpeg ≥ 6 (con libass y libfreetype).

```bash
npm install
```

```bash
createdb content_os_test
```

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5432/content_os_test npm test
```

Demo de producción (sin base de datos ni red): una grabación sintética → video 16:9 y 9:16,
y luego una edición que solo vuelve a renderizar lo que cambió.

```bash
npx tsx scripts/demo-render.ts demo-output
```

La suite borra y recrea el esquema `public`, por eso se niega a correr contra una base
cuyo nombre no termine en `_test`.

## Estructura

```
migrations/            SQL versionado (esquema e invariantes en la base)
src/lib/               pool, transacciones, migrador, hash canónico
src/control-plane/     intents, aprobaciones, dispatcher, presupuesto, kill switch
src/production/        CIR, grafo de activos, motor incremental, renderer ffmpeg
scripts/               demos ejecutables
src/quality/           QC de medios: formato, señal, área segura, contraste, subtítulos
src/provenance/        evidencia, afirmaciones, derechos y puerta de publicación
src/distribution/      contrato de adaptadores de plataforma + DryRunAdapter
test/                  pruebas contra Postgres real, incl. concurrencia y fallos
docs/adr/              decisiones de arquitectura
```

## Flujo de una publicación

```
upsertIntent ─► approve(hash visto) ─► enqueue ─► Dispatcher
   (draft)        (approved)          (queued)      │ re-verifica kill switch, hash, aprobación, ventana
                                                    ▼
                                              submitting (commit ANTES de llamar a la red)
                    ┌───────────────┬───────────────┼────────────────┐
                confirmed      retryable        permanent        ambiguous / crash
                               (backoff,         failed           unknown → reconcile
                                finito)                            → operador decide
```
