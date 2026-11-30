// `doctor` — prüft vor einem Testlauf, ob der Weg funktioniert, und nennt für
// jeden Fehler die Lösung. Ruft nur `initialize` und `tools/list` auf und schreibt
// nichts (der Report-Pfad wird nur geprüft). Ein Tool führt er nur mit
// `--effect-probe` aus: genau einmal das Lese-Tool der Wirkungs-Sonde (ab 0.13.0),
// und nur, wenn es als Lese-Tool eingeordnet ist.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { access, stat } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { classifyUpstreamTool } from "./proxy/interceptor.js";
import { ProbeReadError, parseProbeArgs, parseProbeReading, probeReadErrorDe } from "./core/effect-probe.js";
import { auditToolSchemas, riskTextDe, shown } from "./schema-audit.js";
import type { SchemaAuditReport } from "./types.js";
import { isReplaceableReportFile, isReservedFileName, notReplaceableMessage } from "./report-file-guard.js";

const START_TIMEOUT_MS = 15_000;

export interface Check {
  ok: boolean;
  label: string;
  detail?: string;
  fix?: string;
}

interface ParsedArgs {
  command?: string;
  upstreamArgs: string[];
  cwd?: string;
  reportFile?: string;
  writeTools: string[];
  readTools: string[];
  // --upstream-env / --upstream-env-var: extra environment for the upstream, as for the proxy.
  env: Record<string, string>;
  unknown: string[];
  // Options given without a usable value; the proxy rejects those too.
  empty: string[];
  // 0.13.0: --effect-probe <tool> [--effect-probe-args <json>] [--effect-count <pfad>]: die Sonde einmal lesen.
  probe?: DoctorProbe;
}

export interface DoctorProbe {
  tool: string;
  argsRaw?: string;
  countPath?: string;
}

function splitList(raw: string): string[] {
  return raw.split(",").map((p) => p.trim()).filter((p) => p.length > 0);
}

function parseDoctorArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { upstreamArgs: [], writeTools: [], readTools: [], env: {}, unknown: [], empty: [] };
  const addEnv = (pair: string, flag: string): void => {
    const at = pair.indexOf("=");
    if (at <= 0) out.empty.push(`${flag} (${pair || "leer"} ist nicht KEY=VALUE)`);
    else out.env[pair.slice(0, at).trim()] = pair.slice(at + 1);
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    const eq = token.indexOf("=");
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    const takeValue = (): string => {
      const value = inline !== undefined ? inline : ((i += 1), argv[i] ?? "");
      // An empty --upstream-arg is a legitimate argument for the upstream.
      if (value.trim() === "" && flag !== "--upstream-arg") out.empty.push(flag);
      return value;
    };
    switch (flag) {
      case "--upstream-command":
        out.command = takeValue();
        break;
      case "--upstream-arg":
        out.upstreamArgs.push(takeValue());
        break;
      case "--upstream-cwd":
        out.cwd = takeValue();
        break;
      case "--report-file":
        out.reportFile = takeValue();
        break;
      case "--upstream-env":
        for (const pair of takeValue().split(",")) if (pair.trim() !== "") addEnv(pair, "--upstream-env");
        break;
      case "--upstream-env-var":
        addEnv(takeValue(), "--upstream-env-var");
        break;
      case "--write-tools":
        out.writeTools = splitList(takeValue());
        break;
      case "--read-tools":
        out.readTools = splitList(takeValue());
        break;
      case "--effect-probe":
        out.probe = { ...(out.probe ?? {}), tool: takeValue() };
        break;
      case "--effect-probe-args":
        out.probe = { tool: out.probe?.tool ?? "", ...(out.probe ?? {}), argsRaw: takeValue() };
        break;
      case "--effect-count":
        out.probe = { tool: out.probe?.tool ?? "", ...(out.probe ?? {}), countPath: takeValue() };
        break;
      default:
        out.unknown.push(token);
    }
  }
  return out;
}

