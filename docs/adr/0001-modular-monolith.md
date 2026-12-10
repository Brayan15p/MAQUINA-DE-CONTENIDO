# ADR 0001 — Monolito modular en TypeScript + Postgres

Fecha: 2026-12-10 · Estado: aceptada

## Contexto
V4 describe siete planos (inteligencia, creativo, producción, calidad, distribución,
comunidad, ingresos). Todavía no hay demanda validada ni volumen medido.

## Decisión
- Un solo proceso desplegable, con módulos por plano (`src/<plano>/`) y límites explícitos.
- Postgres como fuente de verdad: estado, outbox, ledger, presupuestos. Las invariantes
  críticas viven en la base (UNIQUE, CHECK, triggers), no solo en el código.
- Cola: tabla `outbox` con `FOR UPDATE SKIP LOCKED`. Se adoptará pg-boss o Temporal
  solo cuando un benchmark (I13) muestre que esto no alcanza.
- Workers de media en Python se añadirán como procesos separados que leen la misma base.
- Dependencias de runtime: solo `pg`.

## Consecuencias
Operación simple y transacciones reales. El límite de escala es una sola instancia de
Postgres; se medirá antes de cambiarlo.
