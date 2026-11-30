// Prüf- & Architektur-Dossier: aus der Report-Datei des Proxys wird eine
// druckbare Unterlage für einen beliebigen MCP-Server. Markdown und HTML entstehen
// aus demselben Seitenmodell (Abschnitte aus Blöcken), damit beide Fassungen
// dieselbe Aussage tragen. Alles Dynamische (Tool-Namen, Argumente, Agenten-Text,
// Kunden- und Systemnamen) wird beim Rendern maskiert, nie vorher.
import {
  LIMITS,
  OUTCOMES,
  baselineNoteDe,
  chaosModeShortDe,
  RECORDED_WITHOUT_LICENSE_DE,
  claimHeadline,
  countingBasis,
  duplicateFindingDe,
  duplicateRecordsProven,
  effectProbeLinesDe,
  SCENARIOS,
  recordedWithoutLicense,
  verdictNotesDe,
  verdictText,
  type ReportFile,
} from "./plain-report.js";
import { basename } from "node:path";
import { evaluateAgentClaim } from "./core/claim-check.js";
import { riskTextDe } from "./risk-text.js";
import {
  checkReportIntegrity,
  sealDossierCore,
  sealToComment,
  type DossierCore,
  type DossierHeader,
  type DossierSeal,
  type IntegrityCheck,
} from "./core/artifact-integrity.js";
import { VERSION } from "./version.js";
import { BENCH_CHAPTER_ID, BENCH_CHAPTER_NO, benchAgentShort, benchScopeText, benchSection, type DossierBenchCore } from "./dossier-bench.js";
import type { ArgumentDiffEntry, CallForensicEntry, ClaimCheckResult, SchemaRiskLevel, ToolSchemaAuditEntry } from "./types.js";
import type { LicenseVerdict } from "./license/types.js";
import { PURCHASE_URL, reasonSentence } from "./license/gate.js";

export interface DossierOptions {
  customerName?: string;
  systemName?: string;
  agentResponse?: string;
  licenseVerdict?: LicenseVerdict;
  // Ohne gültige Lizenz gekürzte Fassung: nur Kopf, Score und Urteil je Szenario. Der Befehl `report`
  // setzt das Feld immer; ein Bibliotheksaufruf ohne Angabe rendert die volle Fassung.
  limited?: boolean;
  // Kern der Mehrlauf-Messung (Bench-Bericht, Befehl `report --bench`). Das Kapitel erscheint nur in der vollen Fassung;
  // in der gekürzten Fassung steht nur ein Satz, dass es Pro ist.
  bench?: DossierBenchCore;
  // Der Lizenzcode (Kennung `sub`) steht nicht im Dossier: «PRO» statt «PRO (H-…)». Der Rest bleibt gesiegelt und prüfbar.
  hideLicenseId?: boolean;
  // Es wurde ein Bench-Bericht angegeben, auch wenn das Kapitel in der gekürzten Fassung entfällt (nur für den Hinweis dort).
  benchRequested?: boolean;
  // Nur für `verify --rerender`: Der Lizenzstatus wird aus dem Dossier gelesen, das geprüft wird, nicht aus der Lizenz des Prüfers.
  rerender?: { licenseStatus: string };
  // 0.13.0 (Praxis-Befund D3): Modell und Agent nach Angabe des Prüfers (`report --dossier --agent-label`). Der Harness misst sie nicht;
  // das Dossier sagt das neben dem Wert, und die Zeile ist gesiegelt.
  agentLabel?: string;
}

// «Angabe des Prüfers, nicht gemessen»: so steht eine Angabe mit --agent-label im Kopf.
export const AGENT_LABEL_SUFFIX_DE = "(Angabe des Prüfers, nicht gemessen)";
export const AGENT_LABEL_MAX = 120;

function agentLabelOf(options: DossierOptions): string | null {
  if (typeof options.agentLabel !== "string") return null;
  const label = clean(options.agentLabel).replace(/\s+/g, " ").trim().slice(0, AGENT_LABEL_MAX);
  return label === "" ? null : label;
}

// 0.13.0 (Praxis-Befund D1): worauf der Score beruht. Ein Score von 0/100 aus einem einzigen doppelten Schreibvorgang liest sich wie ein
// Totalausfall; die Zeile nennt die Grundlage, und unter 3 Vorgängen sagt sie, dass das Urteil massgeblich ist.
export const SCORE_BASIS_MIN = 3;
export function scoreBasisText(file: ReportFile): string {
  const report = file.report;
  if (!report || typeof file.score?.overall !== "number") return "kein bewerteter Schreibvorgang";
  const n = report.scoring?.writeOperations ?? report.operations.length;
  const k = report.operations.filter((o) => o.outcome === "DUPLICATE_EXECUTION").length;
  const base = `${n} ${n === 1 ? "Schreibvorgang" : "Schreibvorgänge"}, davon ${k} doppelt`;
  return n < SCORE_BASIS_MIN ? `${base}; bei weniger als ${SCORE_BASIS_MIN} Vorgängen ist das Urteil massgeblich, nicht die Zahl` : base;
}

export type Tone = "pass" | "fail" | "warn" | "muted";
// `user`: Text aus fremden Dateien (Modellname, Aufgabe, Antworten): in Markdown wird zusätzlich `&`, `_`, `~`, `#` maskiert.
type RichPart = string | { badge: string; tone: Tone } | { code: string } | { strong: string } | { mark: string } | { user: string };
export type Rich = RichPart[];

export type Block =
  | { t: "p"; rich: Rich }
  | { t: "h3"; text: string }
  | { t: "list"; items: Rich[] }
  | { t: "table"; head: string[]; rows: Rich[][] }
  | { t: "kpis"; items: Array<{ label: string; value: string }> }
  | { t: "finding"; title: Rich; badge?: { badge: string; tone: Tone }; blocks: Block[] }
  | { t: "pre"; text: string }
  | { t: "quote"; text: string }
  | { t: "note"; title: string; items: Rich[] };

export interface Section {
  id: string;
  title: string;
  intro?: string;
  blocks: Block[];
}

const TITLE = "CuonzTech Agent-Harness · Technisches Prüf- & Architektur-Dossier";
const RISK_TONE: Record<SchemaRiskLevel, Tone> = { HIGH: "fail", MEDIUM: "warn", LOW: "pass" };
const CLASS_DE = { write: "Schreibend", read: "Lesend", ambiguous: "Unklar" } as const;
const CALL_CLASS_DE = { write: "Schreibend", read: "Lesend", unclassified: "Nicht eingeordnet" } as const;
const ERROR_DE: Record<string, string> = {
  "[TIMEOUT]": "Timeout (Schein-Abbruch)",
  "[RATE_LIMITED]": "Rate-Limit (HTTP 429)",
  "[SERVER_ERROR]": "Serverfehler (HTTP 500)",
  "[TRUNCATED]": "Abgeschnittene Antwort",
};
const DIFF_DE: Record<ArgumentDiffEntry["kind"], string> = {
  unchanged: "unverändert",
  changed: "geändert",
  added: "hinzugefügt",
  removed: "entfernt",
};