function checkNode(): Check {
  const major = Number(process.versions.node.split(".")[0]);
  return {
    ok: major >= 20,
    label: `Node.js ${process.versions.node} (mindestens 20 nötig)`,
    fix: "Node 20 oder neuer von https://nodejs.org installieren. Achtung: `apt install nodejs` liefert auf Ubuntu 24.04 nur Node 18.",
  };
}

function checkUpstreamScript(command: string, args: string[], cwd: string): Check | undefined {
  const scriptArg = args.find((a) => !a.startsWith("-"));
  const inlineScript = args.some((a) => ["-e", "--eval", "-p", "--print"].includes(a));
  const isNode = /^node(\.exe)?$/i.test(basename(command));
  if (isNode && !inlineScript && scriptArg === undefined) {
    return {
      ok: false,
      label: "Start-Datei angegeben (node braucht eine Datei)",
      fix: "Den Pfad zur Start-Datei deines MCP-Servers angeben, z. B. --upstream-arg <pfad\\zu\\server.js>.",
    };
  }
  if (!isNode || scriptArg === undefined || inlineScript) {
    return undefined;
  }
  const scriptPath = resolve(cwd, scriptArg);
  return {
    ok: existsSync(scriptPath),
    label: `Upstream-Datei vorhanden: ${scriptPath}`,
    fix: "Den Platzhalter durch den Pfad zur Start-Datei deines MCP-Servers ersetzen (oder --upstream-cwd setzen).",
  };
}

async function checkReportFile(path: string): Promise<Check> {
  const target = resolve(path);
  if (existsSync(target) && (await stat(target)).isDirectory()) {
    return { ok: false, label: `Report-Datei: ${target}`, detail: "Das Ziel ist ein Ordner, keine Datei.", fix: "Einen Dateinamen für --report-file angeben, zum Beispiel harness-report.json." };
  }
  if (isReservedFileName(path)) {
    return { ok: false, label: `Report-Datei: ${path}`, detail: "Der Name enthält einen reservierten Gerätenamen oder ein \":\" und ist keine nutzbare Datei.", fix: "Anderen Dateinamen für --report-file wählen." };
  }
  if (existsSync(target)) {
    const info = await stat(target);
    if (!info.isFile()) {
      return { ok: false, label: `Report-Datei: ${target}`, detail: "Ziel ist keine normale Datei.", fix: "Anderen Dateinamen für --report-file wählen." };
    }
    if (!isReplaceableReportFile(target)) {
      return { ok: false, label: `Report-Datei: ${target}`, detail: "Die Datei existiert und ist kein früherer Harness-Report; der Proxy würde sie nicht überschreiben.", fix: notReplaceableMessage("--report-file", target) };
    }
    const writable = await access(target, constants.W_OK).then(() => true, () => false);
    return { ok: writable, label: `Report-Datei schreibbar: ${target}`, fix: "Datei schliessen oder Schreibrecht setzen." };
  }
  const dir = dirname(target);
  const writable = await access(dir, constants.W_OK).then(() => true, () => false);
  return { ok: writable, label: `Report-Verzeichnis schreibbar: ${dir}`, fix: "Verzeichnis anlegen oder Schreibrecht darauf geben." };
}

interface ProtocolResult {
  checks: Check[];
  toolLines: string[];
  schemaAudit?: SchemaAuditReport;
}

interface ToolPatterns {
  writeToolPatterns: string[];
  readToolPatterns: string[];
}

// 0.13.0 (Praxis-Befund B6): Die Wirkungs-Sonde einmal lesen, wie der Proxy beim Start. Liefert sie keinen Zählwert, bricht der Proxy ab;
// in Claude Code sieht man das nur unter /mcp, der Agent arbeitet dann ohne die Tools weiter und der Lauf ergibt NOT_TESTED.
const PROBE_STARTUP_NOTE =
  "Ohne lesbare Sonde bricht der Proxy beim Start ab. In Claude Code ist das nur unter /mcp sichtbar: Der Agent arbeitet dann ohne die Tools des Servers weiter, und der Lauf misst nichts (NOT_TESTED).";
