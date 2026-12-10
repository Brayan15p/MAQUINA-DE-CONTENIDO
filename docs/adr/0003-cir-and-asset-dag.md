# ADR 0003 — CIR, grafo de activos y caché por contenido

Fecha: 2026-12-10 · Estado: aceptada · Backlog I03

## Decisión
- **CIR** (`src/production/cir.ts`): una pieza de contenido independiente del formato de salida.
  Las fuentes se referencian por el SHA-256 de sus bytes, nunca por ruta. La validación
  devuelve todos los problemas de una vez.
- **DAG** (`src/production/dag.ts`): source → transcript → captions(escena) → escena@perfil →
  composición@perfil. La clave de cada nodo = hash(tipo, versión del renderer, receta, claves
  de entrada). El id de la escena no forma parte de la receta: dos escenas idénticas, aunque
  sean de contenidos distintos, comparten el artefacto.
- **Motor** (`src/production/engine.ts`): recorre el plan en orden topológico, omite toda
  clave ya guardada, escribe en un archivo temporal y lo renombra (nunca queda un archivo
  parcial bajo una clave válida) y verifica el hash de cada fuente antes de usarla.
- **Linaje** en Postgres (`artifacts`, `artifact_inputs`): una consulta recursiva responde
  «¿qué salidas dependen de esta grabación/clip?». Es la base de I04 (revocar derechos) y
  del flujo de corrección.
- **Renderer local con ffmpeg** (`src/production/ffmpeg-renderer.ts`): recortes con
  reencuadre, subtítulos quemados con un script ASS del tamaño exacto del cuadro, títulos y
  concatenación. No se adopta OpenTimelineIO ni Remotion todavía: el CIR cubre los casos
  actuales y se revisará cuando haya transiciones o líneas de tiempo multipista.

## Límites conocidos
- Las visualizaciones de datos no están implementadas en el renderer (falla explícitamente).
- Los títulos se ajustan con una heurística de ancho; un motor de layout real llega con I08.
- La transcripción es un punto de extensión (`Transcriber`); en pruebas es un fixture.
  Producción: worker de faster-whisper.
- Las fuentes del sistema afectan los píxeles: el archivo de fuente debe fijarse en los
  design tokens (`fontFile`) y su cambio implica nueva versión de tokens.
- Dos ejecuciones concurrentes pueden renderizar el mismo nodo a la vez; el resultado es
  correcto (put idempotente, rename atómico), pero se gasta cómputo. Habrá deduplicación
  con leases cuando el render corra en workers (I06/I13).
