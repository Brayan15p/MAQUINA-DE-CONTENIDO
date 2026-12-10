# ADR 0004 — Ledger de evidencia y derechos como condición de publicación

Fecha: 2026-12-10 · Estado: aceptada · Backlog I04

## Decisión
- **Evidencia** (`evidence`): cada pieza se puede localizar (URI o hash de bytes). Retractarla
  es un registro nuevo (`evidence_retractions`), nunca un borrado.
- **Afirmaciones** (`claims`) por versión de contenido, de tipo `factual`, `opinion` o
  `prediction`. Una afirmación factual sin evidencia viva y sin localizador (página, filas,
  minuto) se rechaza al registrarla.
- **Derechos** (`rights_grants`) sobre el SHA-256 de cada fuente: titular, licencia,
  plataformas, uso comercial y ventana de validez. **Denegar por defecto:** si no hay una
  licencia que cubra el uso, no se publica. Los términos son inmutables (trigger); solo se
  puede revocar, una vez y con motivo.
- **Puerta de publicación** (`provenanceGuard`): el despachador la evalúa dentro de la
  transacción de envío, después de la aprobación. Sube por el linaje de I03 desde cada
  medio del payload hasta sus fuentes y exige derechos vigentes para la plataforma de la
  cuenta y el instante actual. Además, ninguna afirmación factual de
  `payload.contentVersion` puede estar sin respaldo. Si algo falla, la intención vuelve a
  borrador y necesita una aprobación nueva.
- **Propagación**: revocar un derecho o retractar una evidencia retira en la misma
  transacción las intenciones aún no enviadas. Las ya publicadas quedan marcadas con
  `provenance.correction_required` y las que están en vuelo con `provenance.review_required`.
- El vencimiento por tiempo no necesita ningún evento: la puerta lo evalúa en cada envío.

## Convención de payload
`payload.media` = claves de artefactos (`sha256:<hex>` o `<hex>`); `payload.contentVersion` =
versión del CIR; `payload.commercial = false` solo para usos no comerciales declarados
(si no se indica, el uso se trata como comercial).

## Límites conocidos
- Al revocar, la propagación inmediata se omite si queda otra licencia vigente sobre la fuente,
  aunque cubra otras plataformas. La puerta en el envío sigue siendo la autoridad final.
- La puerta no verifica si una afirmación es verdadera: solo exige que esté respaldada y
  localizada. La verificación factual del contenido es humana (I09).
- No hay alertas de vencimiento próximo todavía.
