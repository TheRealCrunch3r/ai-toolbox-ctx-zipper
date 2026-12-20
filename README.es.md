<div align="center">
<a href="README.md">English</a> · <a href="README.de.md">Deutsch</a> · <b>Español</b> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a><br/>
<h1>Ctx-Zipper — Compactación de contexto in situ para LLMs locales en LM Studio</h1><hr/>
<b>La mitad de compactación del setup de dos plugins.</b> `ai_toolbox` provee las herramientas (117); este plugin posee el bucle de predicción y compacta el contexto <b>in situ</b>, para que un chat siga funcionando más allá del muro del límite de contexto.<br/>Compactación reversible · cortes seguros que nunca separan pares de herramientas · resúmenes amigables con la KV-cache — todo local, sin nube.
<br/><a href="#"><img src="https://img.shields.io/badge/version-v0.1.5-2f80ed?style=plastic" alt="version v0.1.5"/></a> <a href="#operación-solo-este-plugin-solo"><img src="https://img.shields.io/badge/tools-2%20offered-7c3aed?style=plastic" alt="tools 2 ofrecidos — recall y uso en sesiones reales"/></a> <a href="#"><img src="https://img.shields.io/badge/tests-215%20green%20%C2%B7%2022%20suites-3fb950?style=plastic" alt="tests 215 verdes · 22 suites"/></a> <a href="#"><img src="https://img.shields.io/badge/LM%20Studio-plugin-e84393?style=plastic" alt="plugin de LM Studio"/></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/TheRealCrunch3r/ai-toolbox-ctx-zipper?style=plastic" alt="licencia MIT (verificada en vivo desde LICENSE)"/></a> <a href="#"><img src="https://img.shields.io/badge/runtime-Node%20%E2%89%A5%2020-83cd29?style=plastic&logo=node.js" alt="runtime Node ≥ 20"/></a><br/>
<b>Documentación:</b> <a href="DOCUMENTATION.md">Documentation</a> · <a href="QUICK_START.md">Quick Start</a> · <a href="ARCHITECTURE.md">Architecture</a> · <a href="SETTINGS_REFERENCE.md">Settings Reference</a> · <a href="CHANGELOG.md">Changelog</a><br/>
<a href="CONTRIBUTING.md">Contributing</a> · <a href="SECURITY.md">Security</a> · <a href="GLOSSARY.md">Glossary</a><br/>
<br>
<b>🚀 Instalación fácil:</b> <code>npm run install-plugin  (lms dev --install -y)</code> O copia la carpeta <b>dist/</b> al directorio de plugins de LM Studio<br/>
</div>

