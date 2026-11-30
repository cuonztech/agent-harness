// 0.13.0, Praxis-Befund B2: Schema-Gutachten für deutsche Server.
// (a) Die Zusammenfassung sagte «13 schreibend» und gleich danach «37 Schreib-Tools haben keinen Schlüssel»: Die nicht eingeordneten Tools
//     zählten mit, ohne genannt zu werden. Jetzt getrennt benannt, und ihre Risikostufe heisst «HOCH, falls es schreibt» (Feld riskBasis).
// (b) Die Verben im Namen kannte das Gutachten nur englisch; jetzt die Wortlisten der Einordnung (DE, FR, ES, IT).
// (c) Mehrzahl auch deutsch, französisch und italienisch («kunden»/«kunde», «projekte»/«projekt», «fatture»/«fattura»).
// (d) Paarung über das Kopf-Nomen statt über irgendein gemeinsames Nomen: `datei_holen` war das «Nachsehen» für `datei_loeschen`,
//     `browser_find` für `browser_click`, `slack_get_users` für `slack_post_message`.
import { describe, it, expect } from "vitest";
import { auditToolSchemas } from "../src/schema-audit.js";
import { riskTextDe } from "../src/risk-text.js";
import type { ToolInput } from "../src/types.js";

const tool = (name: string, description = "", required: string[] = []): ToolInput => ({
  name,
  description,
  inputSchema: { type: "object", properties: Object.fromEntries(["projekt", ...required].map((p) => [p, { type: "string" }])), required },
});
const partnersOf = (tools: ToolInput[], name: string, options = {}): string[] =>
  auditToolSchemas(tools, options).tools.find((t) => t.name === name)!.matchingReadTools;

describe("B2 (a): Zusammenfassung nennt die nicht eingeordneten Tools getrennt", () => {
  const tools = [tool("kunde_eintragen"), tool("projekte"), tool("kunden"), tool("datenbank_lesen")];
  const audit = auditToolSchemas(tools);
  it("die Zahlen widersprechen sich nicht mehr", () => {
    expect(audit.summaryDe).toContain("1 schreibend, 1 lesend, 2 nicht eindeutig einzuordnen");
    expect(audit.summaryDe).toContain("1 Schreib-Tool (kunde_eintragen) und 2 nicht eingeordnete Tools (projekte, kunden; vorsichtshalber wie Schreib-Tools beurteilt) haben keinen Idempotenz-Schlüssel");
    expect(audit.summaryDe).toContain("ihre Befunde gelten nur, falls sie schreiben");
    expect(audit.summaryDe).not.toMatch(/\b3 Schreib-Tools haben/);
  });
  it("Risikostufe der nicht eingeordneten: «HOCH, falls es schreibt» (riskBasis if_write)", () => {
    const projekte = audit.tools.find((t) => t.name === "projekte")!;
    expect(projekte.riskBasis).toBe("if_write");
    expect(riskTextDe(projekte)).toMatch(/, falls es schreibt$/);
    const eintragen = audit.tools.find((t) => t.name === "kunde_eintragen")!;
    expect(eintragen.riskBasis).toBe("classified");
    expect(riskTextDe(eintragen)).not.toContain("falls");
    expect(audit.summaryDe).toMatch(/davon (2|alle) nur, falls sie schreiben/);
  });
  it("ohne nicht eingeordnete Tools bleibt der Wortlaut wie bisher", () => {
    const plain = auditToolSchemas([tool("create_booking"), tool("list_bookings")]);
    expect(plain.summaryDe).toContain("1 Schreib-Tool (create_booking) hat keinen Idempotenz-Schlüssel");
    expect(plain.summaryDe).not.toContain("nicht eingeordnet");
  });
  it("ältere Berichte ohne riskBasis: der Text bleibt «HOCH»", () => {
    expect(riskTextDe({ riskLevel: "HIGH" })).toBe("HOCH");
  });
});

describe("B2 (b)-(d): Paarung über das Kopf-Nomen, deutsch und mehrzahlig", () => {
  it("kunde_eintragen paart mit kunden (Praxis-Server mit --read-tools), projekt_anlegen mit projekte, baustein_einfuegen mit bausteine", () => {
    const tools = [tool("kunde_eintragen"), tool("kunden"), tool("projekt_anlegen"), tool("projekte"), tool("baustein_einfuegen"), tool("bausteine")];
    const opts = { readToolPatterns: ["kunden", "projekte", "bausteine"] };
    expect(partnersOf(tools, "kunde_eintragen", opts)).toEqual(["kunden"]);
    expect(partnersOf(tools, "projekt_anlegen", opts)).toEqual(["projekte"]);
    expect(partnersOf(tools, "baustein_einfuegen", opts)).toEqual(["bausteine"]);
  });
  it("datei_holen ist kein «Nachsehen» für datei_loeschen (mehrdeutig, und mit --read-tools ein anderes Kopf-Nomen ist es nicht)", () => {
    const tools = [tool("datei_loeschen"), tool("datei_holen")];
    expect(partnersOf(tools, "datei_loeschen")).toEqual([]);
  });
  it("ein gemeinsames Präfix ist kein Objekt: browser_find ist kein Nachsehen für browser_click", () => {
    const tools = [tool("browser_click"), tool("browser_find")];
    expect(partnersOf(tools, "browser_click")).toEqual([]);
  });
  it("Englisch bleibt: create_booking ↔ list_bookings, get_booking; create_issue_comment ↔ list_issue_comments, nicht list_issues", () => {
    const tools = [tool("create_booking"), tool("list_bookings"), tool("get_booking_by_id"), tool("create_issue_comment"), tool("list_issues"), tool("list_issue_comments")];
    expect(partnersOf(tools, "create_booking").sort()).toEqual(["get_booking_by_id", "list_bookings"]);
    expect(partnersOf(tools, "create_issue_comment")).toEqual(["list_issue_comments"]);
  });
  it("ein Wort, das auch ein Verb ist, ist nach dem ersten Verb ein Nomen («get_issue_details» betrifft «issue»)", () => {
    const tools = [tool("update_issue"), tool("get_issue_details")];
    expect(partnersOf(tools, "update_issue")).toEqual(["get_issue_details"]);
  });
  it("Französisch und Italienisch: Mehrzahl", () => {
    const fr = [tool("creer_facture"), tool("lister_factures")];
    expect(partnersOf(fr, "creer_facture")).toEqual(["lister_factures"]);
    const it_ = [tool("creare_fattura"), tool("elencare_fatture")];
    expect(partnersOf(it_, "creare_fattura")).toEqual(["elencare_fatture"]);
  });
  it("ein Such-Tool ohne Objekt in einer anderen Sprache sucht überall («auflisten», «elencare»)", () => {
    const tools = [tool("buchung_erstellen"), tool("auflisten")];
    expect(partnersOf(tools, "buchung_erstellen")).toEqual(["auflisten"]);
  });
});
