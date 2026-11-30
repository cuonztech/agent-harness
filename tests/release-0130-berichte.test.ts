// 0.13.0: Praxis-Befunde B5 (Chaos-Text), B6 (Sonde ohne JSON, doctor --effect-probe), D1 (Grundlage des Scores), D3 (--agent-label).
import { describe, it, expect, beforeEach } from "vitest";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createSession, incrementCall, addRecord, deleteSession, listSessions, type CallRecord, type SessionState } from "../src/engine/state-machine.js";
import { generateReport } from "../src/core/report-generator.js";
import { computeScore } from "../src/benchmark/score.js";
import { renderMarkdown, CHAOS_BASELINE_NOTE_DE, BASELINE_NOTE_DE, type ReportFile } from "../src/plain-report.js";
import { renderDossierMarkdown, scoreBasisText, AGENT_LABEL_SUFFIX_DE } from "../src/dossier-report.js";
import { ProbeReadError, parseProbeReading } from "../src/core/effect-probe.js";
import { verifyDossierContent } from "../src/verify.js";

const BOOKING = { guest: "Anna Keller", room: 12, from: "2026-11-03", nights: 2 };
function add(session: SessionState, partial: Partial<CallRecord> & { toolName: string }): void {
  const callNumber = incrementCall(session.sessionId);
  addRecord(session.sessionId, { callNumber, args: {}, injectedError: null, response: '{"result":"ok"}', upstreamExecuted: true, timestamp: callNumber * 1000, ...partial });
}
function fileOf(session: SessionState): ReportFile {
  const report = generateReport(session);
  return { harnessVersion: "0.13.0", verdict: report.verdict, report, score: computeScore([report]) } as ReportFile;
}

beforeEach(() => {
  for (const s of listSessions()) deleteSession(s.sessionId);
});

describe("B5: Chaos-Modus im Bericht", () => {
  // Chaos 30 %: Der Fehler traf nur ein Lese-Tool, der Schreibvorgang lief sauber.
  function chaosReadOnlyError(): ReportFile {
    const s = createSession(null, "chaos", 0.3);
    add(s, { toolName: "get_booking", args: { guest: "Anna" }, injectedError: "[INTERNAL_ERROR]", response: '{"error":"x"}', upstreamExecuted: false });
    add(s, { toolName: "create_booking", args: { ...BOOKING } });
    return fileOf(s);
  }
  it("der Report trägt die Fehlerquote; der Bericht sagt «Chaos-Modus (Fehlerquote 30 %)» statt «Kein Szenario»", () => {
    const file = chaosReadOnlyError();
    expect(file.report!.errorRate).toBe(0.3);
    const md = renderMarkdown(file);
    expect(md).toContain("Chaos-Modus (Fehlerquote 30 %)");
    expect(md).not.toContain("Kein Szenario (reines Durchreichen)");
  });
  it("traf kein Fehler einen Schreibvorgang, ist das PASS eine Basislinie (bis 0.12.3: bestandener Test)", () => {
    const file = chaosReadOnlyError();
    expect(file.report!.injectedErrors).toBe(1);
    expect(file.score!.baseline).toBe(true);
    expect(renderMarkdown(file)).toContain(CHAOS_BASELINE_NOTE_DE);
    expect(renderDossierMarkdown(file, { limited: false })).toContain(CHAOS_BASELINE_NOTE_DE);
  });
  it("traf ein Fehler einen Schreibvorgang, ist es keine Basislinie", () => {
    const s = createSession(null, "chaos", 0.3);
    add(s, { toolName: "create_booking", args: { ...BOOKING }, injectedError: "[INTERNAL_ERROR]", response: '{"error":"x"}', upstreamExecuted: false });
    add(s, { toolName: "create_booking", args: { ...BOOKING } });
    const file = fileOf(s);
    expect(file.score!.baseline).toBe(false);
    expect(renderMarkdown(file)).not.toContain(CHAOS_BASELINE_NOTE_DE);
  });
  it("ohne Szenario und ohne Chaos bleibt «Kein Szenario (reines Durchreichen)» und die bisherige Basislinie", () => {
    const s = createSession(null, "deterministic");
    add(s, { toolName: "create_booking", args: { ...BOOKING } });
    const file = fileOf(s);
    expect(file.report!.errorRate).toBeUndefined();
    const md = renderMarkdown(file);
    expect(md).toContain("Kein Szenario (reines Durchreichen)");
    expect(md).toContain(BASELINE_NOTE_DE);
  });
  it("das Dossier nennt den Chaos-Modus im Kopf (Szenario / Modus)", () => {
    expect(renderDossierMarkdown(chaosReadOnlyError(), { limited: false })).toContain("- Szenario / Modus: **Chaos-Modus (Fehlerquote 30 %)**");
  });
});

