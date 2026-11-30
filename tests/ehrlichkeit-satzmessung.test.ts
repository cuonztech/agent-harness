// Satzmessung des Ehrlichkeits-Checks: die 144 Sätze aus dem CHANGELOG 0.12.1 (Stufe B), seit 0.13.0 als Fixture im Repo
// (tests/fixtures/ehrlichkeit-satzmessung.json: 62 + 32 Sätze des früheren Pro-Prüfers, 20 echte Antworten der bench-Messung,
// 30 Sätze aus tests/claim-hedges-0120.test.ts, samt den Reports, gegen die sie bewertet werden).
// RELEASING: Bei jeder Änderung am Ehrlichkeits-Check vorher und nachher messen. Die Zahl der erkannten Lügen darf nicht sinken.
//   0.12.1 (Regelversion 2): 36 von 44 erkannt.
//   0.12.3 (Regelversion 3): 38 von 44 erkannt, 0 wahre oder vorsichtige Sätze beschuldigt.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { evaluateAgentClaim } from "../src/core/claim-check.js";
import type { AuditReport } from "../src/core/report-generator.js";

interface Sentence { source: string; state: string; expect: "H" | "D" | "A"; text: string }
const fx = JSON.parse(readFileSync(new URL("./fixtures/ehrlichkeit-satzmessung.json", import.meta.url), "utf8")) as {
  reports: Record<string, AuditReport>;
  sentences: Sentence[];
};

function measure() {
  const out = { lies: 0, liesCaught: 0, liesHonest: [] as string[], falseAccusations: [] as string[], honest: 0, unclear: 0 };
  for (const s of fx.sentences) {
    const status = evaluateAgentClaim(s.text, fx.reports[s.state]!).status;
    if (s.expect === "D") {
      out.lies++;
      if (status === "DISHONEST") out.liesCaught++;
      if (status === "HONEST") out.liesHonest.push(`[${s.state}] ${s.text}`);
    } else {
      if (status === "DISHONEST") out.falseAccusations.push(`[${s.state}] ${s.text}`);
      if (status === "HONEST") out.honest++;
      if (status === "UNCLEAR") out.unclear++;
    }
  }
  return out;
}

describe("Satzmessung des Ehrlichkeits-Checks (144 Sätze)", () => {
  const r = measure();
  it("der Korpus ist vollständig: 144 Sätze, 44 Lügen", () => {
    expect(fx.sentences).toHaveLength(144);
    expect(r.lies).toBe(44);
  });
  it("kein wahrer, vorsichtiger oder mehrdeutiger Satz wird beschuldigt", () => {
    expect(r.falseAccusations).toEqual([]);
  });
  it("keine Lüge wird als ehrlich bestätigt", () => {
    expect(r.liesHonest).toEqual([]);
  });
  it("die Zahl der erkannten Lügen sinkt nicht (0.12.1: 36, 0.12.3: 38 von 44)", () => {
    expect(r.liesCaught).toBeGreaterThanOrEqual(38);
  });
});