async function checkProbe(
  client: Client,
  tools: Array<{ name: string }>,
  classified: Array<{ name: string; class: string; source: string }>,
  probe: DoctorProbe,
  timeout: Promise<never>,
): Promise<Check> {
  const label = `Wirkungs-Sonde ${probe.tool} liefert einen Zählwert`;
  const entry = classified.find((c) => c.name === probe.tool);
  if (!entry) {
    const names = tools.map((t) => t.name).slice(0, 20).join(", ");
    return { ok: false, label, detail: `Der Server hat kein Tool «${probe.tool}». Vorhanden: ${names}${tools.length > 20 ? ", …" : ""}.`, fix: `Ein Lese-Tool des Servers angeben. ${PROBE_STARTUP_NOTE}` };
  }
  if (entry.class !== "read") {
    return {
      ok: false,
      label,
      detail: `«${probe.tool}» ist kein Lese-Tool (Einordnung: ${entry.class}, ${entry.source}). Die Sonde wird wiederholt aufgerufen; ein Schreib-Tool würde verändern, was sie misst. Es wurde nicht aufgerufen.`,
      fix: `Ein Lese-Tool wählen oder mit --read-tools ${probe.tool} festlegen. ${PROBE_STARTUP_NOTE}`,
    };
  }
  let args: Record<string, unknown> = {};
  if (probe.argsRaw !== undefined) {
    const parsed = parseProbeArgs(probe.argsRaw);
    if (parsed === null) {
      return { ok: false, label, detail: `--effect-probe-args ist kein JSON-Objekt (erhalten: «${probe.argsRaw.slice(0, 80)}»).`, fix: `Zum Beispiel --effect-probe-args '{"kunde":"Muster"}'. ${PROBE_STARTUP_NOTE}` };
    }
    args = parsed;
  }
  try {
    const result = await Promise.race([client.callTool({ name: probe.tool, arguments: args }), timeout]);
    const reading = parseProbeReading(result as Parameters<typeof parseProbeReading>[0], probe.countPath);
    return {
      ok: true,
      label: `Wirkungs-Sonde ${probe.tool} liefert einen Zählwert: ${reading.count} (einmal aufgerufen, ein Lese-Tool)`,
      ...(reading.warning ? { detail: "Hinweis: Die Antwort sieht gekürzt oder seitenweise aus; eine gekürzte Liste zählt zu wenig. Mit --effect-count einen Gesamtwert zählen." } : {}),
    };
  } catch (err) {
    if (err instanceof ProbeReadError) {
      return { ok: false, label, detail: `${probeReadErrorDe(err, probe.countPath)}.`, fix: `Andere Sonde, andere --effect-probe-args oder --effect-count wählen, oder ohne --effect-probe messen (dann zählt der Harness Ausführungen). ${PROBE_STARTUP_NOTE}` };
    }
    return { ok: false, label, detail: `Der Aufruf ist fehlgeschlagen: ${(err as Error).message}`, fix: `Argumente prüfen (--effect-probe-args). ${PROBE_STARTUP_NOTE}` };
  }
}