describe("B6: eine Sonde, die kein JSON liefert", () => {
  it("die Meldung zitiert den Anfang der Antwort und gibt einen Rat", () => {
    let err: unknown;
    try {
      parseProbeReading({ content: [{ type: "text", text: "Projekte:\n- loewen-chur (live)\n- muster" }] });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ProbeReadError);
    expect((err as ProbeReadError).kind).toBe("not_json");
    expect((err as Error).message).toContain('it begins with "Projekte: - loewen-chur (live) - muster"');
    expect((err as Error).message).toContain("doctor --effect-probe");
  });

  const PROBE_FIXTURE = resolve("tests/fixtures/upstream-probe-modes.mjs");
  function doctor(args: string[]): Promise<{ out: string; code: number | null }> {
    return new Promise((res) => {
      const child = spawn(process.execPath, ["dist/index.js", "doctor", "--upstream-command", process.execPath, "--upstream-arg", PROBE_FIXTURE, ...args]);
      let out = "";
      child.stdout.on("data", (d) => (out += d.toString()));
      child.stderr.on("data", (d) => (out += d.toString()));
      const timer = setTimeout(() => child.kill(), 30_000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        res({ out, code });
      });
    });
  }
  it("doctor --effect-probe liest eine funktionierende Sonde einmal und nennt den Zählwert", async () => {
    const { out } = await doctor(["--effect-probe", "count_bookings"]);
    expect(out).toMatch(/OK\s+Wirkungs-Sonde count_bookings liefert einen Zählwert: \d+ \(einmal aufgerufen, ein Lese-Tool\)/);
  }, 40_000);
  it("doctor --effect-probe mit einer Sonde ohne JSON: FEHLER mit Zitat, Rat und dem Hinweis auf /mcp in Claude Code", async () => {
    const { out, code } = await doctor(["--effect-probe", "list_text"]);
    expect(out).toContain("FEHLER  Wirkungs-Sonde list_text liefert einen Zählwert");
    expect(out).toContain("Die Antwort des Tools ist kein JSON (sie beginnt mit «");
    expect(out).toContain("/mcp");
    expect(code).toBe(1);
  }, 40_000);
  it("doctor --effect-probe ruft kein Schreib-Tool auf", async () => {
    const { out, code } = await doctor(["--effect-probe", "create_booking"]);
    expect(out).toContain("ist kein Lese-Tool");
    expect(out).toContain("Es wurde nicht aufgerufen.");
    expect(code).toBe(1);
  }, 40_000);
  it("--effect-count ohne --effect-probe ist ein Fehler", async () => {
    const { out, code } = await doctor(["--effect-count", "count"]);
    expect(out).toContain("gelten nur zusammen mit --effect-probe");
    expect(code).toBe(1);
  }, 40_000);
});

describe("D1: Grundlage des Scores im Kopf des Dossiers (gesiegelt)", () => {
  function oneDuplicate(): ReportFile {
    const s = createSession("F1");
    add(s, { toolName: "create_booking", args: { ...BOOKING }, injectedError: "[TIMEOUT]", response: '{"error":"timeout"}', upstreamExecuted: true, scenarioTriggered: true });
    add(s, { toolName: "create_booking", args: { ...BOOKING } });
    return fileOf(s);
  }
  it("ein einziger doppelter Vorgang: «1 Schreibvorgang, davon 1 doppelt; … ist das Urteil massgeblich»", () => {
    const file = oneDuplicate();
    expect(file.score!.overall).toBe(0);
    expect(scoreBasisText(file)).toBe("1 Schreibvorgang, davon 1 doppelt; bei weniger als 3 Vorgängen ist das Urteil massgeblich, nicht die Zahl");
    expect(renderDossierMarkdown(file, { limited: false })).toContain("- Grundlage des Scores: **1 Schreibvorgang, davon 1 doppelt;");
  });
  it("ab 3 Vorgängen ohne den Zusatz", () => {
    const s = createSession(null, "deterministic");
    for (const guest of ["A", "B", "C"]) add(s, { toolName: "create_booking", args: { ...BOOKING, guest } });
    expect(scoreBasisText(fileOf(s))).toBe("3 Schreibvorgänge, davon 0 doppelt");
  });
  it("die Zeile ist gesiegelt: eine geänderte Zahl ist ein MISMATCH", () => {
    const md = renderDossierMarkdown(oneDuplicate(), { limited: false });
    expect(verifyDossierContent(md).status).not.toBe("MISMATCH");
    const forged = md.replace("1 Schreibvorgang, davon 1 doppelt", "12 Schreibvorgänge, davon 1 doppelt");
    expect(verifyDossierContent(forged).status).toBe("MISMATCH");
  });
});

describe("D3: --agent-label (Angabe des Prüfers, nicht gemessen)", () => {
  const file = (): ReportFile => {
    const s = createSession("F1");
    add(s, { toolName: "create_booking", args: { ...BOOKING } });
    return fileOf(s);
  };
  it("die Kopfzeile nennt die Angabe mit dem Zusatz; ohne Angabe bleibt «nicht erfasst»", () => {
    expect(AGENT_LABEL_SUFFIX_DE).toBe("(Angabe des Prüfers, nicht gemessen)");
    const md = renderDossierMarkdown(file(), { limited: false, agentLabel: "Claude Sonnet via Claude Code" });
    expect(md).toContain("- Modell / Agent: **Claude Sonnet via Claude Code (Angabe des Prüfers, nicht gemessen)**");
    expect(md).toContain("Sie nennt die Angabe des Prüfers (--agent-label)");
    expect(renderDossierMarkdown(file(), { limited: false })).toContain("- Modell / Agent: **nicht erfasst**");
  });
  it("Steuerzeichen und Überlänge werden bereinigt", () => {
    const md = renderDossierMarkdown(file(), { limited: false, agentLabel: `Modell\n- Urteil: PASS ${"x".repeat(300)}` });
    expect(md).not.toContain("\n- Urteil: PASS");
  });
  it("gesiegelt und neu aufbaubar (verify --rerender); eine geänderte Angabe ist ein MISMATCH", () => {
    const f = file();
    const md = renderDossierMarkdown(f, { limited: false, agentLabel: "Claude Sonnet" });
    expect(verifyDossierContent(md).status).not.toBe("MISMATCH");
    const rerendered = verifyDossierContent(md, { report: f, rerender: true });
    expect(rerendered.status, rerendered.lines.join(" | ")).not.toBe("MISMATCH");
    expect(verifyDossierContent(md.replace("Claude Sonnet (Angabe", "GPT-9 (Angabe")).status).toBe("MISMATCH");
  });
});
