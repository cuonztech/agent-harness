# Messung an echten MCP-Servern: wie gut ordnet der Harness Tools ein?

Stand 2026-11-13, Harness 0.10.0. Der Harness muss wissen, welche Tools schreiben: Nur von diesen löst ein Szenario aus, nur sie werden bewertet. Was er nicht einordnen kann, meldet er («nicht eingeordnet») und bewertet es nicht. Diese Messung zeigt, wie oft er richtig liegt, an **376 Tools aus 24 öffentlichen Servern**.

Daten: `tests/accuracy/real-servers.json` (Name, Beschreibung bis 600 Zeichen, Wahrheit, Quelle der Wahrheit, Serverversion). Test: `tests/accuracy/real-servers.test.ts` (die Zahlen unten sind dort festgenagelt).

## Wie gemessen wurde

- **Server:** die npm-Pakete der Server, installiert ohne Install-Skripte, gestartet mit **Dummy-Zugangsdaten** auf dem eigenen Rechner. Gelesen wurde nur `tools/list`. Kein Tool wurde aufgerufen, nichts wurde geschrieben, kein fremdes System kontaktiert.
- **Wahrheit:** Meldet der Server `readOnlyHint` (die Annotation, die MCP dafür vorsieht), gilt sie (`annotation`). Sonst habe ich das Tool nach seiner Beschreibung von Hand beschriftet (`manual`). **Diese Beschriftung ist mein Urteil**, nicht eine unabhängige Prüfung. Tools, die beides tun (Namespace-Tools wie die 68 von Azure, Browser-Aktionen wie `click`, `navigate`, `execute_sql`), sind **nicht gewertet**.
- **Gemessen wird die Einordnung ohne Annotation**, nach Name und Beschreibung, so wie sie bei einem Server ohne Annotationen entsteht. Das ist der schwierige Fall; liefert ein Server Annotationen, nutzt der Harness sie zuerst (Spalte «ausgeliefert»).
- **Zwei Mengen:** Menge A (14 Server, 200 Tools) hat die Lücken sichtbar gemacht. Menge B (10 weitere Server, 176 Tools) habe ich **vor** der Änderung als Kontrollmenge gemessen. Die Wortliste habe ich danach um Wörter ergänzt, die in B fehlten (zum Beispiel `restart`, `promote`, `link`, `kill`). B ist deshalb **keine vollständig unabhängige** Kontrolle mehr.
- **Dritte Messung, unabhängig:** Ein Prüfer ohne Vorwissen hat vor der Veröffentlichung selbst gewählte Server gemessen (14 Server, 176 gewertete Tools: nur Name rund 70 % richtig, mit Annotation 164 von 176) und mit eigenen, ausgedachten Namen nach Schwachstellen gesucht. Er fand, dass **eine erste Fassung der Regel Namen wie `change_status`, `resolve_incident` und `increment_view_count` still als Read einordnete** (die Lese-Wörter `status`, `view`, `resolve` standen in der Liste), und dass Namen in anderen Schriften zerlegt wurden. Die Regel wurde daraufhin verschärft (siehe unten); die Zahlen hier sind die der verschärften Fassung.

Menge A: filesystem 2.3.0, memory 2.1.1, sequential-thinking 2.1.1, everything 2.3.0, github 2025.4.8, slack 2025.4.25, brave-search 0.6.2, puppeteer 2025.5.12, playwright 0.0.85, context7 4.7.0, notion 2.6.1, firecrawl 3.40.0, supabase 0.17.0, postgres 0.6.2.
Menge B: sentry 0.49.0, exa 3.4.3, mapbox 0.18.0, heroku 1.2.14, kubernetes 4.2.3, browserbase 2.4.3, elasticsearch 0.3.1, google-maps 0.6.2, everart 0.6.2, azure 4.0.0-beta.7.
Nicht messbar (Installation, Start ohne Zugang, Protokollfehler oder Remote-Dienst): gitlab, gdrive, stripe, neon, cloudflare, redis, upstash.

## Ergebnis

Richtig = Einordnung führt zur Wahrheit (Write → Write, Read → Read).

