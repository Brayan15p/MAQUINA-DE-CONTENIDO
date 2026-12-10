# ADR 0005 — QC de medios como puerta de publicación

Fecha: 2026-12-10 · Estado: aceptada · Backlog I08

## Decisión
Cada composición pasa por estas verificaciones (`src/quality/`) antes de poder publicarse:

| Verificación | Cómo | Severidad |
|---|---|---|
| Formato | ffprobe: dimensiones, h264, yuv420p, fps, aac, duración ± 0,25 s contra el CIR | error |
| Audio saturado / demasiado bajo | volumedetect: pico ≥ −0,1 dB; media < −35 dB | error |
| Silencio largo | silencedetect > 1,5 s | aviso |
| Imagen negra | blackdetect > 0,5 s (umbral bajo para no confundir un fondo navy) | error |
| Imagen congelada | freezedetect > 4 s (más que cualquier título) | aviso |
| Texto fuera del área segura / ilegible | se lee el fotograma real en gris y se mide la caja del texto frente al fondo conocido; margen 5 %; altura mínima 2,5 % | error |
| Contraste | WCAG 2.x ≥ 4,5:1 entre los tokens de texto y de fondo | error |
| Subtítulos | ≤ 20 caracteres/s, ≥ 0,7 s en pantalla, sin solaparse, dentro del clip; líneas > 42 caracteres | error / aviso |

- Los resultados se guardan inmutables en `media_qc` por `(artifact_key, qc_version)`. Cambiar un
  umbral obliga a subir `QC_VERSION`, y los resultados viejos dejan de contar.
- `qcGuard` en el despachador: una composición sin un QC aprobado de la versión vigente no se publica.
- La muestra de referencia se genera en las pruebas: un clip bueno y uno por cada defecto
  (saturado, mudo, negro, congelado, formato incorrecto, título desbordado). Cada defecto debe
  ser detectado por exactamente su verificación.

## Por qué así
Al generar la primera demo encontré a ojo subtítulos gigantes y un título que se salía del
cuadro, y las pruebas funcionales pasaban igual. Una verificación sobre los píxeles reales
habría detectado ambos. VMAF no se usa todavía: mide la fidelidad frente a una referencia, y aquí
el problema típico es de composición, no de compresión.

## Límites conocidos
- La detección de texto exige conocer el color de fondo, así que hoy solo aplica a los títulos.
  Los subtítulos sobre video se validan en el texto (legibilidad), no en los píxeles.
- La sincronía de subtítulos se valida contra los tiempos de la transcripción, no contra el
  audio real (eso exige alineación forzada, p. ej. WhisperX).
- Los umbrales son valores iniciales razonables, no calibrados con revisión humana (I09).