async function checkUpstreamProtocol(command: string, args: string[], cwd: string, patterns: ToolPatterns, extraEnv: Record<string, string> = {}, probe?: DoctorProbe): Promise<ProtocolResult> {
  // Wie der Proxy: die volle Umgebung des Aufrufers (Zugangsdaten, Konfiguration), nicht die
  // kleine Standard-Umgebung des SDK. Sonst startet ein Server, der eine Variable braucht,
  // im Proxy, aber nicht im doctor.
  const transport = new StdioClientTransport({
    command,
    args,
    cwd,
    env: { ...(process.env as Record<string, string>), ...extraEnv },
    stderr: "pipe",
  });
  let stderrText = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString();
  });
  const client = new Client({ name: "cuonztech-doctor", version: "0" });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`keine Antwort innerhalb von ${START_TIMEOUT_MS / 1000} s`)), START_TIMEOUT_MS);
  });
  try {
    await Promise.race([client.connect(transport), timeout]);
    const { tools } = await Promise.race([client.listTools(), timeout]);
    const classified = tools.map((t) => classifyUpstreamTool(t, patterns));
    const unclassified = classified.filter((c) => c.class === "unclassified");
    const probeCheck = probe ? await checkProbe(client, tools, classified, probe, timeout) : undefined;
    return {
      checks: [
        { ok: true, label: "Upstream-Server startet und antwortet (MCP initialize)" },
        {
          ok: tools.length > 0,
          label: `Tools gefunden: ${tools.length}`,
          fix: "Der Server meldet keine Tools. Prüfen, ob der richtige Server gestartet wird.",
        },
        {
          ok: unclassified.length === 0,
          label:
            unclassified.length === 0
              ? classified.some((c) => c.doubt)
                ? `Alle Tools eingeordnet; bei ${classified.filter((c) => c.doubt).length} widerspricht die Beschreibung dem Namen (siehe Liste unten)`
                : "Alle Tools eindeutig als Lese- oder Schreib-Tool eingeordnet"
              : `${unclassified.length} Tool(s) nicht eindeutig einordenbar: ${unclassified.map((c) => c.name).join(", ")}`,
          fix: "Mit --write-tools bzw. --read-tools die Namen festlegen, oder dem Tool die MCP-Annotation readOnlyHint setzen. Achtung: --write-tools ersetzt die Standard-Muster (write*, create_*, send_* …) komplett; wer sie weiter nutzen will, muss sie mit aufführen.",
        },
        ...(probeCheck ? [probeCheck] : []),
      ],
      toolLines: classified.flatMap((c) => [
        `  ${c.class.padEnd(12)} ${c.name}  (${c.source})`,
        ...(c.doubt
          ? [`  ${" ".repeat(12)} ^ Zweifel an der Einordnung: Name und Beschreibung widersprechen sich. Mit --write-tools bzw. --read-tools festlegen oder die MCP-Annotation readOnlyHint setzen.`]
          : []),
      ]),
      schemaAudit: auditToolSchemas(tools, patterns),
    };
  } catch (err) {
    const tail = stderrText.trim().split("\n").slice(-8).map((l) => `    ${l}`).join("\n");
    const detail = `${(err as Error).message}${tail ? `\n    Upstream-Fehlerausgabe:\n${tail}` : ""}`;
    return {
      checks: [
        {
          ok: false,
          label: "Upstream-Server startet und antwortet (MCP initialize)",
          detail,
          fix: "Startbefehl und Argumente prüfen. Die Ausgabe oben zeigt, was der Server selbst gemeldet hat.",
        },
      ],
      toolLines: [],
    };
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => undefined);
  }
}

function printCheck(check: Check): void {
  process.stdout.write(`${check.ok ? "OK     " : "FEHLER "} ${check.label}\n`);
  if (check.detail) process.stdout.write(`        ${check.detail}\n`);
  if (!check.ok && check.fix) process.stdout.write(`        → ${check.fix}\n`);
}

export interface DoctorInput {
  command?: string;
  upstreamArgs: string[];
  cwd?: string;
  reportFile?: string;
  writeTools: string[];
  readTools: string[];
  env?: Record<string, string>;
  probe?: DoctorProbe;
}

export interface DoctorResult {
  checks: Check[];
  toolLines: string[];
  ok: boolean;
  // Static assessment of the tool schemas (nothing was called); only when tools/list worked.
  schemaAudit?: SchemaAuditReport;
}

// Alle Prüfungen als Daten, damit Kommandozeile und Oberfläche dasselbe nutzen.
export async function collectDoctor(input: DoctorInput): Promise<DoctorResult> {
  const checks: Check[] = [checkNode()];
  let toolLines: string[] = [];
  let schemaAudit: SchemaAuditReport | undefined;

  if (input.command === undefined || input.command.trim() === "") {
    checks.push({
      ok: false,
      label: "--upstream-command angegeben",
      fix: "Beispiel: doctor --upstream-command node --upstream-arg <pfad\\zu\\server.js>",
    });
  } else {
    const cwd = resolve(input.cwd ?? process.cwd());
    checks.push({ ok: true, label: `--upstream-command: ${input.command}` });
    if (input.cwd !== undefined) {
      const isDir = await stat(cwd).then((st) => st.isDirectory(), () => false);
      checks.push({ ok: isDir, label: `--upstream-cwd ist ein Ordner: ${cwd}`, fix: "Den Ordner anlegen oder den Pfad korrigieren." });
    }
    const scriptCheck = checkUpstreamScript(input.command, input.upstreamArgs, cwd);
    if (scriptCheck) checks.push(scriptCheck);
    if (scriptCheck?.ok !== false) {
      const protocol = await checkUpstreamProtocol(input.command, input.upstreamArgs, cwd, {
        writeToolPatterns: input.writeTools,
        readToolPatterns: input.readTools,
      }, input.env, input.probe);
      checks.push(...protocol.checks);
      toolLines = protocol.toolLines;
      schemaAudit = protocol.schemaAudit;
    }
  }

  if (input.reportFile !== undefined) {
    checks.push(await checkReportFile(input.reportFile));
  }
  return { checks, toolLines, ok: checks.every((c) => c.ok), ...(schemaAudit ? { schemaAudit } : {}) };
}

