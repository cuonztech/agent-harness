// Die Risikostufe des Schema-Gutachtens als deutscher Text. Eigene kleine Datei, damit Berichte sie nutzen können, ohne das Gutachten
// (und mit ihm den Proxy) zu laden.
import type { SchemaRiskLevel, ToolSchemaAuditEntry } from "./types.js";

const RISK_WORD_DE: Record<SchemaRiskLevel, string> = { HIGH: "HOCH", MEDIUM: "MITTEL", LOW: "NIEDRIG" };

// «HOCH» oder, bei einem nicht eingeordneten Tool (ab 0.13.0, `riskBasis: "if_write"`), «HOCH, falls es schreibt».
export function riskTextDe(entry: Pick<ToolSchemaAuditEntry, "riskLevel" | "riskBasis">): string {
  const word = RISK_WORD_DE[entry.riskLevel];
  return entry.riskBasis === "if_write" ? `${word}, falls es schreibt` : word;
}