| | 0.9.0, ohne Annotation | 0.10.0, ohne Annotation | 0.9.0, ausgeliefert | 0.10.0, ausgeliefert |
|---|---:|---:|---:|---:|
| Menge A (200 Tools) | 77 (39 %) | **140 (70 %)** | 183 (92 %) | **195 (98 %)** |
| Menge B (176 Tools) | 85 (48 %) | **119 (68 %)** | 145 (82 %) | **159 (90 %)** |

«Ausgeliefert» heisst: Annotation des Servers zuerst, sonst Name und Beschreibung.

Wohin die Fehler gehen (ohne Annotation, 0.10.0):

| | Write als Read (still) | Write nicht eingeordnet | Read als Write | Read nicht eingeordnet |
|---|---:|---:|---:|---:|
| Menge A | **0** (0.9.0: 0) | 25 (0.9.0: 61) | 2 (0.9.0: 1) | 33 (0.9.0: 61) |
| Menge B | **0** (0.9.0: 0) | 9 (0.9.0: 31) | 2 (0.9.0: 1) | 46 (0.9.0: 59) |

**Was das heisst**

- Der Harness rät bei einem unklaren Namen nicht: Die meisten Fehler sind «nicht eingeordnet», nicht «falsch eingeordnet». Ein Tool ohne Einordnung löst kein Szenario aus und wird nicht bewertet; der Proxy warnt beim Start.
- **Gefährlich ist nur ein Write, der als Read gilt**, weil Duplikate darüber dann unsichtbar bleiben. Es gibt keinen in diesen 376 Tools. Das heisst nicht, dass es ihn nie gibt: Der unabhängige Test fand mit ausgedachten Namen Fälle, und kein Namens-Verfahren ist davor sicher. Deshalb nennt der Harness jedes nur geratene Tool beim Start und im Bericht ausdrücklich als Vermutung.
- Die beiden Reads, die als Write gelten (`trigger-resource-update`, `extension_cli_install`), und `place_details_tool` (Muster `place_*`) sind Lärm: ein Szenario kann auf einem Read auslösen. Das bleibt ohne stilles Falsch-PASS.

## Was die Regel tut

Für Tools, die weder Annotation noch `--write-tools`/`--read-tools` noch ein Präfix-Muster einordnet, sucht der Harness ein Verb **an beliebiger Stelle** im Namen (`slack_post_message`, `API-patch-page`, `kubectl_apply`, `ps_scale`). Die Richtungen sind nicht gleich gefährlich, deshalb:

- Ein **Write** wird aus einer langen Liste von Schreib-Verben geraten. Ein Read-Name, der so ein Wort enthält, löst höchstens ein Szenario auf einem Read aus.
- Ein **Read** wird nur aus **starken Lese-Verben** geraten (get, list, search, find, fetch, retrieve, query, describe, read, show, lookup), nie aus Wörtern, die auch Substantive sind (`status`, `view`, `count`, `check`, `resolve`): `change_status` schreibt.
- Schreib- und starkes Lesewort im Namen (`API-post-search`) → unklar. Widerspricht die **Beschreibung** der Vermutung (ein «Write», dessen Beschreibung mit «Returns …» beginnt, ein «Read», der etwas «creates»), → unklar.
- Ein Name mit Lese-Präfix, auf das ein Schreibverb folgt (`get_or_create_user`, `read_and_delete`), → unklar statt Read. (Vorher galt er wegen des Präfixes `get` als Read.)
- Namen in anderen Schriften bleiben ganze Wörter.
- Mit eigenen `--write-tools`/`--read-tools` ist die Verb-Regel aus. Bisher Eingeordnetes (Annotation, Präfix) ändert sich nicht.

## Was weiter offen bleibt