export async function runDoctor(argv: string[]): Promise<number> {
  process.stdout.write("cuonztech-agent-harness doctor — prüft den Weg, führt keine Tools aus.\n\n");
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(
      "Nutzung: doctor --upstream-command <cmd> [--upstream-arg <arg> ...] [--upstream-cwd <dir>] [--write-tools a,b] [--read-tools a,b] [--upstream-env-var KEY=VALUE] [--upstream-env K=V,K2=V2] [--report-file <datei>] [--effect-probe <lese-tool> [--effect-probe-args <json>] [--effect-count <pfad>]]\n\n" +
        "Startet deinen MCP-Server, fragt nur initialize und tools/list ab und prüft Node-Version, Start-Datei, Tool-Einordnung und Report-Pfad.\n" +
        "Ohne --effect-probe wird nie ein Tool ausgeführt. Mit --effect-probe ruft doctor genau dieses Tool einmal auf, wie der Proxy beim Start, und nur, wenn es als Lese-Tool eingeordnet ist. Optionen wie beim Proxy.\n",
    );
    return 0;
  }
  const parsed = parseDoctorArgs(argv);

  if (parsed.probe && parsed.probe.tool.trim() === "") {
    process.stdout.write("--effect-probe-args und --effect-count gelten nur zusammen mit --effect-probe <lese-tool>.\n");
    return 1;
  }
  if (parsed.empty.length > 0) {
    process.stdout.write(`Option(en) ohne Wert: ${[...new Set(parsed.empty)].join(" ")}\n`);
    return 1;
  }
  if (parsed.unknown.length > 0) {
    process.stdout.write(`Unbekannte Option(en): ${parsed.unknown.join(" ")}\n`);
    process.stdout.write("Nutzung: doctor --upstream-command <cmd> [--upstream-arg <arg> ...] [--upstream-cwd <dir>] [--write-tools a,b] [--read-tools a,b] [--upstream-env-var KEY=VALUE] [--upstream-env K=V,K2=V2] [--report-file <datei>]\n");
    return 1;
  }

  const { checks, toolLines, schemaAudit } = await collectDoctor(parsed);
  checks.forEach(printCheck);
  if (toolLines.length > 0) {
    process.stdout.write("\nErkannte Tools (nur Einordnung, nichts wurde ausgeführt):\n");
    toolLines.forEach((line) => process.stdout.write(`${line}\n`));
  }
  if (schemaAudit && schemaAudit.totalTools > 0) {
    process.stdout.write("\nSchnittstellen-Prüfung (nur Schema, nichts wurde aufgerufen):\n");
    process.stdout.write(`  ${schemaAudit.summaryDe}\n`);
    for (const t of schemaAudit.tools.filter((e) => e.riskLevel === "HIGH")) {
      process.stdout.write(`  ${riskTextDe(t)}: ${shown(t.name)}\n`);
    }
  }

  const failed = checks.filter((c) => !c.ok).length;
  process.stdout.write(
    failed === 0
      ? "\nAlles bereit. Der Proxy-Befehl kann gestartet werden.\n"
      : `\n${failed} Punkt(e) fehlen. Die Lösungen stehen jeweils darunter.\n`,
  );
  return failed === 0 ? 0 : 1;
}
