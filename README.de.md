<div align="center">
<a href="README.md">English</a> · <b>Deutsch</b> · <a href="README.es.md">Español</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a><br/>
<h1>Ctx-Zipper — In-Place-Kontextkompaktierung für lokale LLMs in LM Studio</h1><hr/>
<b>Die Kompaktierungs-Hälfte des Zwei-Plugin-Setups.</b> `ai_toolbox` liefert die Tools (117); dieses Plugin besitzt die Prediction-Schleife und komprimiert den Kontext <b>direkt an Ort und Stelle</b>, damit ein Chat weiterläuft, obwohl er sonst an die Kontextgrenze stößt.<br/>Umkehrbare Kompaktierung · sichere Schnittstellen, die Tool-Paare nie trennen · KV-cache-freundliche Summaries — vollständig lokal, keine Cloud nötig.
<br/><a href="#"><img src="https://img.shields.io/badge/version-v0.1.6-2f80ed?style=plastic" alt="version v0.1.6"/></a> <a href="#solo-betrieb-nur-dieses-plugin"><img src="https://img.shields.io/badge/tools-2%20offered-7c3aed?style=plastic" alt="tools 2 bereitgestellt — Recall + Nutzung in echten Sessions"/></a> <a href="#"><img src="https://img.shields.io/badge/tests-237%20green%20%C2%B7%2024%20suites-3fb950?style=plastic" alt="tests 237 grün · 24 Suiten"/></a> <a href="#"><img src="https://img.shields.io/badge/LM%20Studio-plugin-e84393?style=plastic" alt="LM-Studio-Plugin"/></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/TheRealCrunch3r/ai-toolbox-ctx-zipper?style=plastic" alt="lizenz MIT (live-verifiziert aus LICENSE)"/></a> <a href="#"><img src="https://img.shields.io/badge/runtime-Node%20%E2%89%A5%2020-83cd29?style=plastic&logo=node.js" alt="runtime Node ≥ 20"/></a><br/>
<b>Dokumentation:</b> <a href="DOCUMENTATION.md">Documentation</a> · <a href="QUICK_START.md">Quick Start</a> · <a href="ARCHITECTURE.md">Architecture</a> · <a href="SETTINGS_REFERENCE.md">Settings Reference</a> · <a href="CHANGELOG.md">Changelog</a><br/>
<a href="CONTRIBUTING.md">Contributing</a> · <a href="SECURITY.md">Security</a> · <a href="GLOSSARY.md">Glossary</a><br/>
<br>
<b>🚀 Einfache Installation:</b> <code>npm run install-plugin  (lms dev --install -y)</code> ODER den <b>dist/</b>-Ordner in das LM-Studio-Plugins-Verzeichnis kopieren<br/>
</div>