`v0.1.5` · `215 tests verdes (22 archivos)` · `5 idiomas` · `MIT` · `Node 20+` · companion de [`ai_toolbox` v1.9.27](https://github.com/TheRealCrunch3r/ai-toolbox)

## Highlights

- **Compactación in situ que mantiene vivo el chat** — los prompts se comprimen más allá del muro del límite de contexto; los cortes seguros nunca separan una petición de herramienta de su resultado, y los resúmenes son amigables con la KV-cache.
- **Canal de pins literal (`📌 PIN:`)** — las reglas permanentes viajan a cada prompt *byte-exacto*, intactas ante cualquier llamada de resumen.
- **Herramienta de recuperación `zipper_recall`** — el modelo puede buscar en el archivo descargado de esta conversación a mitad de turno, en vez de depender de la suerte léxica por post.
- **Hojas de hechos de adjuntos + `get_context_usage`** — cada adjunto se destila en hechos literales (números, rutas, identificadores) al primer encuentro y se cachea por hash de contenido; tras la compactación el modelo conserva esos hechos, y puede preguntarle al plugin qué tan llena está realmente su ventana.
- **Estado estructurado + telemetría never-refetched** — las notas consolidadas conservan decisiones/rutas/preguntas abiertas, y el plugin mide qué contenido descargado volvió realmente.
- **Ajuste empírico de fábrica** — reserva configurable del presupuesto de herramientas (`toolReservePercent`) más un log rodante de resultados de compactación (JSONL), para calibrar umbrales por modelo con cifras reales; la rueda braille ambiental muestra el progreso del resumen en vivo en el banner.
- **Comandos de hashtag (`#compact` `#compress` `#usage`)** — compactación forzada a demanda y un informe medido de la ventana, ambos respondidos localmente sin llamada al modelo: cada cifra está medida esta ronda o es una negativa honesta — nunca una estimación.

## Rol en el setup

- `pullHistory()` entrega una **copia** del historial del chat; este plugin decide qué alcanza realmente al modelo (`source.respond` / `source.act`). La UI sigue mostrando cada mensaje — solo se acorta el prompt. Eso hace posible "continuar después del cañón", a diferencia del modo observador de ai_toolbox (ContextGuard).
- Los cortes seguros nunca separan una petición de herramienta de su resultado; la cola se presupuesta en **tokens**, no en mensajes; resúmenes por chunks con caché de hash de contenido + prefijo estable (amigable con la KV-cache).

## El dividido en concreto — por qué dos paquetes

El núcleo de LM Studio prohíbe tools-provider y `predictionLoopHandler` dentro de *un* plugin (crash de arranque, verificado 21.08.). Así que el trabajo está separado:

**Este plugin (Ctx-Zipper):** el hook del SDK `predictionLoopHandler` se dispara en cada iteración del bucle de generación — incluidas las llamadas intermedias al modelo de una ronda de herramientas en curso. Solo ahí la compactación puede surtir efecto *dentro* de una sesión, antes de que el host pare en seco en el límite de ventana (evidencia LOG_1: FULL STOPs en 128.247 / 130.205 / 131.855 tokens). Salvo sus dos ayudantes propios — `zipper_recall` y `get_context_usage`, ofrecidos solo junto a una sesión de herramientas real — el plugin no aporta nada más: `startToolUseSession` deja pasar herramientas ajenas en tiempo de ejecución.

**ai_toolbox:** entrega los esquemas de herramientas (medido: 6 esquemas = +64.725 caracteres ≈ 17–18k tokens estimados de overhead puro), limita resultados gigantes individuales con un governor (preservación de forma, presupuesto de turno compartido) y proyecta la densidad exacta de overhead en su umbral de puerta (90 % en vez de 95 %). TIER-2 gobierna las rutas de respaldo.

Desde el 13.12 el bucle además **publica sus cifras de tokens medidas** en un archivo relay sellado (puente de conteo exacto), para que los guardas de ai_toolbox operen con cifras MEDIDAS cuando este plugin está instalado — su rutina de estimación queda solo como respaldo standalone.

## Operación solo (este plugin solo)

Sin ai_toolbox esto es un compresor de contexto independiente de pleno derecho: los cortes seguros nunca separan petición/resultado de herramienta, la cola se presupuesta literalmente en tokens, errores ruidosos en vez de recorte silencioso. Los usuarios que no necesitan herramientas reciben todo el conjunto de funciones.

Con herramientas (de cualquier fuente) quedan dos limitaciones frente a la operación de dos plugins:

1. **Sin governor fino:** `maxToolResultTokens` solo cubre de forma aproximada resultados gigantes individuales; la preservación de forma con presupuesto de turno compartido viene de ai_toolbox.
2. **Umbral honesto integrado:** desde la parte 2 de la contabilidad exacta (13.12), la medición cuenta los esquemas de herramientas ofrecidos exactamente mediante la superficie de plantilla del SDK (`applyPromptTemplate({ toolDefinitions })`, verificado contra el SDK 1.5.0) — no hacen falta una constante de proyección ni `toolSchemaReserveTokens`. Si una plantilla rechaza las definiciones, las cifras se marcan como schema-blind (aviso naranja audible en el tercer rechazo consecutivo) y la reserva conservadora aplica entonces — nunca infrareportado en silencio.

## Ajustes recomendados (qwen3.8-27b@q4_k_m, ventana 128k)

**Scope (desde el 11.12):** cada campo se registra **a nivel de aplicación** (`withGlobalConfigSchematics`, el patrón Opción-A de ai_toolbox) — un valor compartido en todos los chats y reinicios, leído mediante `getGlobalPluginConfig`. Los valores guardados bajo el registro antiguo por-chat NO migran; los campos arrancan con los valores por defecto hasta que se toquen de nuevo.

Los ocho campos con rangos, defaults y recomendaciones → **[SETTINGS_REFERENCE.md](SETTINGS_REFERENCE.md)**. Las cifras clave: `triggerPercent` **0.6** · `keepRecentTokens` **6000** · `chunkTokens` **16000** · `stagedCompaction` **activo** · `maxToolResultTokens` **4000–8000** · `vaultPath` vacío (archivo en disco opt-in) · `showStatus` / `showStats` **activos**.

## Compactación reversible
La pipeline mantiene un único orden: **archivar primero, descargar segundo, resumir al final.** Cada etapa escribe lo que la siguiente lee — el chat siempre puede restaurarse, incluso mucho después de haber crecido más allá de su ventana.
1. **Archivo literal** (`archiveStore`): cada mensaje compactado se añade a un log JSONL bajo el área de datos del plugin (`.context-zipper-archive\`) y se deduplica por `index`/`seq`. Ese log es la única fuente de verdad para deshacer y restaurar; las entradas corruptas o incompatibles se descartan, nunca se mezclan en el chat.
2. **Descarga de herramientas** (`toolOffload`): resultados de herramientas por encima de 8000 bytes salen del contexto antes de la medición — escritos como `<hash>.txt`, reemplazados por un puntero con vista previa. El hash de contenido es el nombre del archivo: contenido idéntico colapsa en una copia, y dos chats distintos que leen los mismos bytes comparten un archivo en vez de duplicarlo.
3. **Resumen** (`compaction`): resume solo lo que sobrevivió al archivo y la descarga, midiendo contra lo que realmente se enviará — así "¿por qué esto sigue compactándose?" deja de ser una pregunta que valga la pena hacerse.

**Retención:** el store de descargas (.context-zipper-offload\) tiene tope de 50 MiB; cuando la siguiente escritura lo rebasa, sale primero el archivo con el `mtime` más viejo, y cada eliminación queda registrada (`Retention:` en el log del servidor) en vez de desaparecer en silencio. El archivo de transcripción literal lleva el mismo techo de 50 MiB por conversación — pero porque sus registros son la única copia literal de "lo que realmente se dijo", un store pasado de tope nunca se poda: el archivado se pausa para ese chat, y la línea de estado reporta `archive paused at the 50-MiB cap` hasta que vuelve a envejecer por debajo. Notas completas de comportamiento → [DOCUMENTATION.md](DOCUMENTATION.md).

## Inicio rápido (2 minutos)

1. **Instalar** — `npm run install-plugin` desde este repo, o copia la carpeta construida al directorio de plugins de LM Studio
2. **Configurar** — los defaults ya son el preset recomendado; toca solo `vaultPath` si quieres archivos en disco → [QUICK_START.md](QUICK_START.md)
3. **Chatear** — observa el footer de estadísticas y la línea de estado de compactación mientras una sesión larga se acerca a su ventana

## Desarrollo

```bat
npm install
npx lms dev            :: modo dev / instalación
npm run typecheck      :: tsc --noEmit
npm run lint           :: eslint src
npm test               :: vitest — 22 archivos / 215 tests verdes
```

La disciplina de puertas vive en este repo: typecheck · lint · build · vitest (22 archivos / 215 tests). El canon de regresión grande entre plugins se queda con ai_toolbox.

## Checklist de verificación (antes del "GO para operación de dos plugins")

1. `Tool use session: opened=true tools=N` en el log del servidor, **N > 0** y N ≈ número de herramientas activas de ai_toolbox (prueba que `startToolUseSession` deja pasar herramientas ajenas — API experimental).
2. Un bucle agéntico pequeño sobrevive una compactación sin errores de emparejamiento (`isSafeCut`).
3. SDK ^1.5.0 (este plugin) y ai_toolbox (^1.5.0) arrancan lado a lado sin conflicto.

## Fase 2 (tras verificación en vivo, solo si es necesario)

- Override de config para la reserva en `toolBudget()` — alimentado por la medición exacta de overhead de ai_toolbox en vez de la estimación del 25 %; impulsado por `ai_toolbox.contextualizedTools` cuando esté disponible.
- Alinear semántica del governor (ai_toolbox `contextGuardToolResultCap` ↔ aquí `maxToolResultTokens`).

## Notas de versión

Historial de versiones → [RELEASE_NOTES.md](RELEASE_NOTES.md) · registro detallado en formato Keep-a-Changelog → [CHANGELOG.md](CHANGELOG.md). Lo más nuevo: **v0.1.5** (20.12) — las predicciones terminadas se formulan como estado de parada del motor (en lugar de trazas de pila crudas) + se reducen los renders transitorios del pie de página (`ed4ec20`), las respuestas sin herramientas rutean el razonamiento como la ruta act(), ola de rendimiento 3 (memos, escrituras por lotes, caches limitados, sidecar de marca de agua, telemetría de caché) y comandos slash `#compact` `#compress` `#usage` — respondidos localmente, sin llamada al modelo. La línea v0.1.4 trajo la ola de defectos de la auditoría externa más las olas de rendimiento. Detalle completo → CHANGELOG.md.