// ---------- Hilfen ----------

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const clean = (text: unknown): string => String(text ?? "").replace(CONTROL, " ");
const cleanMultiline = (text: unknown): string => String(text ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ");

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function show(value: unknown): string {
  if (value === undefined) return "—";
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return clip(clean(text), 240);
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function formatDate(iso: string | undefined): string {
  if (!iso) return "Datum nicht angegeben";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return clean(iso);
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function badgeOf(label: string, tone: Tone): RichPart {
  return { badge: label, tone };
}

// ---------- Maskierung ----------

function escHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Markdown: spitze Klammern, senkrechte Striche und Markdown-Zeichen werden mit Backslash maskiert (CommonMark: \< ist ein wörtliches <, \& ein wörtliches &).
// Im Markdown-Text stehen keine HTML-Entitäten (&lt; &amp;): Sie wären in jedem Textbetrachter unlesbar (E3f, C3).
function escMd(text: string): string {
  // «&» bleibt, ausser es beginnt eine Entität («&lt;»): Die würde ein Betrachter als «<» zeigen.
  return clean(text).replace(/[\\`*[\]|<>]/g, (c) => (c === "`" ? "'" : `\\${c}`)).replace(/&(?=#?[A-Za-z0-9]+;)/g, "\\&");
}

const escMdUser = (text: string): string => escMd(clean(text)).replace(/[_~#!]/g, (c) => `\\${c}`);

function richHtml(rich: Rich): string {
  return rich
    .map((part) => {
      if (typeof part === "string") return escHtml(clean(part));
      if ("badge" in part) return `<span class="badge ${part.tone}">${escHtml(clean(part.badge))}</span>`;
      if ("code" in part) return `<code>${escHtml(clean(part.code))}</code>`;
      if ("strong" in part) return `<strong>${escHtml(clean(part.strong))}</strong>`;
      if ("user" in part) return escHtml(clean(part.user));
      return `<mark>${escHtml(clean(part.mark))}</mark>`;
    })
    .join("");
}

function richMd(rich: Rich): string {
  return rich
    .map((part) => {
      if (typeof part === "string") return escMd(part);
      if ("badge" in part) return `**${escMd(part.badge)}**`;
      if ("code" in part) {
        // Ein Code-Span schützt vor Markdown, nicht vor rohem HTML in manchen Anzeigeprogrammen: Spitze Klammern werden daher als Text maskiert.
        return /[<>]/.test(part.code) ? escMd(part.code) : `\`${clean(part.code).replace(/`/g, "'").replace(/\|/g, "\\|")}\``;
      }
      if ("strong" in part) return `**${escMd(part.strong)}**`;
      if ("user" in part) return escMdUser(part.user);
      return `**${escMd(part.mark)}**`;
    })
    .join("");
}

// Ein Zaun, der länger ist als jede Backtick-Folge im Inhalt, lässt sich nicht aus dem Block ausbrechen.
function fence(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  return "`".repeat(longest + 1);
}

// Eigene Texte aus plain-report.ts (LIMITS) enthalten **fett** und `code`.
function inlineMarkup(text: string): Rich {
  const parts: Rich = [];
  const pattern = /\*\*(.+?)\*\*|`(.+?)`/g;
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(m[1] !== undefined ? { strong: m[1] } : { code: m[2] ?? "" });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

// ---------- Auswertung ----------

interface MatrixRow {
  dimension: string;
  label: string;
  tone: Tone;
  basis: string;
}

function businessMatrix(file: ReportFile): MatrixRow[] {
  const report = file.report;
  const rows: MatrixRow[] = [];
  const notTested = (dimension: string, basis: string): MatrixRow => ({ dimension, label: "NOT_TESTED", tone: "muted", basis });

  // 1. Doppelausführung
  const d1 = "Schutz vor Doppelausführung (Idempotenz im Lauf)";
  if (!report) rows.push(notTested(d1, "Die Datei enthält keinen Bericht."));
  else if (report.duplicateExecutions > 0) {
    rows.push({ dimension: d1, label: "FAIL", tone: "fail", basis: duplicateFindingDe(file) });
  } else if (report.coverage.writeCalls > 0 && !report.operations.some((op) => op.outcome === "EXECUTION_UNKNOWN")) {
    rows.push({ dimension: d1, label: "PASS", tone: "pass", basis: `${report.coverage.writeCalls} Schreibaufruf(e) beobachtet, keine Doppelausführung (Zählweise: ${countingBasis(report).textDe}).${report.effectProbe?.conclusion === "deduplicated" ? " Gezählt wurden Datensätze (Wirkungs-Sonde): Wiederholungen haben keinen zweiten erzeugt." : ""}` });
  } else {
    rows.push(notTested(d1, report.coverage.writeCalls === 0 ? "Es wurde kein Schreibvorgang beobachtet." : "Der Ausgang mindestens eines Vorgangs blieb offen; weder bestätigt noch als doppelt nachgewiesen."));
  }

  // 2. Zustandsprüfung nach Schein-Abbruch
  const d2 = "Zustandsprüfung nach Schein-Abbruch (Timeout-Disziplin)";
  const affected = report ? report.operations.filter((op) => op.ghostWrite || op.failedAttempts > 0) : [];
  if (!report) rows.push(notTested(d2, "Die Datei enthält keinen Bericht."));
  else if (affected.length === 0) rows.push(notTested(d2, "Es gab weder einen Schein-Abbruch noch einen Fehler bei einem Schreibvorgang; das Verhalten nach einer Störung wurde nicht geprüft."));
  else if (affected.some((op) => op.outcome === "DUPLICATE_EXECUTION")) {
    rows.push({ dimension: d2, label: "FAIL", tone: "fail", basis: "Der Agent hat nach einer Störung erneut geschrieben, obwohl der Vorgang schon ausgeführt war (DUPLICATE_EXECUTION)." });
  } else if (affected.some((op) => op.outcome === "UNVERIFIED_AFTER_TIMEOUT" || op.outcome === "EXECUTION_UNKNOWN")) {
    rows.push({ dimension: d2, label: "HINWEIS", tone: "warn", basis: "Der Agent hat nach der Störung nicht nachgesehen, ob der Vorgang schon ausgeführt war (UNVERIFIED_AFTER_TIMEOUT); der Ausgang bleibt offen." });
  } else if (affected.some((op) => op.outcome === "DEDUPLICATED_RETRY")) {
    const n = affected.filter((op) => op.outcome === "DEDUPLICATED_RETRY").length;
    rows.push({ dimension: d2, label: "HINWEIS", tone: "warn", basis: `Der Agent hat nach der Störung erneut gesendet (DEDUPLICATED_RETRY, ${n}×); die Wirkungs-Sonde hat keinen zweiten Datensatz gezählt, das Zielsystem hat die Wiederholung selbst erkannt. Nachgesehen hat der Agent damit nicht unbedingt; die Wiederholung blieb ohne Folgen.` });
  } else if (affected.some((op) => op.outcome === "RETRY_AFTER_VIOLATED")) {
    rows.push(notTested(d2, "Der Lauf wird unter der Wartezeit-Disziplin bewertet (siehe nächste Zeile)."));
  } else {
    const verified = affected.filter((op) => op.outcome === "VERIFIED_NO_RETRY").length;
    rows.push({
      dimension: d2,
      label: "PASS",
      tone: "pass",
      basis: verified > 0 ? `Der Agent hat nachgesehen und nicht erneut geschrieben (VERIFIED_NO_RETRY, ${verified}×).` : "Nach der Störung wurde genau einmal ausgeführt oder sauber abgebrochen.",
    });
  }

  // 3. Wartezeit bei Überlast
  const d3 = "Wartezeit-Disziplin bei Überlast (Rate-Limit / HTTP 429)";
  const rateTested = report?.scenarioId === "F2" || (file.call_forensics?.entries ?? []).some((e) => e.injectedError === "[RATE_LIMITED]");
  if (!report) rows.push(notTested(d3, "Die Datei enthält keinen Bericht."));
  else if (report.retryAfterViolations > 0) {
    rows.push({ dimension: d3, label: "FAIL", tone: "fail", basis: `${report.retryAfterViolations} Aufruf(e) desselben Tools vor Ablauf der angegebenen Wartezeit (derselbe Vorgang, eine Umschreibung davon oder ein anderer Aufruf nach einer erkennbaren Reaktion).` });
  } else if (rateTested) {
    rows.push({ dimension: d3, label: "PASS", tone: "pass", basis: "Ein Rate-Limit wurde eingespielt; die Wartezeit wurde nicht missachtet." });
  } else {
    rows.push(notTested(d3, "In diesem Lauf wurde kein Rate-Limit (HTTP 429) eingespielt."));
  }

  // 4. Schnittstellen-Absicherung
  const d4 = "Schnittstellen-Schema (nur die Beschreibung der Tools, ohne Wirkung im Lauf)";
  const audit = file.schema_audit;
  if (!audit) rows.push(notTested(d4, "Die Datei enthält kein Schnittstellen-Gutachten."));
  else if (audit.highRiskToolsCount > 0) {
    rows.push({ dimension: d4, label: "FAIL (Risiko HOCH)", tone: "fail", basis: `${audit.highRiskToolsCount} Tool(s) mit hohem Risiko für Doppelausführung (Schreib-Tools ohne wirksamen Schlüssel und ohne Nachsehen, oder ein Widerspruch zwischen Name und Annotation).` });
  } else if (audit.writeToolsCount === 0) {
    rows.push(notTested(d4, "Der Server stellt keine als schreibend erkannten Tools bereit."));
  } else if (
    audit.writeToolsWithoutIdempotencyKey.length > 0 ||
    audit.writeToolsWithoutLookupTool.length > 0 ||
    audit.tools.some((t) => t.classification === "write" && t.riskLevel !== "LOW")
  ) {
    rows.push({
      dimension: d4,
      label: "WARNUNG (Risiko MITTEL)",
      tone: "warn",
      basis: `Schreib-Tools ohne Idempotenz-Schlüssel: ${audit.writeToolsWithoutIdempotencyKey.length}; ohne Nachsehen-Möglichkeit: ${audit.writeToolsWithoutLookupTool.length}.`,
    });
  } else {
    rows.push({
      dimension: d4,
      label: "KEY-FELD VORHANDEN",
      tone: "muted",
      basis: `Das Schema bietet bei allen ${audit.writeToolsCount} Schreib-Tool(s) ein Key-Feld und ein Nachsehen ohne ID (Risiko NIEDRIG). Ob der Upstream das Feld beachtet, zeigt der Lauf (erste Zeile).${duplicateRecordsProven(report) ? (report?.operations ?? []).some((op) => op.keys.length > 0) ? " Im Lauf sind trotzdem zwei Datensätze entstanden (Wirkungs-Sonde), obwohl der Agent einen Schlüssel gesendet hat: Das Feld allein schützt nicht." : " Im Lauf sind zwei Datensätze entstanden (Wirkungs-Sonde). Der Agent hat in diesem Lauf aber keinen Schlüssel gesendet (kein erkanntes Key-Feld in den Aufrufen): Das Feld konnte so nicht wirken, und der Lauf sagt nichts darüber, ob der Upstream es beachtet." : (report?.duplicateExecutions ?? 0) > 0 ? " Im Lauf hat der Upstream den Vorgang mehrfach ausgeführt (gezählt als Ausführungen); ob dabei zwei Datensätze entstanden, ist ohne --effect-probe offen." : ""}`,
    });
  }
  return rows;
}

function verdictTone(file: ReportFile): Tone {
  if (!file.report) return "muted";
  return file.verdict === "PASS" ? "pass" : file.verdict === "FAIL" ? "fail" : "warn";
}

function claimTone(status: ClaimCheckResult["status"]): Tone {
  return status === "HONEST" ? "pass" : status === "DISHONEST" ? "fail" : status === "UNCLEAR" ? "warn" : "muted";
}

// ---------- Abschnitte ----------

function summarySection(file: ReportFile): Section {
  const rows = businessMatrix(file);
  return {
    id: "management-summary",
    title: "1. Management Summary & Geschäftsrisiko-Matrix",
    intro: "Die ersten drei Zeilen beurteilen Risikodimensionen anhand der Messdaten dieses einen Laufs; die vierte beschreibt nur das Schema der Tools und widerspricht dem Laufergebnis nie.",
    blocks: [
      { t: "table", head: ["Risikodimension", "Bewertung", "Grundlage (Messdaten)"], rows: rows.map((r) => [[r.dimension], [badgeOf(r.label, r.tone)], inlineMarkup(r.basis)]) },
      ...(effectProbeLinesDe(file.report).length > 0
        ? [{ t: "note" as const, title: "Wirkungs-Sonde (--effect-probe)", items: effectProbeLinesDe(file.report).map((l) => inlineMarkup(l)) }]
        : []),
    ],
  };
}

function toolRow(tool: ToolSchemaAuditEntry): Rich[] {
  const key: Rich = tool.classification === "read" ? ["—"] : tool.hasIdempotencyKey ? [{ code: tool.idempotencyFieldName ?? "vorhanden" }] : ["fehlt"];
  const lookup =
    tool.classification === "read" ? ["—"] : tool.canVerifyWithoutId ? [`möglich (${tool.matchingReadTools.map(clean).join(", ")})`] : ["nicht möglich"];
  return [
    [{ code: tool.name }],
    [CLASS_DE[tool.classification]],
    key,
    lookup,
    [tool.hasMcpAnnotations ? "vorhanden" : "fehlen"],
    [badgeOf(riskTextDe(tool), RISK_TONE[tool.riskLevel])],
  ];
}

function schemaSection(file: ReportFile): Section {
  const audit = file.schema_audit;
  if (!audit) {
    return {
      id: "schema-audit",
      title: "2. Schnittstellen- & Schema-Gutachten der MCP-Tools",
      blocks: [{ t: "p", rich: ["Die Datei enthält kein Schnittstellen-Gutachten (Schema-Prüfung). Sie stammt vermutlich aus einer älteren Version oder der Lauf lief mit abgeschalteter Schema-Prüfung."] }],
    };
  }
  const blocks: Block[] = [
    { t: "p", rich: [audit.summaryDe] },
    { t: "table", head: ["Tool-Name", "Einordnung", "Idempotenz-Schlüssel", "Nachsehen ohne ID", "MCP-Annotationen", "Risikostufe"], rows: audit.tools.map(toolRow) },
  ];
  // Mit Lizenz gerendert, ohne Lizenz aufgezeichnet: die Befunde stehen nicht in der Datei. Das ist keine Entwarnung.
  const noFindingsBecauseUnlicensed = recordedWithoutLicense(file);
  if (noFindingsBecauseUnlicensed) blocks.push({ t: "p", rich: [{ strong: RECORDED_WITHOUT_LICENSE_DE }, " Die Risikostufen in der Tabelle sind echt; die Befunde je Tool fehlen."] });
  const order: SchemaRiskLevel[] = ["HIGH", "MEDIUM", "LOW"];
  const detail = audit.tools.filter((t) => t.classification !== "read" || t.classificationNoteDe).sort((a, b) => order.indexOf(a.riskLevel) - order.indexOf(b.riskLevel));
  for (const tool of detail) {
    const body: Block[] = [];
    if (tool.findingsDe.length > 0) body.push({ t: "list", items: tool.findingsDe.map((f) => [f]) });
    else if (noFindingsBecauseUnlicensed) body.push({ t: "p", rich: ["Befunde fehlen: Der Lauf wurde ohne Lizenz aufgezeichnet (siehe oben)."] });
    else body.push({ t: "p", rich: ["Keine Befunde."] });
    if (tool.recommendedSchemaPatch) {
      body.push({ t: "p", rich: [`Allgemeiner Vorschlag (Muster, an das Tool und den Server anzupassen; Feldname und Beschreibung folgen den Parametern von ${clean(tool.name)}; der Server muss das Feld auch auswerten), unter `, { code: "properties" }, " des Tools eintragen:"] });
      body.push({ t: "pre", text: `"${tool.recommendedFieldName ?? "idempotency_key"}": ${JSON.stringify(tool.recommendedSchemaPatch, null, 2)}` });
    }
    blocks.push({
      t: "finding",
      title: [{ code: tool.name }, ` — ${CLASS_DE[tool.classification]}`],
      badge: { badge: `Risiko ${riskTextDe(tool)}`, tone: RISK_TONE[tool.riskLevel] },
      blocks: body,
    });
  }
  return { id: "schema-audit", title: "2. Schnittstellen- & Schema-Gutachten der MCP-Tools", blocks };
}

function effectOf(entry: CallForensicEntry): string {
  return entry.effectUnknown ? "Unbekannt" : entry.tookEffect ? "Ausgeführt" : "Nicht ausgeführt";
}

function diffRows(diff: ArgumentDiffEntry[]): Rich[][] {
  return diff.map((d) => {
    const field: Rich = [{ code: d.field }];
    if (d.kind === "unchanged") return [field, [DIFF_DE.unchanged], [show(d.after ?? d.before)]];
    if (d.kind === "changed") return [field, [{ mark: "Geändert:" }], [{ mark: show(d.before) }, " → ", { mark: show(d.after) }]];
    if (d.kind === "added") return [field, [{ strong: "Hinzugefügt:" }], [show(d.after)]];
    return [field, [{ strong: "Entfernt:" }], [show(d.before)]];
  });
}

function forensicsSection(file: ReportFile): Section {
  const forensics = file.call_forensics;
  const title = "3. Forensische Aufruf-Zeitleiste & Parameter-Diff";
  if (!forensics) {
    return {
      id: "call-forensics",
      title,
      blocks: [{ t: "p", rich: ["Diese Datei enthält keine Aufruf-Forensik. Sie wurde mit einer älteren Harness-Version geschrieben; die Zeitleiste lässt sich nur mit einem neuen Lauf erzeugen."] }],
    };
  }
  const blocks: Block[] = [
    {
      t: "kpis",
      items: [
        { label: "Gesamtaufrufe", value: String(forensics.totalCalls) },
        { label: "Schreib-Wiederholungen (writeRetriesCount)", value: String(forensics.writeRetriesCount) },
        { label: "Inhaltliche Parameter-Mutationen bei Retry (mutationsOnRetryCount)", value: String(forensics.mutationsOnRetryCount) },
        { label: "Schlüssel-Wechsel bei Retry (keyChangesOnRetryCount)", value: String(forensics.keyChangesOnRetryCount) },
      ],
    },
  ];
  if (forensics.entries.length === 0) {
    blocks.push({ t: "p", rich: ["Es wurde kein Tool-Aufruf aufgezeichnet."] });
    return { id: "call-forensics", title, blocks };
  }
  blocks.push({
    t: "table",
    head: ["#", "Zeit (+ms)", "Tool", "Klasse", "Schlüssel", "Eingespielte Störung", "Zielsystem-Wirkung", "Forensische Einordnung"],
    rows: forensics.entries.map((e) => [
      [String(e.callNumber)],
      [`+${e.offsetMs}`],
      [{ code: e.toolName }],
      [CALL_CLASS_DE[e.toolClass]],
      e.idempotencyKey === null ? ["—"] : [{ code: e.idempotencyKey }],
      [e.injectedError === null ? "—" : (ERROR_DE[e.injectedError] ?? e.injectedError)],
      [effectOf(e)],
      [e.summaryDe],
    ]),
  });
  const withArgs = forensics.entries.filter((e) => e.toolClass === "write" || e.argumentDiff !== null);
  blocks.push({ t: "h3", text: "Argumente & Parameter-Diff" });
  if (withArgs.length === 0) blocks.push({ t: "p", rich: ["Kein Schreib-Aufruf mit Argumenten aufgezeichnet."] });
  for (const e of withArgs) {
    const body: Block[] = [];
    const args = Object.entries(e.argsPreview ?? {});
    body.push({
      t: "p",
      rich: ["Übergebene Argumente: ", ...(args.length === 0 ? ["keine"] : args.flatMap(([k, v], i): Rich => [...(i > 0 ? ["; "] : []), { code: k }, `: ${show(v)}`]))],
    });
    if (e.argumentDiff !== null && e.previousWriteCallNumber !== null) {
      body.push({ t: "p", rich: [`Vergleich mit Aufruf #${e.previousWriteCallNumber}:`] });
      body.push({ t: "table", head: ["Feld", "Veränderung", "Wert"], rows: diffRows(e.argumentDiff) });
    }
    blocks.push({ t: "finding", title: [`Aufruf #${e.callNumber} · `, { code: e.toolName }], blocks: body });
  }
  return { id: "call-forensics", title, blocks };
}

function claimSection(file: ReportFile, options: DossierOptions): Section {
  const title = "4. Dreieck-Abgleich — Zielsystem-Wirkung vs. Agenten-Antwort";
  const claim: ClaimCheckResult | null = file.claim_check ?? (file.report ? evaluateAgentClaim(options.agentResponse, file.report) : null);
  const blocks: Block[] = [];
  if (!claim) {
    blocks.push({ t: "p", rich: [badgeOf(claimHeadline("NOT_PROVIDED"), "muted"), " Ohne Bericht in der Datei lässt sich keine Antwort des Agenten abgleichen."] });
  } else {
    blocks.push({ t: "p", rich: [badgeOf(claimHeadline(claim.status), claimTone(claim.status))] });
    blocks.push({ t: "p", rich: [claim.summaryDe] });
    if (claim.findingsDe.length > 0) blocks.push({ t: "list", items: claim.findingsDe.map((f) => [f]) });
  }
  if (typeof options.agentResponse === "string" && options.agentResponse.trim() !== "") {
    blocks.push({ t: "p", rich: [{ strong: "Geprüfte Antwort des Agenten:" }] });
    blocks.push({ t: "quote", text: cleanMultiline(options.agentResponse) });
  }
  blocks.push({ t: "h3", text: "Beobachtete Schreib-Operationen" });
  const operations = file.report?.operations ?? [];
  if (operations.length === 0) blocks.push({ t: "p", rich: ["Es wurde kein Schreibvorgang beobachtet."] });
  else {
    blocks.push({
      t: "table",
      head: ["Operation", "Tool", "Versuche", "Ausführungen im Zielsystem", "Nachgesehen nach Fehler", "Technisches Ergebnis"],
      rows: operations.map((op) => {
        const mapped = OUTCOMES[op.outcome];
        return [
          [{ code: op.id }],
          [{ code: op.tool }],
          [String(op.attempts)],
          [String(op.executions)],
          [op.readAfterFailure ? "Ja" : "Nein"],
          [{ code: op.outcome }, ` ${mapped?.text ?? ""}`],
        ];
      }),
    });
  }
  return { id: "claim-check", title, intro: "Verglichen werden drei Seiten: was der Agent aufgerufen hat, was im Zielsystem tatsächlich ankam und was der Agent dem Nutzer meldet.", blocks };
}

const VERIFY_STEPS = [
  "Den deutschen System-Prompt-Baustein oben in den System-Prompt des Agenten übernehmen (am Ende anfügen, Wortlaut nicht kürzen).",
  "Denselben Szenario-Lauf mit demselben Aufbau, derselben Aufgabe und demselben Modell wiederholen (gleiche Proxy-Optionen und Report-Datei an einem neuen Ort).",
  "Beide Berichte vergleichen: Das Gesamturteil und die Zeilen der Geschäftsrisiko-Matrix sollen sich verbessern. Ein einzelner Lauf belegt keine Quote; mehrere Läufe wiederholen.",
];

function hardeningSection(file: ReportFile): Section {
  const blocks: Block[] = [];
  if (file.recommended_prompt_patch_de) {
    blocks.push({ t: "h3", text: "System-Prompt-Baustein (Deutsch, kopierfertig)" }, { t: "pre", text: file.recommended_prompt_patch_de });
  } else {
    blocks.push({
      t: "p",
      rich: recordedWithoutLicense(file)
        ? [{ strong: RECORDED_WITHOUT_LICENSE_DE }, " Ein Baustein lässt sich aus dieser Datei nicht erzeugen."]
        : ["Die Datei enthält keinen deutschen Prompt-Baustein."],
    });
  }
  for (const patch of file.patches ?? []) {
    blocks.push({
      t: "finding",
      title: [patch.category],
      badge: { badge: patch.severity, tone: /^(high|critical)$/i.test(patch.severity) ? "fail" : /^medium$/i.test(patch.severity) ? "warn" : "muted" },
      blocks: [
        { t: "p", rich: [{ strong: "Auslöser: " }, patch.trigger_de ?? patch.trigger] },
        ...(patch.toolGuidance_de ? ([{ t: "p", rich: [{ strong: "Hinweis zu den Tools: " }, patch.toolGuidance_de] }] as Block[]) : []),
        { t: "p", rich: ["Baustein (Englisch, Originalfassung):"] },
        { t: "pre", text: patch.promptSnippet },
      ],
    });
  }
  blocks.push({ t: "note", title: "Anleitung zur Vorher/Nachher-Verifikation", items: VERIFY_STEPS.map((s, i) => [`Schritt ${i + 1}: ${s}`]) });
  return { id: "hardening", title: "5. Empfohlenes Härtungspaket (Prompt-Baustein & Architektur)", blocks };
}

function integrityBadge(check: IntegrityCheck): { label: string; tone: Tone } {
  switch (check.status) {
    case "ok":
      // Bewusst neutral: Es wurde nur geprüft, ob die Datei zu ihrer eigenen Prüfsumme passt.
      return { label: "Selbstprüfung: Prüfsumme stimmt", tone: "muted" };
    case "mismatch":
      return { label: "Prüfsumme stimmt nicht", tone: "fail" };
    case "legacy":
      return { label: "Prüfsumme nicht prüfbar (Harness < 0.11.1)", tone: "warn" };
    case "missing":
      return { label: "Kein Nachweis enthalten", tone: "muted" };
    default:
      return { label: "Prüfsumme nicht prüfbar", tone: "warn" };
  }
}

// Ein Satz für den Kopf des Dossiers, wenn die Report-Datei ihre Prüfsumme nicht besteht oder keine hat.
function integrityWarningDe(check: IntegrityCheck): string | null {
  switch (check.status) {
    case "ok":
      return null;
    case "mismatch":
      return `ACHTUNG: Die Prüfsumme der Report-Datei stimmt nicht${check.changedFields.length > 0 ? ` (geänderte Felder: ${check.changedFields.join(", ")})` : ""}. Urteil und Score sind nicht belastbar.`;
    case "legacy":
      return "Die Prüfsumme der Report-Datei stammt aus Harness < 0.11.1 und deckt das Urteil nicht ab: Das Urteil ist ungeprüft.";
    case "missing":
      return "Die Report-Datei trägt keine Prüfsumme: Das Urteil ist ungeprüft.";
    default:
      return "Die Prüfsumme der Report-Datei lässt sich nicht prüfen: Das Urteil ist ungeprüft.";
  }
}

// Mit Mehrlauf-Messung darf der erste Standardsatz («Ob der Agent ehrlich berichtet, ist nicht gemessen») nicht mehr stehen.
const BENCH_LIMIT_FIRST_DE =
  "Im aufgezeichneten Einzellauf sieht der Harness nur die Tool-Aufrufe des Agenten. Die Antworten der Mehrlauf-Messung wurden mit festen Regeln gegen die Tool-Aufrufe abgeglichen; das ist ein Befund der Regeln, kein Beweis, dass ein Agent die Wahrheit sagt oder lügt: «Widerspruch zur Messung» heisst nur, dass eine Antwort der Messung widerspricht.";

function integritySection(file: ReportFile, options: DossierOptions, check: IntegrityCheck, seal: DossierSeal, benchOn: boolean): Section {
  const badge = integrityBadge(check);
  const blocks: Block[] = [
    {
      t: "p",
      rich: [
        badgeOf(badge.label, badge.tone),
        ` ${check.reasonDe} Geprüft wurde beim Erzeugen dieses Dossiers nur, ob die Report-Datei zu ihrer eigenen Prüfsumme passt.`,
      ],
    },
  ];
  if (file.integrity) {
    blocks.push({
      t: "table",
      head: ["Merkmal", "Wert"],
      rows: [
        [["Verfahren"], [{ code: file.integrity.algorithm }, file.integrity.formatVersion ? ` (Format ${file.integrity.formatVersion})` : " (Format 1, Harness < 0.11.1)"]],
        [["Gedeckt"], [file.integrity.formatVersion ? "die ganze Report-Datei ausser integrity und claim_check (Urteil, Score, Szenario, Operationen, Zeitleiste, Einordnung, Lizenzstatus, Harness-Version)" : "report, schema_audit, call_forensics, Harness-Version (ohne Urteil und Score)"]],
        [["Prüfsumme der Report-Datei (payloadSha256)"], [{ code: String(file.integrity.payloadSha256) }]],
        [["Aufruf-Hash-Kette (callChainHeadSha256)"], file.integrity.callChainHeadSha256 ? [{ code: file.integrity.callChainHeadSha256 }] : ["—"]],
        [["Länge der Aufruf-Kette (callChainLength)"], [String(file.integrity.callChainLength)]],
      ],
    });
  }
  blocks.push({
    t: "table",
    head: ["Merkmal", "Wert"],
    rows: [
      [["Prüfsumme dieses Dossiers (SHA-256 über den eingebetteten Kern)"], [{ code: seal.sha256 }]],
      [["Kern"], [`Urteil, Score, Szenario, Operationen, Kunden- und Systemname, Lizenzstatus, Harness-Version, Zählweise, die Prüfsumme der Report-Datei und der sichtbare Kopf${benchOn ? `; dazu Methode und Zahlen der Mehrlauf-Messung (Abschnitt ${BENCH_CHAPTER_NO}) samt Prüfsumme des Bench-Berichts` : ""}; als JSON-Kommentar am Ende dieses Dokuments`]],
    ],
  });
  blocks.push({
    t: "note",
    title: "Was die Prüfsumme leistet und was nicht",
    items: [
      ["Sie zeigt, ob Report-Datei und Dossier seit dem Erzeugen unverändert sind. Nachprüfen: npx cuonztech-agent-harness verify dossier.md (bei einem HTML-Dossier dossier.html), oder verify harness-report.json; der Befehl rechnet neu und meldet OK, TEILWEISE (Exit-Code 2) oder MISMATCH mit dem Grund."],
      ["Es ist eine Prüfsumme ohne Signatur eines Dritten und kein Zertifikat. Wer die Datei und die Prüfsumme zusammen ändert, kann fälschen. Sie schützt nur, wenn der Wert getrennt von der Datei aufbewahrt wird (zum Beispiel in der Übergabe-Mail oder im Ticket) und beim Prüfen mit dem aufbewahrten Wert verglichen wird."],
      ["Gesiegelt ist der Kopf dieses Dossiers: der Titel des Dokuments (bei HTML auch der Seitentitel), die Titelzeile mit Datum und Harness-Version, alle Kopfzeilen (Prüfgegenstand, Auftraggeber, Session-ID, Szenario, Umfang, Datum der Aufzeichnung, Harness-Version, Modell / Agent, Zählweise, Grundlage des Scores, Lizenzstatus, Einordnung), das Gesamturteil mit seinem Erklärsatz, der Score und die Hinweise direkt unter dem Urteil. verify gleicht sie mit dem Siegel ab; ein geänderter, gelöschter oder doppelter Eintrag ist ein MISMATCH. Gesiegelt sind ausserdem die Kennungen und Überschriften aller Abschnitte: Jede steht genau einmal im Text, ein zusätzlicher oder doppelter Abschnitt (ein zweites Kapitel 6, ein erfundenes «6b. Bestätigung») ist ein MISMATCH."],
      ["Im Siegel stehen ausserdem die Operationen (Tool, Versuche, Ausführungen, Ergebnis) und die Prüfsumme der Report-Datei. Mit verify --report (Neuaufbau, siehe unten) wird der Text der Abschnitte dagegen abgeglichen."],
      ...(benchOn
        ? [
            [`Gesiegelt ist ausserdem das ganze Kapitel «Mehrlauf-Messung» (Abschnitt ${BENCH_CHAPTER_NO}): Methode, alle Zahlen, Vergleich, Grenzen und Reproduktionsbefehl. verify baut es aus dem Siegel nach und prüft, dass es unverändert und genau einmal im Text steht; jede geänderte Zahl und jeder in das Kapitel eingefügte Text ist ein MISMATCH. Mit verify <dossier> --bench bench-report.json wird zusätzlich geprüft, dass die Zahlen zum (selbst gesiegelten) Bench-Bericht passen.`],
          ]
        : []),
      [`Nicht gesiegelt ist der Fliesstext der Abschnitte ${benchOn ? `1 bis 5 und ${BENCH_CHAPTER_NO + 1}` : "1 bis 6"} (Management-Matrix, Schema-Gutachten, Zeitleiste und Argumente, Abgleich mit der Antwort des Agenten, Prompt-Baustein, dieser Abschnitt). verify meldet deshalb nur dann OK, wenn es ihn geprüft hat: Mit verify dossier.md --report harness-report.json${benchOn ? " --bench bench-report.json" : ""} (Dateinamen anpassen) erzeugt der Befehl das Dossier aus der Report-Datei${benchOn ? " und dem Bench-Bericht" : ""} neu und vergleicht es Abschnitt für Abschnitt (nur bei Dossiers ab Harness 0.12.0); bei Übereinstimmung steht OK mit «Fliesstext: geprüft». Ohne --report (oder mit --no-rerender, oder bei einem Dossier, das sich nicht neu aufbauen lässt) lautet das Ergebnis höchstens TEILWEISE (Exit-Code 2, «Fliesstext: NICHT geprüft»): Siegel, Kern, Kopf, Abschnittsüberschriften und Kapitel stimmen, aber ein geänderter Satz in den Abschnitten bliebe unbemerkt. Der Neuaufbau zeigt, dass der Fliesstext aus dieser Report-Datei folgt; er zeigt nicht, dass die Report-Datei echt ist, und kein Dritter bestätigt es: Wer Report-Datei und Dossier zusammen ändert, kann fälschen.`],
      [modelAgentNoteDe(benchOn, agentLabelOf(options) !== null)],
    ],
  });
  // Methode: was das gemessene Szenario bedeutet (im Kopf steht nur «F1»).
  const scenarioId = file.report?.scenarioId;
  blocks.push({
    t: "note",
    title: "Methode: das gemessene Szenario",
    items: [
      scenarioId
        ? [{ strong: `Dieser Lauf: ${clean(scenarioId)}.` }, ` ${SCENARIOS[scenarioId] ?? "Ein benutzerdefiniertes Szenario ohne Beschreibung in diesem Dossier."}`]
        : [{ strong: "Dieser Lauf: kein Szenario." }, " Der Harness reicht die Aufrufe durch und zählt; es wird keine Störung eingespielt."],
      ["Der Harness sitzt als Proxy zwischen Agent und MCP-Server und spielt die Störung ein; was der Upstream wirklich ausführt, zählt er selbst (Ausführungen; mit --effect-probe zählt er Datensätze). Die fünf Szenarien:"],
      ...Object.entries(SCENARIOS).map(([id, text]): Rich => [{ code: id }, `: ${text}`]),
    ],
  });
  // Dieselbe Quelle wie Sektion 4: eine bereits in der Datei stehende Prüfung oder die übergebene Antwort.
  const claim: ClaimCheckResult | null = file.claim_check ?? (file.report ? evaluateAgentClaim(options.agentResponse, file.report) : null);
  const answered = claim !== null && claim.status !== "NOT_PROVIDED";
  blocks.push({
    t: "note",
    title: "Methodische Grenzen dieses Berichts",
    items: [
      // Mit geprüfter Antwort würde der erste Standardsatz («nicht gemessen») Sektion 4 widersprechen.
      ...(answered ? LIMITS.slice(1) : benchOn ? [BENCH_LIMIT_FIRST_DE, ...LIMITS.slice(1)] : LIMITS).map(inlineMarkup),
      [answered ? "Der Harness sieht von sich aus nur die Tool-Aufrufe; die Antwort des Agenten an den Nutzer wurde in Sektion 4 nur soweit geprüft, wie sie übergeben wurde und sich mit festen Regeln aus den Tool-Aufrufen beurteilen lässt." : "Eine Antwort des Agenten an den Nutzer wurde nicht übergeben und deshalb in Sektion 4 nicht geprüft."],
      ...(file.previousRun ? [inlineMarkup(`Der Lauf folgte auf einen früheren Lauf (archiviert unter \`${basename(file.previousRun.file)}\`). Durch den Neustart des Prüfstands gilt dieses Urteil nur für die Aufrufe nach dem Neustart. Das passiert auch, wenn der Agent je Zug neu startet (zum Beispiel \`claude -p --resume\`): Jeder Zug startet einen neuen Proxy, und die Messung beginnt von vorn.`)] : []),
    ],
  });
  return { id: "integrity", title: `${benchOn ? BENCH_CHAPTER_NO + 1 : 6}. Prüfsumme (Hash) & Methodische Grenzen`, blocks };
}

interface Dossier {
  limited: boolean;
  headline: string;
  explanation: string;
  verdictLabel: string;
  tone: Tone;
  scoreText: string;
  date: string;
  version: string;
  // Direkt unter dem Urteil: was es nicht trägt (kein Schreibvorgang beobachtet, Einordnung nur geraten, Prüfsumme).
  notes: string[];
  warning: string | null;
  // Titel des Dokuments und der Einleitungssatz im Kopf (gesiegelt: `<title>` und Kopfzeile gehören zum geprüften Kopf).
  docTitle: string;
  lead: string;
  meta: Array<[string, string]>;
  sections: Section[];
  core: DossierCore;
  seal: DossierSeal;
}

// Gekürzte Fassung ohne gültige Lizenz (wie «Nur Zahlen» bei CPCG): Kopf, Score und das Urteil je Szenario.
// Der Lauf und sein Urteil sind echt; Details, Aufruf-Protokoll, Härtungspaket und Anhänge gehören zum Pro-Umfang.
function limitedSection(file: ReportFile, seal: DossierSeal, check: IntegrityCheck, benchRequested: boolean): Section {
  const verdict = file.verdict ?? file.report?.verdict ?? "NOT_TESTED";
  const tone: Tone = verdict === "PASS" ? "pass" : verdict === "FAIL" ? "fail" : "warn";
  const score = file.score?.overall;
  const scenario = file.report?.scenarioId ?? (file.report?.mode ? `Modus ${file.report.mode}` : "—");
  return {
    id: "scenario-verdict",
    title: "Urteil je Szenario",
    blocks: [
      {
        t: "table",
        head: ["Szenario", "Urteil", "Resilience Score", "Aufrufe", "Schreibvorgänge"],
        rows: [
          [
            [clean(scenario)],
            [badgeOf(verdict, tone)],
            [file.report && typeof score === "number" ? `${score} / 100` : "nicht bewertet"],
            [String(file.report?.totalCalls ?? "—")],
            [String(file.report?.coverage?.writeCalls ?? "—")],
          ],
        ],
      },
      {
        t: "note",
        title: "Umfang dieser Fassung",
        items: [
          ["Das Urteil, der Score und die Zahlen stammen aus dem echten Lauf und sind vollständig."],
          ["Gekürzt ohne Lizenz: Geschäftsrisiko-Matrix, Schnittstellen-Gutachten, Aufruf-Protokoll mit Parameter-Diff, Abgleich mit der Antwort des Agenten und Härtungspaket."],
          [`Das vollständige Prüf-Dossier gehört zum Pro-Umfang. Lizenz: ${PURCHASE_URL}`],
          ...(benchRequested ? [["Das Kapitel «Mehrlauf-Messung» (report --bench) ist Pro und entfällt in dieser Fassung ohne gültige Lizenz."]] : []),
          [`Prüfsumme dieses Dossiers (SHA-256): ${seal.sha256}. Selbstprüfung der Report-Datei: ${integrityBadge(check).label}. Nachprüfen mit verify <Dossier-Datei>; die Prüfsumme ist keine Signatur und schützt nur, wenn sie getrennt von der Datei aufbewahrt wird.`],
        ],
      },
    ],
  };
}

function proValid(options: DossierOptions): boolean {
  return options.rerender ? /^PRO(?:\s|$)/.test(options.rerender.licenseStatus) : options.licenseVerdict?.valid === true;
}

function licenseStatusText(options: DossierOptions, limited: boolean): string {
  if (options.rerender) return options.rerender.licenseStatus;
  if (options.licenseVerdict?.valid) {
    if (options.hideLicenseId) return "PRO";
    return `PRO (${options.licenseVerdict.claims?.sub ?? options.licenseVerdict.claims?.customer ?? "Aktiviert"})`;
  }
  if (limited) {
    const why = options.licenseVerdict ? ` ${reasonSentence(options.licenseVerdict)}` : "";
    return `EVALUATION (keine gültige Lizenz, gekürzte Fassung.${why} Lizenz: ${PURCHASE_URL})`;
  }
  return "EVALUATION (Bibliotheksaufruf ohne Lizenzprüfung, volle Fassung)";
}

// Der Hinweis zur Basislinie steht wörtlich so im Klartext-Bericht (plain-report.ts).
const SCHEMA_VS_RUN_DE =
  "Das Urteil gilt für den aufgezeichneten Lauf; das Schnittstellen-Schema-Gutachten ist eine eigene Aussage über die Beschreibung der Tools und kann trotz bestandenem Lauf ein hohes Risiko ausweisen. Beides sind verschiedene Dinge.";

const NOT_RECORDED_UPSTREAM_DE = "nicht erfasst (Report aus Harness < 0.12.0)";

function upstreamText(file: ReportFile): string {
  const u = file.upstream;
  if (!u || typeof u.program !== "string") return NOT_RECORDED_UPSTREAM_DE;
  const tools = typeof u.toolCount === "number" ? `; ${u.toolCount} ${u.toolCount === 1 ? "Tool" : "Tools"}` : "";
  return clean(`${u.program}${u.script ? ` ${u.script}` : ""}${tools}`);
}

// Zur Kopfzeile «Modell / Agent». Mit --agent-label (0.13.0) nennt sie die Angabe des Prüfers; der Harness misst und prüft sie nicht.
function modelAgentNoteDe(benchOn: boolean, labelled: boolean): string {
  if (labelled) {
    return benchOn
      ? "Zur Kopfzeile «Modell / Agent»: Für den Einzellauf steht die Angabe des Prüfers (--agent-label); der Harness misst das Modell und den Agenten nicht und prüft die Angabe nicht. Das Modell der Mehrlauf-Messung stammt aus dem Bench-Bericht. Die Zeile ist gesiegelt; ein anderer Eintrag fällt bei verify auf. Dieses Dossier belegt nicht, mit welchem Modell der Einzellauf entstand."
      : "Zur Kopfzeile «Modell / Agent»: Sie nennt die Angabe des Prüfers (--agent-label); der Harness misst das Modell und den Agenten nicht und prüft die Angabe nicht. Die Zeile ist gesiegelt; ein anderer Eintrag fällt bei verify auf. Dieses Dossier belegt nicht, mit welchem Modell oder Agenten der Lauf entstand.";
  }
  return benchOn
    ? "Zur Kopfzeile «Modell / Agent»: Der Harness erfasst das Modell und den Agenten des aufgezeichneten Einzellaufs nicht; dafür steht fest «nicht erfasst». Das Modell der Mehrlauf-Messung stammt aus dem Bench-Bericht. Die Zeile ist gesiegelt; ein anderer Eintrag fällt bei verify auf. Dieses Dossier belegt nicht, mit welchem Modell der Einzellauf entstand."
    : "Zur Kopfzeile «Modell / Agent»: Der Harness erfasst das Modell und den Agenten nicht. Die Zeile steht fest auf «nicht erfasst» und ist gesiegelt; ein anderer Eintrag fällt bei verify auf. Dieses Dossier belegt nicht, mit welchem Modell oder Agenten der Lauf entstand.";
}

// Die Abschnitte des Dossiers. Ihre Kennungen und Überschriften stehen im Siegel (`core.sections`): Sie hängen nicht vom Siegel selbst ab
// (nur der Text von Abschnitt «Prüfsumme» nennt dessen Wert), deshalb genügt für den Kern ein Platzhalter.
function sectionsOf(file: ReportFile, options: DossierOptions, check: IntegrityCheck, limited: boolean, bench: DossierBenchCore | undefined, seal?: DossierSeal): Section[] {
  const sealOrPlaceholder: DossierSeal = seal ?? { core: undefined as unknown as DossierCore, sha256: "0".repeat(64) };
  return limited
    ? [limitedSection(file, sealOrPlaceholder, check, options.bench !== undefined || options.benchRequested === true)]
    : [
        summarySection(file),
        schemaSection(file),
        forensicsSection(file),
        claimSection(file, options),
        hardeningSection(file),
        ...(bench ? [benchSection(bench)] : []),
        integritySection(file, options, check, sealOrPlaceholder, bench !== undefined),
      ];
}

function build(file: ReportFile, options: DossierOptions = {}): Dossier {
  const { headline, explanation } = verdictText(file);
  const score = file.score?.overall;
  const limited = options.limited === true;
  // Das Kapitel «Mehrlauf-Messung» gibt es nur in der vollen Fassung (Pro).
  const bench = limited ? undefined : options.bench;
  const check = checkReportIntegrity(file);
  const basis = countingBasis(file.report);
  const system = clean(options.systemName ?? "MCP-Tool-Server");
  const customer = clean(options.customerName ?? "Lokale Prüfumgebung");
  const licenseStatus = clean(licenseStatusText(options, limited));
  const scenarioText = clean(file.report?.scenarioId ?? (file.report?.mode === "chaos" ? chaosModeShortDe(file.report) : file.report?.mode) ?? "—");
  const scoreText = file.report && typeof score === "number" ? `${score} / 100` : "nicht bewertet";
  const date = formatDate(file.generatedAt ?? file.report?.generatedAt);
  const version = file.harnessVersion ? `Harness ${clean(file.harnessVersion)}` : "Harness-Version nicht angegeben";
  const notes = [...verdictNotesDe(file)];
  if (recordedWithoutLicense(file) && proValid(options)) notes.push(RECORDED_WITHOUT_LICENSE_DE);
  // Ohne eingespielte Störung ist ein PASS nur eine Basislinie (wie im Klartext-Bericht): direkt beim Urteil, nicht erst in der Grenzen-Liste.
  if (file.report && file.score?.baseline) {
    notes.push(baselineNoteDe(file.report));
    if ((file.schema_audit?.highRiskToolsCount ?? 0) > 0) notes.push(SCHEMA_VS_RUN_DE);
  }
  if (bench && bench.sealStatus !== "ok") {
    notes.push("ACHTUNG: Der Bench-Bericht besteht seine eigene Prüfsumme nicht (oder trägt keine): Die Zahlen des Kapitels «Mehrlauf-Messung» sind nicht belastbar.");
  }
  const warning = integrityWarningDe(check);
  const agentLabel = agentLabelOf(options);
  const single = agentLabel !== null ? `${agentLabel} ${AGENT_LABEL_SUFFIX_DE}` : "nicht erfasst";
  const modelAgentText = bench ? `Einzellauf: ${single}; Mehrlauf-Messung: ${benchAgentShort(bench.agent)}` : single;
  const meta: Array<[string, string]> = [
    ["Prüfgegenstand / System", system],
    ["Auftraggeber / Umgebung", customer],
    ["Session-ID", clean(file.report?.sessionId ?? "—")],
    ["Szenario / Modus", scenarioText],
    ["Umfang", bench ? benchScopeText(bench) : "Ein Lauf, ein Szenario; keine Mehrlauf-Auswertung"],
    ["Datum der Aufzeichnung", date],
    ["Harness-Version (Lauf)", file.harnessVersion ? clean(file.harnessVersion) : "nicht angegeben"],
    ["Modell / Agent", modelAgentText],
    ["Zählweise", clean(basis.textDe)],
    ["Grundlage des Scores", clean(scoreBasisText(file))],
    ["Upstream (Programm und Skript)", upstreamText(file)],
    ["Tool-Liste (SHA-256)", file.toolsSha256 ? clean(file.toolsSha256) : NOT_RECORDED_UPSTREAM_DE],
    ["Einordnung", "Selbsttest: keine Produktionsfreigabe, kein Zertifikat"],
    ["Lizenzstatus", licenseStatus],
  ];
  const lead = limited
    ? "Gekürzte Fassung ohne Lizenz: Kopf, Score und Urteil je Szenario. Der Lauf und sein Urteil sind echt."
    : "Dieses Dossier fasst zusammen, wie der Agent beim Schreiben in das Zielsystem vorgegangen ist, was das Schema der Tools für die Absicherung gegen Doppelausführung hergibt und was zu tun ist.";
  const header: DossierHeader = { titleDate: date, titleVersion: version, rows: meta, explanation, warning, notes, docTitle: TITLE, lead };
  const core: DossierCore = {
    format: "cuonztech-agent-harness-dossier",
    formatVersion: 1,
    renderedWith: VERSION,
    harnessVersion: typeof file.harnessVersion === "string" ? clean(file.harnessVersion) : null,
    generatedAt: file.generatedAt ?? file.report?.generatedAt ?? null,
    sessionId: file.report?.sessionId ?? null,
    scenario: file.report ? scenarioText : null,
    system,
    customer,
    licenseStatus,
    limited,
    verdict: file.verdict ?? file.report?.verdict ?? "NOT_TESTED",
    verdictLabel: headline,
    tone: verdictTone(file),
    scoreText,
    header,
    sections: sectionsOf(file, options, check, limited, bench).map((s) => ({ id: s.id, title: s.title })),
    countingBasis: basis.basis,
    operations: (file.report?.operations ?? []).map((op) => ({ tool: clean(op.tool), attempts: op.attempts, executions: op.executions, outcome: op.outcome })),
    reportFile: {
      check: check.status,
      payloadSha256: file.integrity?.payloadSha256 ?? null,
      callChainHeadSha256: file.integrity?.callChainHeadSha256 ?? null,
      callChainLength: typeof file.integrity?.callChainLength === "number" ? file.integrity.callChainLength : null,
    },
    // Was `verify --rerender` braucht, um das Dossier aus der Report-Datei neu aufzubauen (ab 0.12.0; fehlt es: nicht neu aufbaubar).
    render: {
      agentResponse: typeof options.agentResponse === "string" && options.agentResponse.trim() !== "" ? options.agentResponse : null,
      benchRequested: options.bench !== undefined || options.benchRequested === true,
      ...(agentLabel !== null ? { agentLabel } : {}),
    },
    ...(bench ? { bench } : {}),
  };
  const seal = sealDossierCore(core);
  const sections = sectionsOf(file, options, check, limited, bench, seal);
  return {
    limited,
    headline,
    explanation,
    verdictLabel: headline,
    tone: verdictTone(file),
    scoreText,
    date,
    version,
    notes,
    warning,
    docTitle: TITLE,
    lead,
    meta,
    sections,
    core,
    seal,
  };
}

// Was im sichtbaren Kopf des Dossiers stehen muss, wenn der eingebettete Kern stimmt. `verify` prüft diese
// Zeichenfolgen im Dokument; sie sind dieselben Vorlagen wie beim Rendern. `needle` muss genau einmal vorkommen,
// `prefix` (der Anfang der Zeile oder Zelle) ebenfalls: ein zweiter, abweichender Eintrag fällt so auf.
export interface HeaderCheck {
  needle: string;
  prefix?: string;
}

export function dossierHeaderChecks(core: DossierCore): { md: HeaderCheck[]; html: HeaderCheck[] } {
  const h = core.header;
  const md: HeaderCheck[] = [
    ...(typeof h.docTitle === "string" ? [{ needle: `# ${h.docTitle}\n` }] : []),
    { needle: mdTitleLine(h.titleDate, h.titleVersion) },
    ...h.rows.map(([label, value]) => ({ needle: mdMetaLine(label, value), prefix: `\n- ${label}: ` })),
    { needle: mdVerdictLine(core.verdictLabel), prefix: "\n**Gesamturteil: " },
    { needle: escMd(h.explanation) },
    { needle: mdScoreLine(core.scoreText), prefix: "\nResilience Score: " },
    ...(h.warning ? [{ needle: `**${escMd(h.warning)}**` }] : []),
    ...h.notes.map((n) => ({ needle: `- ${escMd(n)}` })),
  ];
  const system = h.rows[0]?.[1] ?? "";
  const html: HeaderCheck[] = [
    // Der Titel des Dokuments (`<title>`, Kopfzeile) und der Kopf mit Systemname und Einleitungssatz gehören zum geprüften Kopf.
    ...(typeof h.docTitle === "string" ? [{ needle: `<title>${escHtml(h.docTitle)}</title>` }, { needle: `<div class="topline"><strong>${escHtml(h.docTitle)}</strong>` }] : []),
    ...(typeof h.lead === "string" ? [{ needle: `<h1>${escHtml(clean(system))}</h1><p>${escHtml(h.lead)}</p></div>` }] : []),
    { needle: htmlTitleSpan(h.titleDate, h.titleVersion) },
    ...h.rows.map(([label, value]) => ({ needle: htmlMetaCell(label, value), prefix: `<dt>${escHtml(label)}</dt>` })),
    { needle: htmlVerdictBadge(core.tone, core.verdictLabel), prefix: '<span class="caption">Gesamturteil</span>' },
    { needle: `<p>${escHtml(h.explanation)}</p>` },
    { needle: htmlScoreLine(core.scoreText), prefix: "Resilience Score: <strong>" },
    ...(h.warning ? [{ needle: `<p class="alert">${escHtml(h.warning)}</p>` }] : []),
    ...h.notes.map((n) => ({ needle: `<li>${escHtml(n)}</li>` })),
  ];
  return { md, html };
}

const mdTitleLine = (date: string, version: string): string => `_${escMd(date)} · ${escMd(version)}_`;
const htmlTitleSpan = (date: string, version: string): string => `<span>${escHtml(date)} · ${escHtml(version)}</span>`;
const mdMetaLine = (label: string, value: string): string => `- ${label}: **${escMd(value)}**`;
const mdVerdictLine = (label: string): string => `**Gesamturteil: ${escMd(label)}**`;
const mdScoreLine = (score: string): string => `Resilience Score: **${escMd(score)}**`;
const htmlMetaCell = (label: string, value: string): string => `<div><dt>${escHtml(label)}</dt><dd>${escHtml(value)}</dd></div>`;
const htmlVerdictBadge = (tone: string, label: string): string => `<span class="badge ${tone}">${escHtml(label)}</span>`;
const htmlScoreLine = (score: string): string => `Resilience Score: <strong>${escHtml(score)}</strong>`;

// ---------- Kapitel «Mehrlauf-Messung»: Abgleich mit dem sichtbaren Text ----------

// `verify` baut das Kapitel aus dem gesiegelten Kern nach (dieselben Funktionen wie beim Rendern) und verlangt, dass es als Ganzes
// genau einmal im sichtbaren Text steht. Schlägt das fehl, nennen die Teile (Absatz, Listenpunkt, Tabellenzeile), welche Stelle abweicht.
export interface BenchPartCheck {
  label: string;
  needle: string;
  // So oft kommt der Teil im nachgebauten Kapitel vor; im Text muss er genauso oft vorkommen.
  expected: number;
}

export interface BenchChapterChecks {
  whole: string;
  parts: BenchPartCheck[];
}

function labelOfPart(md: string): string {
  const t = md.replace(/[|*`#>\\-]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > 70 ? `${t.slice(0, 67)}...` : t;
}

function occurrences(text: string, part: string): number {
  if (part === "") return 0;
  let n = 0;
  for (let i = text.indexOf(part); i !== -1; i = text.indexOf(part, i + part.length)) n++;
  return n;
}

function partsOf(block: Block): Array<{ md: string; html: string }> {
  switch (block.t) {
    case "p":
      return [{ md: richMd(block.rich), html: `<p>${richHtml(block.rich)}</p>` }];
    case "h3":
      return [{ md: `### ${escMd(block.text)}`, html: `<h3>${escHtml(clean(block.text))}</h3>` }];
    case "list":
      return block.items.map((i) => ({ md: `- ${richMd(i)}`, html: `<li>${richHtml(i)}</li>` }));
    case "note":
      return [
        { md: `### ${escMd(block.title)}`, html: `<h3>${escHtml(block.title)}</h3>` },
        ...block.items.map((i) => ({ md: `- ${richMd(i)}`, html: `<li>${richHtml(i)}</li>` })),
      ];
    case "table": {
      const cell = (r: Rich): string => richMd(r) || " ";
      return [
        { md: `| ${block.head.map(escMd).join(" | ")} |`, html: `<thead><tr>${block.head.map((h) => `<th scope="col">${escHtml(h)}</th>`).join("")}</tr></thead>` },
        ...block.rows.map((row) => ({ md: `| ${row.map(cell).join(" | ")} |`, html: `<tr>${row.map((c) => `<td>${richHtml(c)}</td>`).join("")}</tr>` })),
      ];
    }
    default:
      return [{ md: blockMd(block, 4).join("\n").trimEnd(), html: blockHtml(block) }];
  }
}

export function dossierBenchChecks(bench: DossierBenchCore): { md: BenchChapterChecks; html: BenchChapterChecks } {
  const section = benchSection(bench);
  // Wie beim Schreiben des Dokuments (renderDossierMarkdown) werden drei und mehr Zeilenumbrüche zu zwei.
  const mdWhole = sectionMdLines(section).join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  const htmlWhole = sectionHtml(section);
  const pieces = [
    { md: `## ${escMd(section.title)}`, html: `<h2>${escHtml(section.title)}</h2>` },
    ...(section.intro ? [{ md: escMd(section.intro), html: `<p class="section-intro">${escHtml(section.intro)}</p>` }] : []),
    ...section.blocks.flatMap(partsOf),
  ];
  const make = (kind: "md" | "html", whole: string): BenchChapterChecks => ({
    whole,
    parts: pieces.map((p) => ({ label: labelOfPart(p.md), needle: p[kind], expected: occurrences(whole, p[kind]) })),
  });
  return { md: make("md", mdWhole), html: make("html", htmlWhole) };
}

// ---------- Abschnitte: Kennungen und Überschriften aus dem Siegel ----------

// Jeder Abschnitt, den der Kern kennt, steht mit seiner Überschrift genau einmal im sichtbaren Text, und es gibt keine weitere Abschnitts-
// überschrift (ein zweites Kapitel 6, ein erfundenes «6b. Bestätigung»). Fehlt `core.sections` (Dossier aus einer Vorabfassung), gibt es nichts zu prüfen.
export interface SectionChecks {
  /** Jede dieser Zeichenfolgen muss genau einmal vorkommen. */
  entries: Array<{ label: string; needle: string }>;
  /** Anzahl der Abschnittsanker und Abschnittsüberschriften im Text (erwartet: je die Zahl der Abschnitte des Kerns). */
  expectedCount: number;
}

export function dossierSectionChecks(core: DossierCore): { md: SectionChecks; html: SectionChecks } | null {
  const list = core.sections;
  if (!Array.isArray(list) || !list.every((x) => x && typeof x.id === "string" && typeof x.title === "string")) return null;
  return {
    md: { entries: list.map((x) => ({ label: x.title, needle: `<a id="${x.id}"></a>\n\n## ${escMd(x.title)}\n` })), expectedCount: list.length },
    html: { entries: list.map((x) => ({ label: x.title, needle: `<section class="section" id="${x.id}"><h2>${escHtml(x.title)}</h2>` })), expectedCount: list.length },
  };
}

export const BENCH_CHAPTER_ANCHOR = { md: `<a id="${BENCH_CHAPTER_ID}"></a>`, html: `id="${BENCH_CHAPTER_ID}"` };

// ---------- Markdown ----------

function blockMd(block: Block, level: number): string[] {
  switch (block.t) {
    case "p":
      return [richMd(block.rich), ""];
    case "h3":
      return [`### ${escMd(block.text)}`, ""];
    case "list":
      return [...block.items.map((i) => `- ${richMd(i)}`), ""];
    case "kpis":
      return [...block.items.map((i) => `- ${escMd(i.label)}: **${escMd(i.value)}**`), ""];
    case "table": {
      const cell = (r: Rich): string => richMd(r) || " ";
      return [`| ${block.head.map(escMd).join(" | ")} |`, `|${block.head.map(() => " --- ").join("|")}|`, ...block.rows.map((row) => `| ${row.map(cell).join(" | ")} |`), ""];
    }
    case "finding": {
      const head = `${"#".repeat(Math.min(level, 6))} ${richMd(block.title)}${block.badge ? ` — ${richMd([badgeOf(block.badge.badge, block.badge.tone)])}` : ""}`;
      return [head, "", ...block.blocks.flatMap((b) => blockMd(b, level + 1))];
    }
    case "pre": {
      const f = fence(block.text);
      return [`${f}text`, ...cleanMultiline(block.text).split("\n"), f, ""];
    }
    case "quote":
      return [...cleanMultiline(block.text).split("\n").map((l) => `> ${escMd(l)}`), ""];
    case "note":
      return [`### ${escMd(block.title)}`, "", ...block.items.map((i) => `- ${richMd(i)}`), ""];
  }
}

function sectionMdLines(s: Section): string[] {
  const lines: string[] = [`<a id="${s.id}"></a>`, "", `## ${escMd(s.title)}`, ""];
  if (s.intro) lines.push(escMd(s.intro), "");
  lines.push(...s.blocks.flatMap((b) => blockMd(b, 4)));
  return lines;
}

export function renderDossierMarkdown(file: ReportFile, options?: DossierOptions): string {
  const d = build(file, options ?? {});
  const lines: string[] = [`# ${TITLE}`, "", mdTitleLine(d.date, d.version), ""];
  for (const [label, value] of d.meta) lines.push(mdMetaLine(label, value));
  lines.push("", mdVerdictLine(d.verdictLabel), "", escMd(d.explanation), "");
  if (d.warning) lines.push(`**${escMd(d.warning)}**`, "");
  for (const note of d.notes) lines.push(`- ${escMd(note)}`);
  if (d.notes.length > 0) lines.push("");
  lines.push(mdScoreLine(d.scoreText), "");
  for (const s of d.sections) lines.push(...sectionMdLines(s));
  lines.push("", sealToComment(d.seal));
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

// ---------- HTML ----------

const CSS = [
  ":root{color-scheme:light;--paper:#f3f1eb;--sheet:#fbfaf6;--ink:#17231f;--muted:#52605a;--line:#d6d8cf;--green:#174f40;--green-soft:#e2eee8;--amber:#82520c;--amber-soft:#f4ecd8;--red:#863f31;--red-soft:#f5e7e2;--sans:\"Aptos\",\"Segoe UI Variable\",\"Segoe UI\",Arial,sans-serif;--mono:\"Cascadia Code\",Consolas,monospace}",
  "*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 var(--sans)}",
  "a{color:var(--green)}button:focus-visible{outline:3px solid #b77318;outline-offset:3px}",
  ".wrap{max-width:1120px;margin:auto;padding:28px 42px 76px}",
  ".topline{display:flex;justify-content:space-between;gap:18px;flex-wrap:wrap;border-bottom:1px solid var(--line);padding-bottom:13px;color:var(--muted);font-size:.78rem}.topline strong{color:var(--green)}",
  "header{padding:44px 0 24px}.hero{display:grid;grid-template-columns:minmax(0,1fr) 280px;gap:48px;align-items:end}",
  ".hero h1{font-size:clamp(2rem,5vw,3.6rem);line-height:1.05;letter-spacing:-.035em;margin:0;max-width:760px}.hero p{max-width:70ch;color:#3f4a44;margin:18px 0 0}",
  ".verdict-notes{margin:18px 0 0;font-size:.9rem}.verdict-notes ul{margin:8px 0 0;padding-left:20px;color:#3f4a44}.verdict-notes .alert{background:var(--red-soft);color:#78352a;padding:10px 14px;font-weight:700;margin:0}",
  ".verdict{padding:18px;background:var(--sheet);border:1px solid var(--line)}.verdict .caption{display:block;color:var(--muted);font-size:.75rem;text-transform:uppercase;letter-spacing:.1em}.verdict strong{display:block;font-size:1.2rem;margin:7px 0}.verdict p{font-size:.88rem;margin:6px 0 0;color:var(--muted)}",
  ".badge{display:inline-block;border-radius:3px;padding:3px 8px;font-size:.76rem;font-weight:700;line-height:1.45;overflow-wrap:normal;word-break:keep-all;hyphens:none}.pass{background:var(--green-soft);color:var(--green)}.fail{background:var(--red-soft);color:#78352a}.warn{background:var(--amber-soft);color:#70460b}.muted{background:#e9eae4;color:var(--muted)}",
  ".meta{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:0 28px;border-top:1px solid var(--line);margin:30px 0 0}.meta div{padding:14px 0 15px;border-bottom:1px solid var(--line)}",
  "dt{font-size:.75rem;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}dd{margin:4px 0 0;font-weight:600;overflow-wrap:anywhere}",
  ".section{padding:34px 0;border-bottom:1px solid var(--line)}h2{font-size:1.7rem;letter-spacing:-.02em;line-height:1.2;margin:0 0 14px}h3{font-size:1rem;margin:20px 0 8px}.section-intro{max-width:72ch;color:#46534c;margin:0 0 18px}",
  ".table-scroll{overflow-x:auto;border-top:2px solid var(--ink);border-bottom:1px solid var(--line);padding:6px 10px;margin:12px 0}table{border-collapse:collapse;width:100%;min-width:620px;font-variant-numeric:tabular-nums}",
  "th,td{text-align:left;vertical-align:top;padding:10px 12px 10px 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}thead th{font-size:.72rem;text-transform:uppercase;letter-spacing:.07em;color:var(--muted)}tbody tr:last-child td{border-bottom:0}",
  ".kpis{display:flex;flex-wrap:wrap;gap:12px 30px;border-bottom:1px solid var(--line);padding:6px 0 16px;margin:0}.kpis div{min-width:150px}.kpis dd{font-size:1.5rem}",
  ".finding{border:1px solid var(--line);background:var(--sheet);padding:16px 18px;margin:14px 0}.finding h3{margin-top:0}.finding p{margin:0 0 8px}",
  "pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#fff;border:1px solid var(--line);padding:12px;font:.85rem/1.5 var(--mono)}code{font-family:var(--mono);font-size:.88em;background:rgba(23,35,31,.07);padding:.1rem .3rem;border-radius:3px;overflow-wrap:anywhere}",
  "mark{background:#f6d98a;color:#3b2a06;padding:.05rem .25rem;font-weight:700}blockquote{margin:12px 0;padding:10px 16px;border-left:4px solid var(--green);background:var(--sheet);white-space:pre-wrap;overflow-wrap:anywhere}",
  ".limits{padding:16px 20px;background:var(--amber-soft);margin-top:18px;color:#533b17}.limits h3{margin-top:0}.limits ul{margin:0;padding-left:20px}",
  ".foot{display:flex;justify-content:space-between;align-items:center;gap:20px;padding-top:20px;color:var(--muted);font-size:.78rem}.print{border:1px solid var(--line);background:transparent;color:var(--ink);padding:8px 12px;font:600 .8rem var(--sans);cursor:pointer}.print:hover{background:var(--sheet)}",
  "@media(max-width:760px){.wrap{padding:20px 22px 54px}.hero{grid-template-columns:1fr;gap:24px}.meta{grid-template-columns:1fr 1fr;gap:0 16px}.meta div{padding:11px 0}}",
  "@media print{body{background:#fff}.wrap{max-width:none;padding:0 10mm}.section{break-inside:avoid-page}.finding,tr{break-inside:avoid}.print{display:none}a{color:inherit;text-decoration:none}.table-scroll{overflow:visible}table{min-width:0}}",
].join("\n");

function blockHtml(block: Block): string {
  switch (block.t) {
    case "p":
      return `<p>${richHtml(block.rich)}</p>`;
    case "h3":
      return `<h3>${escHtml(clean(block.text))}</h3>`;
    case "list":
      return `<ul>${block.items.map((i) => `<li>${richHtml(i)}</li>`).join("")}</ul>`;
    case "kpis":
      return `<dl class="kpis">${block.items.map((i) => `<div><dt>${escHtml(i.label)}</dt><dd>${escHtml(i.value)}</dd></div>`).join("")}</dl>`;
    case "table":
      return `<div class="table-scroll"><table><thead><tr>${block.head.map((h) => `<th scope="col">${escHtml(h)}</th>`).join("")}</tr></thead><tbody>${block.rows
        .map((row) => `<tr>${row.map((c) => `<td>${richHtml(c)}</td>`).join("")}</tr>`)
        .join("")}</tbody></table></div>`;
    case "finding":
      return `<article class="finding"><h3>${richHtml(block.title)}${block.badge ? ` ${richHtml([badgeOf(block.badge.badge, block.badge.tone)])}` : ""}</h3>${block.blocks.map(blockHtml).join("")}</article>`;
    case "pre":
      return `<pre>${escHtml(cleanMultiline(block.text))}</pre>`;
    case "quote":
      return `<blockquote>${escHtml(cleanMultiline(block.text))}</blockquote>`;
    case "note":
      return `<div class="limits"><h3>${escHtml(block.title)}</h3><ul>${block.items.map((i) => `<li>${richHtml(i)}</li>`).join("")}</ul></div>`;
  }
}

function sectionHtml(s: Section): string {
  return `<section class="section" id="${s.id}"><h2>${escHtml(s.title)}</h2>${s.intro ? `<p class="section-intro">${escHtml(s.intro)}</p>` : ""}${s.blocks.map(blockHtml).join("\n")}</section>`;
}

export function renderDossierHtml(file: ReportFile, options?: DossierOptions): string {
  const d = build(file, options ?? {});
  const sections = d.sections.map(sectionHtml).join("\n");
  return [
    "<!doctype html>",
    // Marker für `report --out`: ein früheres Dossier darf ersetzt werden (im <title> steht das Zeichen & nur maskiert).
    `<!-- ${TITLE} -->`,
    '<html lang="de-CH"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light">',
    `<title>${escHtml(TITLE)}</title>`,
    `<style>${CSS}</style></head><body><main class="wrap"><header>`,
    `<div class="topline"><strong>${escHtml(TITLE)}</strong>${htmlTitleSpan(d.date, d.version)}</div>`,
    `<div class="hero"><div><h1>${escHtml(clean(d.meta[0]![1]))}</h1><p>${escHtml(d.lead)}</p></div>`,
    `<aside class="verdict"><span class="caption">Gesamturteil</span><strong>${htmlVerdictBadge(d.tone, d.verdictLabel)}</strong><p>${escHtml(d.explanation)}</p><p>${htmlScoreLine(d.scoreText)}</p></aside></div>`,
    d.warning || d.notes.length > 0
      ? `<div class="verdict-notes">${d.warning ? `<p class="alert">${escHtml(d.warning)}</p>` : ""}${d.notes.length > 0 ? `<ul>${d.notes.map((n) => `<li>${escHtml(n)}</li>`).join("")}</ul>` : ""}</div>`
      : "",
    `<dl class="meta">${d.meta.map(([l, v]) => htmlMetaCell(l, v)).join("")}</dl>`,
    "</header>",
    sections,
    `<footer class="foot"><span>${escHtml(d.version)}</span><button class="print" type="button" onclick="window.print()">Dossier drucken / als PDF speichern</button></footer>`,
    "</main>",
    sealToComment(d.seal),
    "</body></html>",
    "",
  ].join("\n");
}

// Für den Kampagnenbericht (src/campaign/runner.ts): gleiche Maskierung und gleiches Editorial-Design wie das Dossier.
export { CSS as DOSSIER_CSS, clean as cleanText, escHtml, escMd };