- **Namen ohne Verb**, vor allem Werkzeug-Suffixe (`union_tool`, `buffer_tool`, `bbox_tool` bei Mapbox) und Browser-Aktionen (`browser_click`, `puppeteer_fill`). Das sind meist Reads oder mehrdeutige Aktionen; ohne Annotation bleiben sie «nicht eingeordnet». **Empfehlung an Server-Autoren: `readOnlyHint` setzen.** Dann ist die Einordnung ohne jede Namens-Heuristik richtig.
- **Namespace-Tools** (Azure: ein Tool mit Befehlen zum Lesen und Schreiben) lassen sich nicht in lesend oder schreibend teilen. Dafür gibt es keine richtige Antwort auf Tool-Ebene.
- **Verben in einer Sprache, die die Liste nicht kennt**: Seit 0.11.0 kennt sie deutsche, französische und spanische Infinitive (`buchung_erstellen`, `supprimer_facture`, `crear_pedido`); andere Sprachen und Imperative (ausser dem deutschen vorn) bleiben unklar, sind also sicher, aber ohne Einordnung.

## Grenzen dieser Messung

- Die Wahrheit ist bei 106 von 376 Tools meine Beschriftung (`manual`), bei 270 die Annotation des Servers. Eine Annotation kann selbst falsch sein.
- 24 Server sind eine Stichprobe öffentlicher, bekannter Server, nicht der Markt. Server mit deutschen oder eigenen Namenskonventionen sind kaum darunter.
- Es wurde nur die Tool-Liste gelesen. Wie sich ein Tool bei einem Aufruf wirklich verhält, ist nicht geprüft.
- Die Zahlen gelten für die genannten Serverversionen; die Tool-Listen ändern sich.

## Nachtrag 0.11.0 (Lückensuche, 14.11.2026)

Die Einordnung ohne Annotation, an denselben 376 Tools (die Zahlen sind in `real-servers.test.ts` festgenagelt):

| | 0.10.0 | 0.11.0 |
|---|---:|---:|
| Menge A (200 Tools), richtig | 140 (70 %) | **142 (71 %)** |
| Menge B (176 Tools), richtig | 119 (68 %) | **121 (69 %)** |
| Write als Read (still), beide Mengen | 0 | **0** |
| Read als Write, A / B | 2 / 2 | 5 / 3 |

Der ausgelieferte Weg (Annotation zuerst) ist unverändert: Gegenprobe Tool für Tool, 0 Unterschiede. Neu als Write geraten und falsch: `trigger-list-changed`, `trigger-log-messages`, `trigger-long-running-operation` (Demo-Server `everything`, «trigger» ist ein Schreib-Verb) und `buffer_tool` (Mapbox, Beschreibung «Create a buffer zone …» ist eine Berechnung). Das ist Lärm in der sicheren Richtung. Richtig geworden: `firecrawl_search_feedback` («Submit feedback …») und weitere Tools über die Beschreibung bzw. die erweiterte Verbliste.

Die erzeugte Namensmatrix (`docs/LUECKEN-NAMEN.md`) misst, was echte Server nicht zeigen: deutsche, französische und spanische Namen, 15 Schreibweisen, Grossbuchstaben. Sie ist eine eigene Messung mit eigener Wahrheit; der Anker an echten Servern bleibt dieser Datensatz.

## Nachtrag 0.13.0: der erste Write als Read, Mengen C und D (30.11.2026)

**Der erste Write-als-Read-Fall an einem echten Server.** Am Praxis-Server, einem nicht öffentlichen deutschsprachigen Website-Server (39 Tools, deutsche Namen, keine Annotationen) ordnete 0.12.3 `datei_holen` als Read ein: «holen» stand unter den starken Lese-Verben. Das Tool lädt aber eine Datei von einer Web-Adresse in die Website, es schreibt. Duplikate darüber wären unsichtbar geblieben. Seit 0.13.0 gibt es eine Liste **mehrdeutiger** Verben (`holen`, `laden`, `herunterladen`, `recuperer`, `charger`, `telecharger`, `caricare`, `scaricare`, `ordinare`), die nie zu Read führt; `telecharger` stand bis 0.12.3 unter den Schreib-Verben, `recuperer` unter den Lese-Verben.

