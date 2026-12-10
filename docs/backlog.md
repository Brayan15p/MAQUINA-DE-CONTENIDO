# Backlog industrial (Content OS V4)

Fuente: addendum V4 del 2026-12-09. ✅ hecho y probado · 🟡 parcial · ⏳ pendiente.

| ID | Entrega | Estado |
|---|---|---|
| I01 | Línea base: 5 sesiones manuales con registro de tiempo y costo | ⏳ requiere al creador |
| I02 | Registro de capacidades por cuenta (scopes, formatos, cuotas, tokens) | ⏳ |
| I03 | CIR + DAG de activos con caché por hash | ✅ re-render sin cambios = 0; un cambio invalida solo descendientes; ffmpeg real |
| I04 | Ledger de evidencia y derechos | ✅ afirmaciones factuales con fuente obligatoria; derechos vencidos o revocados bloquean todo lo que desciende de la fuente |
| I05 | Outbox Postgres + intención estable | ✅ |
| I06 | Presupuesto y scheduler | 🟡 reservas atómicas listas; faltan prioridades, deadlines y colas justas |
| I07 | Inyección de fallos | 🟡 crash de worker, 429/5xx, timeout tras aceptar, excepción; faltan revocación de token, evento duplicado, archivo corrupto |
| I08 | Media QC (ffprobe, overflow, contraste, clipping, sync) | ✅ 8 verificaciones, muestra de referencia con defectos inyectados, bloquea la publicación |
| I09 | Calidad editorial (30 → 100+ ejemplos, holdout, revisión ciega) | ⏳ requiere etiquetado humano |
| I10 | End-to-end: 1 grabación → 3 clips, 1 carrusel, 1 post (mock) | ✅ `runEpisode`: 1 grabación → 1 post + 3 clips verticales + 1 carrusel de 4 slides → 3 cuentas (5 intenciones estables), cada salida con QC, derechos y afirmaciones, guardada en `episode_outputs` y visible en la consola; despacho dry-run idempotente; sin derechos se bloquea todo; retractar evidencia marca corrección en las 5 (ADR 0007) |
| I11 | Piloto real en 3 cuentas | ⏳ requiere autorización explícita |
| I12 | Release gates, CI, rollback, flujo de corrección | 🟡 CI en GitHub Actions (Postgres + ffmpeg) en cada PR; consola de operación de solo lectura (Vercel + Neon); faltan rollback y flujo de corrección |
| I13 | Benchmark 100/1k/10k trabajos sintéticos | ⏳ |
| I14 | Recuperación ante desastres | ⏳ |
| I15 | Aprendizaje de crecimiento preregistrado | ⏳ |