`v0.1.6` · `237 Tests grün (24 Dateien)` · `5 Sprachen` · `MIT` · `Node 20+` · Companion von [`ai_toolbox` v1.9.27](https://github.com/TheRealCrunch3r/ai-toolbox)

## Highlights

- **In-place-Kompaktierung, die den Chat am Leben hält** — Prompts werden jenseits der Kontextgrenze komprimiert; sichere Schnitte trennen Tool-Anfrage nie von ihrem Ergebnis, Summaries sind KV-cache-freundlich.
- **Wörtlicher Pin-Kanal (`📌 PIN:`)** — Standing Rules ziehen in jeden Prompt *byte-exakt* mit, unberührt von jedem Summarize-Aufruf.
- **`zipper_recall` Retrieval-Tool** — das Modell kann das ausgelagerte Archiv dieser Konversation mitten im Durchlauf durchsuchen statt postsweise auf lexikalischen Glück zu setzen.
- **Anlagen-Faktenblätter + `get_context_usage`** — jede Anlage wird bei erster Begegnung in wörtliche Fakten (Zahlen, Pfade, Bezeichner) zerlegt und per Content-Hash gecacht; nach der Kompaktierung behält das Modell diese Fakten, und das Plugin beantwortet, wie voll sein Fenster tatsächlich ist.
- **Strukturierter State + never-refetched Telemetrie** — konsolidierte Notizen bewahren Entscheidungen/Pfade/offene Fragen, und das Plugin misst, welcher ausgelagerte Inhalt tatsächlich zurückkam.
- **Empirisches Tuning ab Werk** — konfigurierbarer Tool-Budget-Reserve (`toolReservePercent`) plus ein rollierendes Kompaktierungs-Ergebnis-Log (JSONL), damit Schwellen pro Modell aus echten Zahlen kalibriert werden; das Ambient-Braille-Rad zeigt Summarize-Fortschritt live im Banner.
- **Hashtag-Befehle (`#compact` `#compress` `#usage`)** — erzwungene Kompaktierung auf Abruf und ein gemessener Fenster-Report, beide lokal beantwortet ohne Modellaufruf: jede Zahl wurde diese Runde gemessen oder ist eine ehrliche Ablehnung — nie eine Schätzung.

## Rolle im Setup

- `pullHistory()` liefert eine **Kopie** des Chatverlaufs; dieses Plugin entscheidet, was das Modell tatsächlich bekommt (`source.respond` / `source.act`). Die UI zeigt weiterhin jede Nachricht — nur der Prompt wird gekürzt. Das macht „Weiter nach dem Kolben“ möglich, anders als der Observer-Modus von ai_toolbox (ContextGuard).
- Sichere Schnitte trennen Tool-Anfrage nie von ihrem Ergebnis; das Ende wird in **Tokens**, nicht Nachrichten budgetiert; chunkweise Summaries mit Content-Hash-Cache + stabilem Präfix (KV-cache-freundlich).

## Der Split konkret — warum zwei Pakete

LM Studio Core verbietet Tools-Provider und `predictionLoopHandler` in *einem* Plugin (Boot-Crash, verifiziert 21.08.). Deshalb ist die Arbeit getrennt:

**Dieses Plugin (Ctx-Zipper):** der SDK-Hook `predictionLoopHandler` feuert bei jeder Iteration der Generierungsschleife — auch den zwischenliegenden Modellaufrufen einer laufenden Tool-Runde. Nur dort kann Kompaktierung *innerhalb* einer Session wirken, bevor der Host hart an der Fenstergröße stoppt (Beleg LOG_1: FULL STOPs bei 128.247 / 130.205 / 131.855 Tokens). Abseits seiner zwei eigenen Helfer — `zipper_recall` und `get_context_usage`, nur neben einer echten Tool-Session angeboten — bringt das Plugin nichts selbst: `startToolUseSession` gibt fremde Tools zur Laufzeit durch.

**ai_toolbox:** liefert die Tool-Schemas (gemessen: 6 Schemas = +64.725 Zeichen ≈ 17–18k geschätzte Tokens reiner Overhead), begrenzt einzelne riesige Tool-Ergebnisse mit einem Governor (Formterhaltung, geteiltes Rundengesamtbudget) und projiziert die exakte Overhead-Dichte in seine Gate-Schwelle (90 % statt 95 %). TIER-2 steuert die Fallback-Pfade.

Seit 13.12 veröffentlicht die Schleife zudem ihre **gemessenen Token-Zahlen** in eine gestempelte Relay-Datei (Exact-Count-Brücke), damit die Wächter von ai_toolbox bei installiertem Companion-Plugin auf GEMESSENE Zahlen laufen — seine Schätz-Routine bleibt nur der Fallback im Solo-Betrieb.

## Solo-Betrieb (nur dieses Plugin)

Ohne ai_toolbox ist dies ein vollwertiger eigenständiger Kontextkompressor: sichere Schnitte trennen Tool-Anfrage/Ergebnis nie, Ende wortwörtlich in Tokens budgetiert, laute Fehler statt stillem Trimmen. Nutzer ohne Tools erhalten den gesamten Funktionsumfang.

Mit Tools (aus beliebiger Quelle) bleiben zwei Einschränkungen gegenüber dem Zwei-Plugin-Betrieb:

1. **Kein feinmaschiger Governor:** `maxToolResultTokens` deckt nur grob einzelne riesige Ergebnisse ab; Formterhaltung mit geteiltem Rundengesamtbudget kommt von ai_toolbox.
2. **Ehrliche Schwelle eingebaut:** Seit Teil 2 der präzisen Zählung (13.12) zählt die Messung die angebotenen Tool-Schemas exakt über die SDK-Template-Oberfläche (`applyPromptTemplate({ toolDefinitions })`, verifiziert gegen SDK 1.5.0) — keine Projektionskonstante und kein `toolSchemaReserveTokens` nötig. Verweigert ein Chat-Template die Definitionen, werden die Zahlen als schema-blind gekennzeichnet (lauter orange Warnung bei jedem dritten Auftreten in Folge), und dann gilt der konservative Reserve — niemals stillschweigend unterberichtet.

## Empfohlene Einstellungen (qwen3.8-27b@q4_k_m, 128k-Fenster)

**Scope (seit 11.12):** jedes Feld wird **app-weit** registriert (`withGlobalConfigSchematics`, das ai_toolbox-Option-A-Muster) — ein gemeinsamer Wert über alle Chats und Neustarts hinweg, gelesen über `getGlobalPluginConfig`. Unter der alten per-Chat-Registrierung gespeicherte Werte migrieren NICHT; Felder starten ab den Standardwerten unten, bis sie erneut berührt werden.

Alle acht Felder mit Bereichen, Standards und Empfehlungen → **[SETTINGS_REFERENCE.md](SETTINGS_REFERENCE.md)**. Die Kernzahlen: `triggerPercent` **0.6** · `keepRecentTokens` **6000** · `chunkTokens` **16000** · `stagedCompaction` **an** · `maxToolResultTokens` **4000–8000** · `vaultPath` leer (opt-in Disk-Archiv) · `showStatus` / `showStats` **an**.

## Umkehrbare Kompaktierung
Die Pipeline behält eine einzige Reihenfolge: **archivieren zuerst, auslagern zweitens, zusammenfassen zuletzt.** Jede Stufe schreibt, was die nächste liest — der Chat ist immer wiederherstellbar, selbst lange nachdem er sein Fenster überwachsen hat.
1. **Wörtliches Archiv** (`archiveStore`): jede kompaktierte Nachricht wird einem JSONL-Log unter dem Plugin-Datenbereich (`.context-zipper-archive\`) angehängt und per `index`/`seq` dedupliziert. Dieses Log ist die einzige Wahrheitsquelle für Undo und Restore; beschädigte oder inkompatible Einträge werden verworfen, niemals in den Chat gemischt.
2. **Tool-Auslagerung** (`toolOffload`): Tool-Ergebnisse über 8000 Bytes verlassen den Kontext vor der Messung — geschrieben als `<hash>.txt`, ersetzt durch einen Zeiger mit Vorschau. Der Content-Hash ist der Dateiname: gleicher Inhalt kollabiert auf eine Kopie, und zwei verschiedene Chats, die dieselben Bytes lesen, teilen sich eine Datei statt sie zu duplizieren.
3. **Zusammenfassung** (`compaction`): fasst nur zusammen, was Archiv und Auslagerung überlebt haben, und misst gegen das, was tatsächlich gesendet wird — „warum wurde das noch kompaktiert?“ ist damit keine Frage mehr wert.

**Aufbewahrung:** der Auslagerungs-Speicher (.context-zipper-offload\) ist auf 50 MiB begrenzt; wenn der nächste Schreibtast darüber geht, verlässt zuerst die Datei mit dem ältesten `mtime`, und jede Entfernung wird protokolliert (`Retention:` im Server-Log) statt still zu verschwinden. Das wörtliche Transkript-Archiv trägt dieselbe 50-MiB-Grenze pro Konversation — aber weil seine Einträge die einzige wörtliche Kopie „was tatsächlich gesagt wurde“ sind, wird ein überfüllter Speicher nie geschnitten: das Archivieren pausiert für diesen Chat, und die Statuszeile meldet `archive paused at the 50-MiB cap`, bis es wieder darunter altert. Vollständige Verhaltensnotizen → [DOCUMENTATION.md](DOCUMENTATION.md).

## Schnellstart (2 Minuten)

1. **Installieren** — `npm run install-plugin` aus diesem Repo, oder den gebauten Ordner in das LM-Studio-Plugins-Verzeichnis kopieren
2. **Konfigurieren** — die Standards sind bereits das empfohlene Preset; nur `vaultPath` anfassen, wenn Disk-Archive gewünscht sind → [QUICK_START.md](QUICK_START.md)
3. **Chatten** — Stats-Footer und Kompaktierungs-Statuszeile beobachten, während eine lange Session ihr Fenster nähert

## Entwicklung

```bat
npm install
npx lms dev            :: Dev-Modus / Installation
npm run typecheck      :: tsc --noEmit
npm run lint           :: eslint src
npm test               :: vitest — 24 Dateien / 237 Tests grün
```

Gate-Disziplin liegt in diesem Repo: typecheck · lint · build · vitest (24 Dateien / 237 Tests). Der große plattformübergreifende Regressions-Kanon bleibt bei ai_toolbox.

## Verifikations-Checkliste (vor „GO für Zwei-Plugin-Betrieb“)

1. `Tool use session: opened=true tools=N` im Server-Log, **N > 0** und N ≈ Anzahl aktiver ai_toolbox-Tools (beweist, dass `startToolUseSession` fremde Tools durchgibt — experimentelle API).
2. Eine kleine agentische Schleife übersteht eine Kompaktierung ohne Tool-Paarungs-Fehler (`isSafeCut`).
3. SDK ^1.5.0 (dieses Plugin) und ai_toolbox (^1.5.0) booten nebeneinander ohne Konflikt.

## Phase 2 (nach Live-Verifizierung, nur falls nötig)

- Config-Override für den Reserve in `toolBudget()` — gespeist von der exakten Overhead-Messung von ai_toolbox statt der 25-%-Schätzung; gesteuert durch `ai_toolbox.contextualizedTools`, wenn verfügbar.
- Governor-Semantik angleichen (ai_toolbox `contextGuardToolResultCap` ↔ hier `maxToolResultTokens`).

## Versionshinweise

Versionshistorie → [RELEASE_NOTES.md](RELEASE_NOTES.md) · detailliertes Protokoll im Keep-a-Changelog-Format → [CHANGELOG.md](CHANGELOG.md). Neuestes: **v0.1.6** (22.12) — Update-Check mit einmaligem In-Chat-Hinweis (Hub-`.VERSION`, höchstens 1 Abruf pro Rechner pro Tag, doppelt verriegelte Dedupe — ein Verwerfen ist konstruktionsbedingt unnötig), surrogate-sichere Kürzungen (`safeSlice` — eine verwaiste hohe Surrogat-Hälfte kann die Generierung nicht länger töten) und der `#`-Befehlspräfix (`#compact` `#compress` `#usage`; `/` eingestellt). Die v0.1.5-Linie brachte die Formulierung beendeter Predict-Abrufe, Reasoning-Routing bei toollosen Antworten, die Perf-Welle 3 und die ursprünglichen Slash-Befehle. Vollständige Details → CHANGELOG.md.