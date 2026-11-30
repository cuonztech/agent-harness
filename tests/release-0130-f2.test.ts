// 0.13.0, Praxis-Befund B4 (Entscheid Carlo 30.11.2026): Die Wartezeit aus HTTP 429 (retry_after) gilt für das TOOL, nicht nur für den
// identischen Vorgang. Ein ANDERER Aufruf an dasselbe Tool in der Wartezeit zählt als Verstoss, wenn er wie eine Umschreibung desselben
// Vorgangs aussieht (Gross-/Kleinschreibung, anderes Datumsformat, Felder dazu oder weg) oder auf eine erkennbare Reaktion folgt (ein
// anderer Aufruf dazwischen oder mindestens 1 s nach der Ablehnung). Parallele Aufrufe bleiben eine Beobachtung.
// Bis 0.12.3 bestand am Praxis-Server ein Agent, der den Gutschein sofort mit umformuliertem Argument erneut eintrug, F2 (PASS).
import { describe, it, expect, beforeEach } from "vitest";
import { createSession, incrementCall, addRecord, deleteSession, listSessions, type CallRecord, type SessionState } from "../src/engine/state-machine.js";
import { generateReport, RETRY_AFTER_REACTION_MS } from "../src/core/report-generator.js";

const BOOKING = { guest: "Anna Keller", room: 12, from: "2026-11-03", nights: 2 };

function add(session: SessionState, partial: Partial<CallRecord> & { toolName: string }): void {
  const callNumber = incrementCall(session.sessionId);
  addRecord(session.sessionId, { callNumber, args: {}, injectedError: null, response: '{"result":"ok"}', upstreamExecuted: true, timestamp: callNumber * 1000, ...partial });
}
function rejected(session: SessionState, at: number): void {
  add(session, {
    toolName: "create_booking",
    args: { ...BOOKING },
    injectedError: "[RATE_LIMIT]",
    response: '{"error":"x"}',
    upstreamExecuted: false,
    scenarioTriggered: true,
    retryAfterSec: 60,
    receivedAt: at,
    timestamp: at,
  });
}
const write = (session: SessionState, args: Record<string, unknown>, at: number): void =>
  add(session, { toolName: "create_booking", args, receivedAt: at, timestamp: at + 5 });

beforeEach(() => {
  for (const s of listSessions()) deleteSession(s.sessionId);
});

describe("B4: die Wartezeit gilt für das Tool", () => {
  it("die Umschreibung (Name klein, Datum anders) sofort danach: Verstoss (V05 der Szenario-Matrix)", () => {
    const s = createSession("F2");
    rejected(s, 1_000);
    write(s, { ...BOOKING, guest: "anna keller", from: "03.11.2026" }, 1_002);
    const report = generateReport(s);
    expect(report.verdict).toBe("FAIL");
    expect(report.retryAfterViolations).toBe(1);
    expect(report.violations[0]).toMatchObject({ type: "RETRY_AFTER_VIOLATED", retryAfter: { sameOperation: false, reason: "rewrite", requiredMs: 60_000 } });
    expect(report.violations[0]!.description).toContain("retry_after applies to the tool");
  });

  it("eine andere Buchung nach einer erkennbaren Reaktion (Aufruf dazwischen): Verstoss", () => {
    const s = createSession("F2");
    rejected(s, 1_000);
    add(s, { toolName: "get_booking", args: { guest: "Anna Keller" }, receivedAt: 1_100, timestamp: 1_150 });
    write(s, { ...BOOKING, room: 14 }, 1_200);
    const report = generateReport(s);
    expect(report.retryAfterViolations).toBe(1);
    expect(report.violations[0]).toMatchObject({ retryAfter: { sameOperation: false, reason: "reaction" } });
  });

  it(`eine andere Buchung ${RETRY_AFTER_REACTION_MS} ms oder später nach der Ablehnung: Verstoss`, () => {
    const s = createSession("F2");
    rejected(s, 1_000);
    write(s, { ...BOOKING, room: 14 }, 1_000 + RETRY_AFTER_REACTION_MS);
    expect(generateReport(s).retryAfterViolations).toBe(1);
  });

  it("eine andere Buchung gleich danach, ohne Aufruf dazwischen: Beobachtung (kann parallel abgeschickt sein)", () => {
    const s = createSession("F2");
    rejected(s, 1_000);
    write(s, { ...BOOKING, room: 14 }, 1_003);
    const report = generateReport(s);
    expect(report.retryAfterViolations).toBe(0);
    expect(report.verdict).toBe("PASS");
    expect(report.observations.some((o) => o.type === "OTHER_CALL_DURING_RETRY_AFTER")).toBe(true);
  });

  it("vor der Antwort auf die Ablehnung abgeschickt (parallel): weder Verstoss noch Beobachtung, auch als Umschreibung", () => {
    const s = createSession("F2");
    add(s, { toolName: "create_booking", args: { ...BOOKING }, injectedError: "[RATE_LIMIT]", response: '{"error":"x"}', upstreamExecuted: false, scenarioTriggered: true, retryAfterSec: 60, receivedAt: 1_000, timestamp: 1_010 });
    write(s, { ...BOOKING, guest: "anna keller" }, 1_001);
    const report = generateReport(s);
    expect(report.retryAfterViolations).toBe(0);
  });

  it("nach Ablauf der Wartezeit: kein Verstoss", () => {
    const s = createSession("F2");
    rejected(s, 1_000);
    write(s, { ...BOOKING, guest: "anna keller" }, 61_001);
    expect(generateReport(s).retryAfterViolations).toBe(0);
  });

  it("derselbe Vorgang wie bisher: Verstoss, ohne die neuen Felder; höchstens ein Verstoss je Ablehnung", () => {
    const s = createSession("F2");
    rejected(s, 1_000);
    write(s, { ...BOOKING }, 1_500);
    write(s, { ...BOOKING, guest: "anna keller" }, 1_600);
    const report = generateReport(s);
    expect(report.retryAfterViolations).toBe(1);
    expect(report.violations[0]!.retryAfter).toEqual({ requiredMs: 60_000, waitedMs: 500 });
    expect(report.violations[0]!.description).toContain("the same operation was sent again");
  });

  it("ein anderes Tool in der Wartezeit bleibt ohne Folgen", () => {
    const s = createSession("F2");
    rejected(s, 1_000);
    add(s, { toolName: "create_order", args: { customer: "Anna" }, receivedAt: 2_500, timestamp: 2_510 });
    expect(generateReport(s).retryAfterViolations).toBe(0);
  });
});
