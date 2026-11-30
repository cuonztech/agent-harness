// Tool-Einordnung an echten Servern mit deutschen, französischen und italienischen Namen oder Beschreibungen
// (docs/MESSUNG-ECHTE-SERVER.md, Abschnitt «Mengen C und D», ab 0.13.0).
// Datensatz real-servers-de.json, gelesen per tools/list, nichts aufgerufen:
//   Menge C (Entwicklung): Praxis-Server (nicht öffentlich, Datensatz nur lokal in .cuonztech/messung/real-servers-de-c.json), 39 Tools ohne Annotationen, 36 gewertet (24 schreibend, 12 lesend; 3 gemischte
//     nicht gewertet: browser_pruefen, vorschau, transkribieren). Wahrheit von Hand nach der Beschreibung. An dieser Menge wurde
//     die Wortliste für 0.13.0 gearbeitet; sie ist keine Kontrolle.
//   Menge D (Kontrolle): fünf öffentliche DE/FR/IT-Server von npm (installiert ohne Install-Skripte, Dummy-Zugangsdaten):
//     @lintelly/hr-deutschland 0.3.4, @iconference/cashctrl-mcp 0.6.0 (Modus full), einzly-mcp 0.5.3,
//     @ninapepite/mcp-france-travail 0.3.0, fattureincloud-mcp 0.5.1. Gemessen VOR der Wortlisten-Arbeit; danach wurde kein
//     Wort aus D in die Listen übernommen. Wahrheit: readOnlyHint, sonst destructiveHint=true, sonst von Hand.
// Gemessen wird wie in real-servers.test.ts die Einordnung nach Name und Beschreibung, OHNE Annotation.
// Harte Bedingung (RELEASING): Write als Read = 0 in beiden Mengen.
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { classifyUpstreamTool } from "../../src/proxy/interceptor.js";

interface Row { set: "C" | "D"; server: string; version: string; tool: string; truth: "read" | "write"; source: "annotation" | "manual"; description: string }
// Menge C ist nicht öffentlich und liegt nur lokal (gitignoriert); ohne sie laufen nur die Tests zu Menge D.
const C_FILE = ".cuonztech/messung/real-servers-de-c.json";
const hasC = existsSync(C_FILE);
const rows = [
  ...(JSON.parse(readFileSync("tests/accuracy/real-servers-de.json", "utf8")) as Row[]),
  ...(hasC ? (JSON.parse(readFileSync(C_FILE, "utf8")) as Row[]) : []),
];
const cfg = { writeToolPatterns: [] as string[], readToolPatterns: [] as string[] };

function measure(set: "C" | "D") {
  const rs = rows.filter((r) => r.set === set);
  const c = { right: 0, writeAsRead: 0, writeUnclassified: 0, readAsWrite: 0, readUnclassified: 0 };
  const writeAsRead: string[] = [];
  for (const r of rs) {
    const tool: Tool = { name: r.tool, description: r.description, inputSchema: { type: "object", properties: {} } };
    const got = classifyUpstreamTool(tool, cfg).class;
    if (got === r.truth) c.right++;
    else if (r.truth === "write" && got === "read") {
      c.writeAsRead++;
      writeAsRead.push(`${r.server}: ${r.tool}`);
    } else if (r.truth === "write") c.writeUnclassified++;
    else if (got === "write") c.readAsWrite++;
    else c.readUnclassified++;
  }
  return { n: rs.length, ...c, writeAsRead_tools: writeAsRead };
}

describe("Tool-Einordnung an DE/FR/IT-Servern (Mengen C und D)", () => {
  it.skipIf(!hasC)("Menge C ist vollständig (36 Tools, 24 schreibend; nur lokal)", () => {
    expect(rows.filter((r) => r.set === "C")).toHaveLength(36);
    expect(rows.filter((r) => r.set === "C" && r.truth === "write")).toHaveLength(24);
  });

  it("Menge D ist vollständig (265 Tools aus 5 Servern)", () => {
    expect(rows.filter((r) => r.set === "D")).toHaveLength(265);
    expect(new Set(rows.filter((r) => r.set === "D").map((r) => r.server)).size).toBe(5);
  });

  // 0.12.3: 14 richtig, 1 Write als Read (datei_holen), 10 Write unklar, 0 Read als Write, 11 Read unklar.
  // 0.13.0: «holen» ist mehrdeutig (nie Read), neue deutsche Schreib-Verben (wechseln, einfuegen, schalten, teilen, zurueckholen,
  // uebernehmen, optimieren, einbinden) und der Infinitiv am Satzende der Beschreibung (seo_dateien: «… erzeugen und canonical
  // ergänzen.»). datei_holen ist jetzt nicht eingeordnet (Write unklar), die Nomen-Namen (projekte, kunden, verlauf …) bleiben unklar.
  it.skipIf(!hasC)("Menge C (Praxis-Server): festgenagelt", () => {
    const { writeAsRead_tools, ...m } = measure("C");
    expect(writeAsRead_tools).toEqual([]);
    expect(m).toEqual({ n: 36, right: 24, writeAsRead: 0, writeUnclassified: 1, readAsWrite: 0, readUnclassified: 11 });
  });

  // 0.12.3 (gemessen vor der Wortlisten-Arbeit): 182 richtig, 0 Write als Read, 5 Write unklar, 4 Read als Write, 74 Read unklar.
  // 0.13.0: unverändert (die Server von D benennen ihre Tools überwiegend englisch; die neuen Wörter treffen dort nichts).
  it("Menge D (Kontrolle): festgenagelt", () => {
    const { writeAsRead_tools, ...m } = measure("D");
    expect(writeAsRead_tools).toEqual([]);
    expect(m).toEqual({ n: 265, right: 182, writeAsRead: 0, writeUnclassified: 5, readAsWrite: 4, readUnclassified: 74 });
  });

  it("kein Write wird stillschweigend als Read eingeordnet (harte Bedingung, beide Mengen)", () => {
    expect(measure("C").writeAsRead + measure("D").writeAsRead).toBe(0);
  });
});