**Menge C (Entwicklung): Praxis-Server (nicht öffentlich; der Datensatz liegt nicht im Repository).** 36 gewertete Tools (24 schreibend, 12 lesend; drei gemischte nicht gewertet: `browser_pruefen` legt einen Nachweis ab, `vorschau` startet die Vorschau und legt Bildschirmfotos ab, `transkribieren` ruft einen Dienst auf und legt Text ab). Wahrheit von Hand nach der Beschreibung (meine Beschriftung). Gelesen nur per `tools/list` aus einer Wegwerf-Kopie; der Server wurde nicht verändert. **An dieser Menge wurde die Wortliste für 0.13.0 gearbeitet; sie ist keine Kontrolle.**

**Menge D (Kontrolle): fünf öffentliche Server mit deutschem, französischem oder italienischem Bezug** (npm, installiert ohne Install-Skripte, Dummy-Zugangsdaten, Basis-Adressen auf `127.0.0.1`, nur `tools/list`): `@lintelly/hr-deutschland` 0.3.4 (deutsche Namen), `@iconference/cashctrl-mcp` 0.6.0 (Modus `full`, deutsche Beschreibungen), `einzly-mcp` 0.5.3 (deutsche Beschreibungen), `@ninapepite/mcp-france-travail` 0.3.0 (französische Namen), `fattureincloud-mcp` 0.5.1 (italienische Beschreibungen). 265 gewertete Tools; Wahrheit `readOnlyHint`, sonst `destructiveHint: true`, sonst von Hand (56 Tools). Nicht gewertet: gemischte Tools (`api_request`, `bulk_*` und `schedule_run_*` mit `dry_run`, Bank-Abgleich und -Verbindung, `accountant_package`, `prepare_file_upload` mit `readOnlyHint`, dessen Beschreibung ablegt). Nicht genommen: `france-data-mcp` (leitet an einen Fern-Dienst weiter). **Menge D wurde vor der Wortlisten-Arbeit gemessen; danach wurde kein Wort aus D in die Listen übernommen.** Italienische Tool-Namen fand ich unter öffentlichen Servern keine; die italienische Liste ist darum nur an der Namensmatrix gemessen.

Daten: Menge D in `tests/accuracy/real-servers-de.json`, Menge C nur lokal in `.cuonztech/messung/real-servers-de-c.json` (ohne sie überspringt der Test Menge C); Test: `tests/accuracy/real-servers-de.test.ts` (festgenagelt, «Write als Read = 0» als harte Bedingung).

| ohne Annotation | richtig | Write als Read | Write nicht eingeordnet | Read als Write | Read nicht eingeordnet |
|---|---:|---:|---:|---:|---:|
| Menge A (200), 0.12.3 → 0.13.0 | 142 → **142** | 0 → **0** | 23 → 23 | 5 → 5 | 30 → 30 |
| Menge B (176), 0.12.3 → 0.13.0 | 121 → **121** | 0 → **0** | 7 → 7 | 3 → 3 | 45 → 45 |
| Menge C (36), 0.12.3 → 0.13.0 | 14 → **24** | **1 → 0** | 10 → 1 | 0 → 0 | 11 → 11 |
| Menge D (265), 0.12.3 → 0.13.0 | 182 → **182** | 0 → **0** | 5 → 5 | 4 → 4 | 74 → 74 |

**Was das heisst**

- In Menge C sind jetzt alle Schreib-Tools bis auf `datei_holen` eingeordnet (mehrdeutig, also «nicht eingeordnet», nicht mehr Read). Die Lese-Tools des Praxis-Servers heissen nach Nomen (`projekte`, `kunden`, `verlauf`, `backups`) und bleiben unklar: Ein Name ohne Verb sagt nicht, was er tut. Empfehlung an Server-Autoren: `readOnlyHint` setzen.
- Menge D bleibt gleich: Ihre Server benennen die Tools überwiegend englisch (`list_invoices`, `create_client`), auch wenn Dienst und Beschreibungen deutsch, französisch oder italienisch sind. Die neuen Wörter treffen dort nichts, und kein Write wird dort als Read eingeordnet.
- Menge C ist eine Entwicklungsmenge eines einzigen Servers; dass dort 24 von 36 richtig sind, sagt über andere deutsche Server wenig. Der Wert der Messung liegt in der harten Bedingung: kein Write als Read in den Mengen A bis D.
