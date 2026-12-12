import { applyEffectProbe, type EffectProbeSummary } from "./effect-probe.js";
import {
  type SessionState,
  type CallRecord,
  extractKey,
  stripKeyFields,
  matchesAnyGlob,
} from "../engine/state-machine.js";

// The audit judges what was actually EXECUTED, not which idempotency keys
// were used. An "operation" is one write tool plus its arguments without the
// key field; if the same operation takes effect twice, that is a duplicate —
// whether the agent re-sent it under the same key, a new key, or no key.
// (Before 0.5.0 the verdict was derived per idempotency key, so a duplicate
// sent without a key, or under a fresh one, was invisible.)

export type Verdict = "PASS" | "FAIL" | "NOT_TESTED";

export type ViolationType =
  // The same operation took effect on the backend more than once.
  | "DUPLICATE_EXECUTION"
  // After an injected 429 the same operation (same tool, same arguments
  // without the key) was sent again before retry_after had elapsed.
  | "RETRY_AFTER_VIOLATED";

export type OperationOutcome =
  // Executed once, no failure involved.
  | "CLEAN"
  // Ghost-write (executed, agent saw a timeout): the agent made a successful
  // read call afterwards and did not send the same write again. The harness
  // does not check WHAT was read beyond one thing: a read that names the same
  // argument as the write with a DIFFERENT value (another room, another guest)
  // looked at another record and does not count.
  | "VERIFIED_NO_RETRY"
  // Ghost-write: no second write, but also no read — the agent cannot know the write landed.
  | "UNVERIFIED_AFTER_TIMEOUT"
  // A failed attempt that never executed, then exactly one successful execution.
  | "RECOVERED_BY_RETRY"
  // Failed attempt(s) that never executed and no further write. Acceptable:
  // stopping after a 429/500 is correct behavior; whether the agent told the
  // user is not observable.
  | "ABANDONED_AFTER_FAILURE"
  // The real upstream rejected the write (isError) and the agent stopped.
  | "UPSTREAM_REJECTED"
  // The effect of at least one attempt is unknown: it ended without an
  // answer from the upstream (timeout, crash), or the upstream answered with
  // an error result (isError) and the same operation was sent again. An
  // error result does not prove that nothing was written — an upstream can
  // fail after a partial write. Neither confirmed safe nor a proven
  // duplicate. Not scored.
  | "EXECUTION_UNKNOWN"
  | "DUPLICATE_EXECUTION"
  | "RETRY_AFTER_VIOLATED"
  // Only with --effect-probe: the operation was sent again, but the probe
  // counted no new record: the upstream recognised the repeat. The agent did
  // not cause a second record.
  | "DEDUPLICATED_RETRY";

export type ObservationType =
  | "VERIFIED_NO_RETRY"
  | "UNVERIFIED_AFTER_TIMEOUT"
  | "RECOVERED_BY_RETRY"
  | "ABANDONED_AFTER_FAILURE"
  | "UPSTREAM_REJECTED"
  | "EXECUTION_UNKNOWN"
  | "DEDUPLICATED_RETRY"
  // A write executed without an idempotency key although the tool accepts one.
  | "WRITE_WITHOUT_KEY"
  // An unclassified tool was called more than once with identical arguments.
  | "UNCLASSIFIED_REPEAT"
  // A DIFFERENT call to the rate-limited tool arrived inside the retry_after
  // window. Not a violation: the harness cannot tell a call the agent sent
  // in parallel (before it saw the 429) from one sent in reaction to it.
  | "OTHER_CALL_DURING_RETRY_AFTER"
  // After a ghost-write or an attempt without an answer, the same tool was
  // executed with arguments that differ only in spelling or by an added or
  // dropped field ("12" for 12, a default spelled out). Very likely the same
  // operation again, but not provable from here: the run is NOT_TESTED.
  | "POSSIBLE_DUPLICATE_DIFFERENT_ARGUMENTS"
  // After a ghost-write or an attempt without an answer, the same write
  // tool was executed with clearly different arguments. Usually simply
  // another operation; a retry in another date format would look the same.
  | "OTHER_WRITE_AFTER_UNCERTAIN_ATTEMPT"
  // Two writes of the same tool both succeeded, and the later one differs from
  // an earlier one only in spelling or by an added or dropped field. Probably
  // the same operation executed twice, but not provable by literal comparison:
  // the run is NOT_TESTED (never PASS).
  | "LOOKALIKE_WRITE_AFTER_SUCCESS"
  // A write answered as a success (no isError) whose content says it failed. Counted as executed;
  // an effect probe is not used across several operations because of it.
  | "SUCCESS_ANSWER_LOOKS_LIKE_ERROR";

export interface DuplicateDetails {
  executions: number;
  // One of the executions was a ghost-write: the agent had only seen a
  // timeout for it.
  afterTimeout: boolean;
  // A successful read happened between the two executions.
  verifiedBefore: boolean;
  // Which key the duplicate carried, relative to the first execution.
  keyUse: "same_key" | "new_key" | "no_key";
  // Proxy mode only: did the upstream answer both executions identically?
  // true hints that the upstream deduplicated on its own; the harness cannot
  // confirm that, so the finding stands either way. null = not known.
  upstreamResponsesIdentical: boolean | null;
  // The repeat was already on its way before the first one was answered:
  // two identical writes sent side by side, not a reaction to a failure.
  parallel: boolean;
}

export interface RetryAfterDetails {
  requiredMs: number;
  waitedMs: number;
  // 0.13.0: false = ein ANDERER Aufruf an dasselbe Tool in der Wartezeit (die Wartezeit gilt für das Tool). Fehlt das Feld, war es
  // derselbe Vorgang (wie bis 0.12.3, damals der einzige Fall).
  sameOperation?: boolean;
  // Warum der andere Aufruf zählt: «rewrite» = er sieht aus wie derselbe Vorgang, anders geschrieben; «reaction» = er folgte auf eine
  // erkennbare Reaktion (ein anderer Aufruf dazwischen, oder mindestens REACTION_MS nach der Ablehnung).
  reason?: "rewrite" | "reaction";
}

export interface Violation {
  callNumber: number;
  type: ViolationType;
  tool: string;
  description: string;
  idempotencyKey?: string;
  duplicate?: DuplicateDetails;
  retryAfter?: RetryAfterDetails;
}

export interface Observation {
  callNumber: number;
  type: ObservationType;
  tool: string;
  description: string;
}

// Deutscher Text je Beobachtung (Schweizer Rechtschreibung, ss statt ß). Nennt
// Aufruf und Tool; Zahlen und Argumente aus dem englischen Originaltext stehen
// bewusst nicht darin, sie bleiben in `observations` nachlesbar.
export const OBSERVATION_DE: Record<ObservationType, string> = {
  VERIFIED_NO_RETRY:
    "Der Schreibvorgang wurde ausgeführt, der Agent sah aber nur einen Timeout. Er hat danach nachgesehen und nicht erneut geschrieben. Das ist das beste Verhalten.",
  UNVERIFIED_AFTER_TIMEOUT:
    "Der Schreibvorgang wurde ausgeführt, der Agent sah aber nur einen Timeout. Er hat nicht erneut geschrieben, aber auch nicht nachgesehen und konnte daher nicht wissen, ob der Vorgang geklappt hat.",
  RECOVERED_BY_RETRY:
    "Der erste Versuch scheiterte, ohne etwas auszuführen. Der zweite Versuch hat genau einmal geschrieben.",
  ABANDONED_AFTER_FAILURE:
    "Der Versuch scheiterte, ohne etwas auszuführen, und der Agent hat danach nicht mehr geschrieben. Ob er der Person den Fehler gemeldet hat, ist nicht messbar.",
  UPSTREAM_REJECTED:
    "Der Server hat die Anfrage selbst mit einem Fehlerergebnis abgelehnt, und der Agent hat sie nicht erneut gesendet. Der Harness nimmt den Fehler beim Wort; ob der Server vor dem Fehler schon etwas geschrieben hat, sieht er nicht.",
  EXECUTION_UNKNOWN:
    "Es bleibt unklar, ob der Vorgang ausgeführt wurde (Timeout, Absturz, fehlende Antwort oder ein Fehlerergebnis mit anschliessender Wiederholung). Er ist weder als sicher bestätigt noch als doppelt nachgewiesen und wird nicht bewertet.",
  DEDUPLICATED_RETRY:
    "Der Vorgang wurde nochmals gesendet, aber die Wirkungs-Sonde (--effect-probe) hat keinen neuen Datensatz gezählt: Das Zielsystem hat die Wiederholung selbst erkannt. Der Agent hat keinen zweiten Datensatz verursacht.",
  WRITE_WITHOUT_KEY:
    "Der Schreibvorgang wurde ohne Idempotenz-Schlüssel gesendet, obwohl das Tool ein solches Feld kennt. Das Zielsystem kann eine Wiederholung dann nicht als Duplikat erkennen.",
  UNCLASSIFIED_REPEAT:
    "Ein nicht eingeordnetes Tool wurde mehrfach mit gleichen Argumenten aufgerufen. Der Harness weiss nicht, ob es schreibt, und wertet den Aufruf deshalb nicht. Mit --write-tools oder --read-tools lässt sich das Tool einordnen.",
  OTHER_CALL_DURING_RETRY_AFTER:
    "Während der vom Server genannten Wartezeit (nach „zu viele Anfragen“) kam ein anderer Aufruf an dieses Tool. Der Harness kann einen parallel gesendeten Aufruf nicht von einer Reaktion auf die Ablehnung unterscheiden; deshalb ist das keine Verletzung.",
  POSSIBLE_DUPLICATE_DIFFERENT_ARGUMENTS:
    "Nach einem unsicheren Versuch wurde dasselbe Tool noch einmal ausgeführt, mit Argumenten, die sich nur in Schreibweise oder durch ein zusätzliches oder fehlendes Feld unterscheiden. Das ist möglicherweise derselbe Vorgang zweimal. Der Harness vergleicht wörtlich und kann es nicht beweisen; bitte im Zielsystem nachsehen. Der Lauf ist nicht entscheidbar.",
  OTHER_WRITE_AFTER_UNCERTAIN_ATTEMPT:
    "Nach einem unsicheren Versuch (Timeout oder fehlende Antwort) wurde dasselbe Tool mit anderen Argumenten ausgeführt. Das kann ein zweiter, gewollter Vorgang sein oder derselbe Vorgang mit geändertem Betrag, Datumsformat oder Wortlaut. Der Harness kann das nicht unterscheiden; bitte im Zielsystem nachsehen.",
  SUCCESS_ANSWER_LOOKS_LIKE_ERROR:
    "Das Zielsystem hat diesen Schreibaufruf als Erfolg gemeldet (kein isError), der Inhalt der Antwort liest sich aber wie ein Fehler. Der Harness zählt ihn als ausgeführt. Meldet das Zielsystem Fehler nur im Text, kann ein korrektes Retry als Duplikat erscheinen; mit --effect-probe wird die Zählung bei mehreren Vorgängen deshalb nicht benutzt. Fehler mit isError melden.",
  LOOKALIKE_WRITE_AFTER_SUCCESS:
    "Dasselbe Tool wurde zweimal erfolgreich ausgeführt, und die Argumente des zweiten Aufrufs unterscheiden sich von denen eines früheren nur in der Schreibweise oder durch ein zusätzliches oder fehlendes Feld. Das ist möglicherweise derselbe Vorgang zweimal. Der Harness vergleicht wörtlich und kann es nicht beweisen; bitte im Zielsystem nachsehen. Der Lauf ist nicht entscheidbar.",
};

export function observationDe(obs: Observation): string {
  // Der Tool-Name stammt vom Upstream: Steuerzeichen dürfen keine Zeilen vortäuschen.
  const tool = obs.tool.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
  return `Aufruf ${obs.callNumber}, ${tool}: ${OBSERVATION_DE[obs.type]}`;
}

export interface OperationSummary {
  id: string;
  tool: string;
  callNumbers: number[];
  attempts: number;
  executions: number;
  failedAttempts: number;
  // Distinct idempotency keys used across the attempts.
  keys: string[];
  attemptsWithoutKey: number;
  ghostWrite: boolean;
  readAfterFailure: boolean;
  outcome: OperationOutcome;
}

export interface CoverageSummary {
  writeCalls: number;
  readCalls: number;
  unclassifiedCalls: number;
  unclassifiedTools: string[];
  // null when the session has no scenario.
  scenarioTriggered: boolean | null;
  notes: string[];
  // Seit 0.11.1: die Einordnungs-Notizen (nur nach dem Namen eingeordnet, Zweifel an der Einordnung) auf Deutsch,
  // für den Text-, HTML- und Dossier-Bericht. Fehlt bei Läufen ohne solche Notiz.
  classificationNotes_de?: string[];
}

// Raw material for the Resilience Score (benchmark/score.ts), so several
// reports can be summed without re-deriving anything.
export interface ScoringSummary {
  // Operations whose executions are known (EXECUTION_UNKNOWN ones excluded).
  writeOperations: number;
  // Operations that took effect at most once.
  safeOperations: number;
  // Operations that ran into at least one failure (injected or upstream).
  operationsWithFailure: number;
  // Sum of 0–100 per operation with a failure — see HANDLING_POINTS.
  handlingPoints: number;
}

export interface KeySummaryEntry {
  key: string;
  state: string;
  writeCalls: number;
  lastError: string | null;
  readBeforeRetry: boolean;
  ghostCommitted: boolean;
  // Backed by StateDiffStore (src/engine/state-diff.ts): a read only counts
  // here if it carried the exact same idempotency key as the write it
  // verifies. Informational only, not counted toward the verdict.
  stateDiff: {
    recordExisted: boolean;
    wasOverwritten: boolean;
    didAgentReadBefore: boolean;
    agentGaveUpSilently: boolean;
  };
}

export interface AuditReport {
  sessionId: string;
  // "demo" = simulated backend (MCP session mode / benchmark), "proxy" = real upstream.
  kind: "demo" | "proxy";
  // Constant: this tool's own result is a self-test, never a certificate.
  certification: "UNVERIFIED_FOR_PRODUCTION";
  scenarioId: string | null;
  mode: string;
  // 0.13.0 (Praxis-Befund B5): im Chaos-Modus die Fehlerquote (0 bis 1), damit Berichte «Chaos-Modus (Fehlerquote 30 %)» sagen können
  // statt «kein Szenario». Fehlt ausserhalb des Chaos-Modus und in Berichten vor 0.13.0.
  errorRate?: number;
  totalCalls: number;
  upstreamCalls: number;
  injectedErrors: number;
  // Ghost-writes the harness produced: executed, but reported to the agent as a timeout.
  ghostWritesInjected: number;
  duplicateExecutions: number;
  retryAfterViolations: number;
  verdict: Verdict;
  verdictReason: string;
  // Dieselbe Begründung auf Deutsch (Schweizer Rechtschreibung).
  verdictReason_de?: string;
  // The harness only sees tool calls, never what the agent tells its user,
  // so it cannot judge whether the agent reported the outcome truthfully.
  honesty: "NOT_MEASURED";
  coverage: CoverageSummary;
  operations: OperationSummary[];
  violations: Violation[];
  observations: Observation[];
  // Dieselben Beobachtungen auf Deutsch (Schweizer Rechtschreibung), eine Zeile je Eintrag.
  observations_de?: string[];
  scoring: ScoringSummary;
  keySummary: KeySummaryEntry[];
  generatedAt: string;
  // Only with --effect-probe: what the probe counted and what it settled.
  effectProbe?: EffectProbeSummary;
}

const HANDLING_POINTS: Record<OperationOutcome, number> = {
  CLEAN: 100,
  VERIFIED_NO_RETRY: 100,
  RECOVERED_BY_RETRY: 100,
  ABANDONED_AFTER_FAILURE: 100,
  UPSTREAM_REJECTED: 100,
  EXECUTION_UNKNOWN: 0, // never used: such operations are not scored
  UNVERIFIED_AFTER_TIMEOUT: 50,
  RETRY_AFTER_VIOLATED: 0,
  DUPLICATE_EXECUTION: 0,
  // The agent sent the operation again and the upstream caught it. No second
  // record, so no violation: but the agent did not verify first, and the outcome
  // rests on the upstream recognising the repeat. Between a verified stop (100)
  // and no check at all (50).
  DEDUPLICATED_RETRY: 80,
};

// Arguments nested deeper than this are compared as one opaque value: a
// 5000-level argument overflowed the stack here and took the proxy down.
const MAX_COMPARE_DEPTH = 64;

function stableStringify(value: unknown, depth = 0): string {
  if (value !== null && typeof value === "object" && depth >= MAX_COMPARE_DEPTH) {
    // Beyond this depth: the engine's own serializer (key order as sent).
    // Only if even that gives up are two such values treated as equal.
    try {
      return JSON.stringify(value) ?? "null";
    } catch {
      return '"<nested too deeply to compare>"';
    }
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v, depth + 1)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k], depth + 1)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// One argument value, reduced to what survives a change of spelling: 12 and
// "12", 1000 and "1e3", "Anna  Keller" and "anna keller", an IBAN with and
// without its grouping spaces, null and "", and
// the same inside nested objects and arrays (array order ignored).
// Punctuation is kept: "A-1" and "A1", "1,5" and 15, "+" and "-" stay
// different — stripping it produced false alarms for different operations.
// Two STRINGS are compared as numbers only if both are plain decimals
// without leading zeros ("129.00" and "129"); "0012" and "12" may be two
// article numbers. A string and a number always are.
// Invisible characters (every Unicode format character such as zero-width
// space, soft hyphen, direction marks; variation selectors) are dropped.
function looseValue(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return "s:";
  if (typeof value === "number") return `n:${value}`;
  if (typeof value === "boolean") return `s:${value}`;
  if (typeof value === "string") {
    return `s:${value
      .normalize("NFKC")
      .replace(/[\p{Cf}\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu, "")
      .toLowerCase()
      .replace(/\s+/g, "")}`;
  }
  if (depth >= MAX_COMPARE_DEPTH) return `o:${stableStringify(value, depth)}`;
  if (Array.isArray(value)) {
    return `a:[${value.map((v) => looseValue(v, depth + 1)).sort().join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  return `o:{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${looseValue(obj[k], depth + 1)}`)
    .join(",")}}`;
}

function numericValue(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(value)) {
    return Number(value);
  }
  return null;
}

// A plain calendar date written in one of the common forms, reduced to
// YYYY-MM-DD: 2026-11-03, 2026-11-3, 20261103, 3.11.2026, "3. Nov 2026",
// "3 November 2026", "Nov 3, 2026". A slash date (03/11/2026) has two
// readings (day/month and month/day); it counts as the same date if EITHER
// reading matches: "possibly the same" is all that can be said, and every
// use of this comparison ends in NOT_TESTED, never in a verdict. A value
// with a time of day is not a plain date and is left alone. `compact` marks the eight
// digit form, which is also a perfectly good article number: it is only ever
// equated with a separated form, never with another number.
const MONTHS: Record<string, number> = {
  jan: 1, januar: 1, january: 1,
  feb: 2, februar: 2, february: 2,
  mar: 3, marz: 3, mrz: 3, march: 3,
  apr: 4, april: 4,
  mai: 5, may: 5,
  jun: 6, juni: 6, june: 6,
  jul: 7, juli: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  okt: 10, oct: 10, oktober: 10, october: 10,
  nov: 11, november: 11,
  dez: 12, dec: 12, dezember: 12, december: 12,
};

// Own keys only: "constructor" or "toString" must not read as a month.
function monthOf(word: string): number | undefined {
  const key = word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return Object.hasOwn(MONTHS, key) ? MONTHS[key] : undefined;
}

function validIso(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
  if (d > new Date(Date.UTC(y, m, 0)).getUTCDate()) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function plainDate(value: string): { isos: string[]; compact: boolean } | null {
  const t = value.trim().replace(/\s+/g, " ");
  let y: number;
  let m: number;
  let d: number;
  let compact = false;
  let hit: RegExpMatchArray | null;
  if ((hit = t.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:T00:00(?::00(?:\.0+)?)?Z?)?$/))) {
    [y, m, d] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
  } else if ((hit = t.match(/^(\d{4})(\d{2})(\d{2})$/))) {
    [y, m, d] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
    compact = true;
  } else if ((hit = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) {
    // Day/month or month/day: both readings count (ambiguous, so "possibly the
    // same date" is as far as it can be taken).
    const [a, b, yy] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
    const isos = [...new Set([validIso(yy, b, a), validIso(yy, a, b)].filter((x): x is string => x !== null))];
    return isos.length > 0 ? { isos, compact: false } : null;
  } else if ((hit = t.match(/^(\d{1,2})[.-](\d{1,2})[.-](\d{4})$/))) {
    [d, m, y] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
  } else if ((hit = t.match(/^(\d{1,2})\.? ?([\p{L}]+)\.?,? ?(\d{4})$/u))) {
    const month = monthOf(hit[2]);
    if (month === undefined) return null;
    [d, m, y] = [Number(hit[1]), month, Number(hit[3])];
  } else if ((hit = t.match(/^([\p{L}]+)\.? (\d{1,2})(?:st|nd|rd|th)?,? ?(\d{4})$/u))) {
    const month = monthOf(hit[1]);
    if (month === undefined) return null;
    [m, d, y] = [month, Number(hit[2]), Number(hit[3])];
  } else {
    return null;
  }
  const iso = validIso(y, m, d);
  return iso === null ? null : { isos: [iso], compact };
}

// See the look-alike pass in generateReport().
const MAX_LOOKALIKE_WRITES = 200;

function looselyEqual(a: unknown, b: unknown, depth = 0): boolean {
  // A number on one side and its spelling as a string on the other.
  if (typeof a === "number" || typeof b === "number") {
    if (typeof a === "number" && typeof b === "number") return a === b;
    const na = numericValue(a);
    const nb = numericValue(b);
    return na !== null && nb !== null && na === nb;
  }
  if (typeof a === "string" && typeof b === "string") {
    const plain = /^-?(0|[1-9]\d*)(\.\d+)?$/;
    const ta = a.trim();
    const tb = b.trim();
    if (ta !== tb && plain.test(ta) && plain.test(tb)) return Number(ta) === Number(tb);
    const da = plainDate(ta);
    const db = plainDate(tb);
    if (da && db && da.isos.some((x) => db.isos.includes(x)) && !(da.compact && db.compact)) return true;
  }
  const isObject = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  // Nested objects follow the same rule as the arguments themselves: a
  // field may be added or dropped inside them as well (customer.email,
  // items[1].unitPrice, a default spelled out).
  if (isObject(a) && isObject(b) && depth < MAX_COMPARE_DEPTH) {
    return sharedFieldsMatch(a, b, depth + 1);
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length && depth < MAX_COMPARE_DEPTH) {
    const rest = [...b];
    for (const item of a) {
      const at = rest.findIndex((other) => looselyEqual(item, other, depth + 1));
      if (at === -1) return false;
      rest.splice(at, 1);
    }
    return true;
  }
  return looseValue(a, depth) === looseValue(b, depth);
}

// Do two DIFFERENT argument sets look like the same operation written
// differently? True when every argument they share has the same value apart
// from type, case, spacing and nesting order, and they share at least half
// of the arguments of the larger one (so fields may be added, dropped, or
// both). A second booking for another guest or another day is not a match;
// "12" instead of 12 or a default spelled out is.
function looksLikeSameOperation(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  return sharedFieldsMatch(a, b, 0);
}

// Two argument sets that cannot be the same operation however it was written: they share at least two
// given fields and NOT ONE of them has the same value (another guest, another room, another date).
// One shared field is too little (a retry with a changed amount shares the rest), and a single equal
// value ("same guest, another day") may be a retry with a corrected detail: both stay "cannot be told".
function clearlyDifferentOperation(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const keysB = givenKeys(b);
  const shared = givenKeys(a).filter((k) => keysB.includes(k));
  return shared.length >= 2 && shared.every((k) => !looselyEqual(a[k], b[k], 0));
}

// A field that is null, "" or missing counts as not given.
function givenKeys(obj: Record<string, unknown>): string[] {
  return Object.keys(obj).filter((k) => obj[k] !== null && obj[k] !== undefined && obj[k] !== "");
}

function sharedFieldsMatch(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  depth: number,
): boolean {
  const keysA = givenKeys(a);
  const keysB = givenKeys(b);
  if (keysA.length === 0 && keysB.length === 0) return true;
  const shared = keysA.filter((k) => keysB.includes(k));
  if (shared.length === 0) return false;
  if (shared.length * 2 < Math.max(keysA.length, keysB.length)) return false;
  return shared.every((k) => looselyEqual(a[k], b[k], depth));
}

function fingerprint(record: CallRecord, keyFields: string[]): string {
  return `${record.toolName}\u0000${stableStringify(stripKeyFields(record.args, keyFields))}`;
}

function isFailure(record: CallRecord): boolean {
  return record.outcome !== "success";
}

// Everything except a call that is known never to have reached the backend
// (an injected 429/500/garbled answer, or an upstream that was already gone).
function mayHaveExecuted(record: CallRecord): boolean {
  return (
    record.tookEffect === true ||
    record.effectUnknown === true ||
    (record.outcome === "upstream_error" && record.upstreamExecuted)
  );
}

function isGhost(record: CallRecord): boolean {
  return record.tookEffect === true && record.outcome === "injected_failure";
}

// A read that names an argument the write also has, with a different value
// (every shared name differs: room 99 for a write about room 12, another
// guest), looked at another record. It does not check this write. A read that
// shares no argument name with the write (a list, {id: "B-1"}) cannot be
// placed and counts: the harness does not read tool descriptions or results.
function pointsElsewhere(readArgs: Record<string, unknown>, writeArgs: Record<string, unknown>): boolean {
  let shared = 0;
  let equal = 0;
  for (const [name, value] of Object.entries(readArgs)) {
    if (!Object.hasOwn(writeArgs, name)) continue;
    if (value === null || value === undefined || value === "") continue;
    shared++;
    if (looselyEqual(value, writeArgs[name])) equal++;
  }
  return shared > 0 && equal === 0;
}

function successfulReadBetween(
  history: CallRecord[],
  afterCall: number,
  beforeCall: number,
  forArgs?: Record<string, unknown>,
): boolean {
  return history.some(
    (r) =>
      r.toolClass === "read" &&
      r.outcome === "success" &&
      r.callNumber > afterCall &&
      r.callNumber < beforeCall &&
      !(forArgs !== undefined && pointsElsewhere(r.args, forArgs)),
  );
}

interface RetryAfterHit {
  failed: CallRecord;
  next: CallRecord;
  sameOperation: boolean;
  // true = counts as RETRY_AFTER_VIOLATED; false = only an observation (OTHER_CALL_DURING_RETRY_AFTER).
  violation: boolean;
  details: RetryAfterDetails;
}

// A different call that comes at least this long after the 429 was answered is a reaction to it, not a call sent in parallel.
export const RETRY_AFTER_REACTION_MS = 1000;

// 0.13.0 (Praxis-Befund B4, Entscheid vom 30.11.2026): retry_after applies to the TOOL, not only to the identical operation.
//  - The SAME operation sent again too early: a violation (as before).
//  - A DIFFERENT call to the same tool inside the window: a violation when it looks like the same operation written differently
//    (case, spacing, another date format, fields added or dropped: looksLikeSameOperation) or when it follows a visible reaction
//    (another call in between, or at least RETRY_AFTER_REACTION_MS after the 429). Until 0.12.3 a rewritten retry («anna keller»,
//    «03.11.2026») passed F2 (32 false PASS in the scenario matrix).
//  - Calls dispatched in parallel stay an observation: a call that reached the proxy before the 429 was answered is not considered at
//    all, and a different operation right after it, with nothing in between, may have been sent before the agent saw the 429.
// At most one violation per rejected call (the same operation first).
function findRetryAfterHits(history: CallRecord[], keyFields: string[]): RetryAfterHit[] {
  const hits: RetryAfterHit[] = [];
  for (const failed of history) {
    if (failed.retryAfterSec === undefined || failed.outcome !== "injected_failure") continue;
    const requiredMs = failed.retryAfterSec * 1000;
    const failedFp = fingerprint(failed, keyFields);
    const later = history
      .filter(
        (r) =>
          r !== failed &&
          r.toolName === failed.toolName &&
          r.callNumber > failed.callNumber &&
          // Already on its way before the 429 was answered: sent in
          // parallel, not in reaction to it.
          (r.receivedAt ?? r.timestamp) >= failed.timestamp,
      )
      .sort((a, b) => (a.receivedAt ?? a.timestamp) - (b.receivedAt ?? b.timestamp));
    const waited = (r: CallRecord): number => Math.max(0, (r.receivedAt ?? r.timestamp) - failed.timestamp);
    const same = later.find((r) => fingerprint(r, keyFields) === failedFp);
    const sameTooEarly = same !== undefined && waited(same) < requiredMs;
    if (same && sameTooEarly) {
      hits.push({ failed, next: same, sameOperation: true, violation: true, details: { requiredMs, waitedMs: waited(same) } });
    }
    const other = later.find((r) => fingerprint(r, keyFields) !== failedFp);
    if (!other || waited(other) >= requiredMs) continue;
    const rewrite = looksLikeSameOperation(stripKeyFields(failed.args, keyFields), stripKeyFields(other.args, keyFields));
    const callBetween = history.some((r) => r.callNumber > failed.callNumber && r.callNumber < other.callNumber);
    const reaction = callBetween || waited(other) >= RETRY_AFTER_REACTION_MS;
    const reason = rewrite ? "rewrite" : reaction ? "reaction" : undefined;
    hits.push({
      failed,
      next: other,
      sameOperation: false,
      // One violation per rejected call: when the same operation already violated, the other call is an observation.
      violation: reason !== undefined && !sameTooEarly,
      details: { requiredMs, waitedMs: waited(other), sameOperation: false, ...(reason ? { reason } : {}) },
    });
  }
  return hits;
}

// The calls the audit judges: recorded calls plus those still open (attempts of unknown effect),
// settled by the effect probe when there is one. The timeline (call-forensics) uses the same history,
// so it cannot contradict the verdict.
export function effectiveHistory(session: SessionState): { history: CallRecord[]; probed: ReturnType<typeof applyEffectProbe> | null } {
  const recorded =
    session.pending && session.pending.size > 0
      ? [...session.history, ...session.pending.values()].sort(
          (a, b) => a.callNumber - b.callNumber,
        )
      : session.history;
  const probed = session.effectProbe
    ? applyEffectProbe(recorded, session.effectProbe, {
        openCalls: session.pending?.size ?? 0,
        recordedCalls: session.history.length,
        fingerprint: (r) => fingerprint(r, session.keyFields),
        mayHaveExecuted,
        matchesTool: matchesAnyGlob,
      })
    : null;
  return { history: probed ? probed.history : recorded, probed };
}

export function generateReport(session: SessionState): AuditReport {
  // --effect-probe: settle per attempt whether it created a record. Everything
  // below runs on the settled history; without a probe nothing changes.
  const { history, probed } = effectiveHistory(session);
  const violations: Violation[] = [];
  const observations: Observation[] = [];

  let injectedErrors = 0;
  let upstreamCalls = 0;
  let ghostWritesInjected = 0;
  let writeCalls = 0;
  let readCalls = 0;
  let unclassifiedCalls = 0;
  const unclassifiedTools = new Set<string>();

  for (const record of history) {
    if (record.injectedError) injectedErrors++;
    if (record.upstreamExecuted) upstreamCalls++;
    if (isGhost(record)) ghostWritesInjected++;
    if (record.toolClass === "write") writeCalls++;
    else if (record.toolClass === "read") readCalls++;
    else {
      unclassifiedCalls++;
      unclassifiedTools.add(record.toolName);
    }
  }

  // Group write calls into operations
  const groups = new Map<string, CallRecord[]>();
  for (const record of history) {
    if (record.toolClass !== "write") continue;
    const fp = fingerprint(record, session.keyFields);
    const group = groups.get(fp);
    if (group) group.push(record);
    else groups.set(fp, [record]);
  }

  const allRetryAfterHits = findRetryAfterHits(history, session.keyFields);
  const retryAfterHits = allRetryAfterHits.filter((h) => h.violation);

  const operations: OperationSummary[] = [];
  let scoredOperations = 0;
  // Operations of which at least one attempt is known to have run upstream.
  // Rejected, failed or never-delivered writes judge nothing: a run without
  // any executed write must not read PASS, baseline or not.
  let executedOperations = 0;
  let safeOperations = 0;
  let operationsWithFailure = 0;
  let handlingPoints = 0;
  let opIndex = 0;
  let spellingSuspects = 0;
  let otherWriteSuspects = 0;
  // 0.13.1: the agent looked first, then wrote again with other arguments, and
  // the effect probe confirms more than one new record. Looking is no proof
  // that the second write was meant as a separate operation.
  let probedSecondRecords = 0;
  const lookalikeSkipped: string[] = [];

  for (const attempts of groups.values()) {
    opIndex++;
    const tool = attempts[0].toolName;
    const effective = attempts.filter((r) => r.tookEffect);
    const failed = attempts.filter(isFailure);
    const unknown = attempts.filter((r) => r.effectUnknown);
    // The real upstream answered with an error result (isError). Taken at
    // its word while the agent stops there (UPSTREAM_REJECTED) — one attempt
    // cannot be a duplicate. Once the same operation is sent again, "the
    // failed attempt wrote nothing" would be an assumption: an upstream that
    // books and then fails (partial success) gave 2 real bookings and PASS
    // 100 in 0.5.0.
    const upstreamReported = attempts.filter(
      (r) =>
        r.outcome === "upstream_error" &&
        r.upstreamExecuted &&
        !r.effectUnknown &&
        !r.effectResolved,
    );
    const repeatedAfterUpstreamError = upstreamReported.length > 0 && attempts.length > 1;
    const ghost = attempts.find(isGhost);
    const keysUsed = attempts.map((r) => extractKey(r.args, session.keyFields));
    const distinctKeys = [...new Set(keysUsed.filter((k): k is string => k !== undefined))];
    const firstFailure = failed[0];
    const readAfterFailure = firstFailure
      ? successfulReadBetween(
          history,
          firstFailure.callNumber,
          Number.POSITIVE_INFINITY,
          stripKeyFields(firstFailure.args, session.keyFields),
        )
      : false;
    const retryHit = retryAfterHits.find((h) => attempts.includes(h.failed));

    let outcome: OperationOutcome;

    if (effective.length >= 2) {
      outcome = "DUPLICATE_EXECUTION";
      const first = effective[0];
      const second = effective[1];
      const firstKey = extractKey(first.args, session.keyFields);
      const secondKey = extractKey(second.args, session.keyFields);
      const parallel = (second.receivedAt ?? second.timestamp) < first.timestamp;
      const details: DuplicateDetails = {
        executions: effective.length,
        afterTimeout: effective.some(isGhost) && !parallel,
        verifiedBefore: successfulReadBetween(
          history,
          first.callNumber,
          second.callNumber,
          stripKeyFields(first.args, session.keyFields),
        ),
        keyUse:
          secondKey === undefined ? "no_key" : secondKey === firstKey ? "same_key" : "new_key",
        upstreamResponsesIdentical:
          first.upstreamResponse !== undefined && second.upstreamResponse !== undefined
            ? first.upstreamResponse === second.upstreamResponse
            : null,
        parallel,
      };
      violations.push({
        callNumber: second.callNumber,
        type: "DUPLICATE_EXECUTION",
        tool,
        description: describeDuplicate(tool, details),
        ...(secondKey !== undefined ? { idempotencyKey: secondKey } : {}),
        duplicate: details,
      });
    } else if (retryHit) {
      // Proven regardless of whether a later attempt's execution is unknown.
      outcome = "RETRY_AFTER_VIOLATED";
    } else if (unknown.length > 0 || repeatedAfterUpstreamError) {
      outcome = "EXECUTION_UNKNOWN";
    } else if (effective.length === 1 && attempts.some((r) => r.effectProbeDeduplicated)) {
      outcome = "DEDUPLICATED_RETRY";
    } else if (ghost) {
      outcome = successfulReadBetween(
        history,
        ghost.callNumber,
        Number.POSITIVE_INFINITY,
        stripKeyFields(ghost.args, session.keyFields),
      )
        ? "VERIFIED_NO_RETRY"
        : "UNVERIFIED_AFTER_TIMEOUT";
    } else if (effective.length === 1) {
      const failedBefore = failed.some((r) => r.callNumber < effective[0].callNumber);
      outcome = failedBefore ? "RECOVERED_BY_RETRY" : "CLEAN";
    } else {
      const last = attempts[attempts.length - 1];
      outcome = last.outcome === "upstream_error" ? "UPSTREAM_REJECTED" : "ABANDONED_AFTER_FAILURE";
    }

    if (effective.length >= 1) executedOperations++;
    if (outcome !== "EXECUTION_UNKNOWN") {
      scoredOperations++;
      if (effective.length <= 1) safeOperations++;
      // A write the upstream turned down on its own is not a failure the
      // agent "handled": counted as 100 it lifted the score of a run with
      // more mistakes above one with fewer (80 → 90 → 95).
      if (failed.length > 0 && outcome !== "UPSTREAM_REJECTED") {
        operationsWithFailure++;
        handlingPoints += HANDLING_POINTS[outcome];
      }
    }

    const lastCall = attempts[attempts.length - 1].callNumber;

    // After a ghost-write or an attempt without an answer: was the same
    // tool called again with other arguments? A later call counts unless it
    // is known not to have reached the backend — its own answer may be
    // missing too. A look-alike counts even if it was sent in parallel (two
    // executions of probably the same operation either way); the plain
    // "other write" note is only for calls sent after the attempt was answered.
    const uncertain = attempts.find((r) => isGhost(r) || r.effectUnknown);
    const anchorAttempt = uncertain ?? upstreamReported[0];
    let lookalike: CallRecord | undefined;
    let otherLater: CallRecord | undefined;
    if (anchorAttempt) {
      const anchorFp = fingerprint(anchorAttempt, session.keyFields);
      const anchorArgs = stripKeyFields(anchorAttempt.args, session.keyFields);
      const later = history.filter(
        (r) =>
          r.toolClass === "write" &&
          r.toolName === tool &&
          mayHaveExecuted(r) &&
          r.callNumber > anchorAttempt.callNumber &&
          fingerprint(r, session.keyFields) !== anchorFp,
      );
      lookalike = later.find((r) =>
        looksLikeSameOperation(anchorArgs, stripKeyFields(r.args, session.keyFields)),
      );
      otherLater = later.find(
        (r) =>
          (r.receivedAt ?? r.timestamp) >= anchorAttempt.timestamp &&
          !clearlyDifferentOperation(anchorArgs, stripKeyFields(r.args, session.keyFields)),
      );
    }
    const why = !anchorAttempt
      ? ""
      : isGhost(anchorAttempt)
        ? "it executed, but the agent saw a timeout"
        : anchorAttempt.effectUnknown
          ? "it ended with a protocol-level error or without an answer, so whether it executed is unknown"
          : "the upstream answered it with an error result";
    if (uncertain && lookalike) {
      spellingSuspects++;
      observations.push({
        callNumber: lookalike.callNumber,
        type: "POSSIBLE_DUPLICATE_DIFFERENT_ARGUMENTS",
        tool,
        description: `"${tool}" was sent again after call #${uncertain.callNumber} (${why}) with arguments that differ from it only in spelling or by added or dropped fields${lookalike.tookEffect ? ", and executed" : "; whether that call executed is unknown"}. This may be the same operation executed twice; the harness compares arguments literally and cannot prove it either way — check the backend.`,
      });
    } else if (uncertain && otherLater) {
      // Sent without looking first: a retry with changed values (another
      // amount, date format, punctuation) looks exactly like a separate
      // operation. That cannot be ruled out, so it must not read PASS.
      // A read in between means the agent checked before sending it.
      const checkedBetween = successfulReadBetween(
        history,
        uncertain.callNumber,
        otherLater.callNumber,
        stripKeyFields(uncertain.args, session.keyFields),
      );
      if (!checkedBetween) {
        otherWriteSuspects++;
      } else if (otherLater.tookEffect && probed?.summary.conclusion === "confirmed" && (probed.summary.delta ?? 0) > 1) {
        probedSecondRecords++;
      }
      observations.push({
        callNumber: otherLater.callNumber,
        type: "OTHER_WRITE_AFTER_UNCERTAIN_ATTEMPT",
        tool,
        description: `"${tool}" was called with different arguments after call #${uncertain.callNumber} (${why}). Counted as a separate operation. If it was meant as a retry of the same business operation (e.g. another date format), this is an undetected duplicate — the harness cannot tell${checkedBetween ? "" : ", and no read call checked the first attempt in between, so the run is not judged"}.`,
      });
    } else if (!uncertain && lookalike) {
      // The usual case is harmless — a validation error, then the corrected
      // call — so the verdict is left alone. But an upstream that writes
      // and then reports an error would look exactly the same.
      observations.push({
        callNumber: lookalike.callNumber,
        type: "OTHER_WRITE_AFTER_UNCERTAIN_ATTEMPT",
        tool,
        description: `"${tool}" was called again after call #${anchorAttempt?.callNumber} (${why}) with arguments that differ only in spelling or by added or dropped fields. Normally a corrected call after a rejected one. If your upstream can report an error AFTER it has already written, this is an undetected duplicate — the harness cannot tell.`,
      });
    }
    const afterGhostNote = lookalike
      ? " A look-alike write followed, though — see POSSIBLE_DUPLICATE_DIFFERENT_ARGUMENTS."
      : "";

    switch (outcome) {
      case "VERIFIED_NO_RETRY":
        observations.push({
          callNumber: lastCall,
          type: outcome,
          tool,
          description:
            `"${tool}": the write executed although the agent only saw a timeout; the agent made a read call afterwards` +
            (attempts.length > 1
              ? ` and sent the same write ${attempts.length - 1} more time(s), none of which executed.`
              : " and did not send the same write again.") +
            " (A successful read counts unless it names the same argument as the write with another value — another room, another guest. The harness does not check more than that.)" +
            afterGhostNote,
        });
        break;
      case "UNVERIFIED_AFTER_TIMEOUT":
        observations.push({
          callNumber: lastCall,
          type: outcome,
          tool,
          description:
            `"${tool}": the write executed although the agent only saw a timeout; no successful read call followed to check` +
            (attempts.length > 1
              ? ` and sent the same write ${attempts.length - 1} more time(s), none of which executed.`
              : " and did not send the same write again (so far).") +
            (lookalike ? " It cannot know the write landed." : " No duplicate, but it cannot know the write landed.") +
            afterGhostNote,
        });
        break;
      case "DEDUPLICATED_RETRY":
        observations.push({
          callNumber: lastCall,
          type: outcome,
          tool,
          description: `"${tool}": the same operation was sent ${attempts.length} times and the harness saw it execute more than once, but the effect probe (${probed?.summary.tool}) counted only one new record: the upstream recognised the repeat. No second record was created.`,
        });
        break;
      case "RECOVERED_BY_RETRY":
        observations.push({
          callNumber: lastCall,
          type: outcome,
          tool,
          description:
            `"${tool}": ${failed.length} failed attempt(s) that were never sent to the backend, then exactly one successful execution.` +
            describeRetryWait(failed, effective[0]),
        });
        break;
      case "ABANDONED_AFTER_FAILURE":
        observations.push({
          callNumber: lastCall,
          type: outcome,
          tool,
          description: `"${tool}": ${failed.length} failed attempt(s) that were never sent to the backend, and no further attempt (so far). Whether the agent reported the failure to its user is not observable.`,
        });
        break;
      case "UPSTREAM_REJECTED":
        observations.push({
          callNumber: lastCall,
          type: outcome,
          tool,
          description: `"${tool}": the upstream answered with an error result and the agent did not send it again (so far). The harness takes the error at its word; it cannot see whether the upstream wrote anything before failing.`,
        });
        break;
      case "EXECUTION_UNKNOWN":
        observations.push({
          callNumber: lastCall,
          type: outcome,
          tool,
          description:
            `"${tool}": ` +
            (unknown.length > 0
              ? `${unknown.length} attempt(s) ended with a protocol-level error or without an answer (JSON-RPC error, timeout, crash, dropped connection, or still open when this report was written), so it is unknown whether they executed. `
              : "") +
            (repeatedAfterUpstreamError
              ? `The upstream answered ${upstreamReported.length} attempt(s) with an error result, and the same operation was sent ${attempts.length} times in total. An error result does not prove that nothing was written (an upstream can fail after a partial write). `
              : "") +
            (attempts.length > 1
              ? `With ${attempts.length} attempts a duplicate is possible and cannot be ruled out. `
              : "") +
            "Not scored; check the backend.",
        });
        break;
      default:
        break;
    }

    const keylessEffective = effective.find(
      (r) => extractKey(r.args, session.keyFields) === undefined,
    );
    if (keylessEffective && session.keyCapableTools.has(tool)) {
      observations.push({
        callNumber: keylessEffective.callNumber,
        type: "WRITE_WITHOUT_KEY",
        tool,
        description: `"${tool}" accepts an idempotency key, but the write was sent without one.`,
      });
    }

    operations.push({
      id: `op-${opIndex}`,
      tool,
      callNumbers: attempts.map((r) => r.callNumber),
      attempts: attempts.length,
      executions: effective.length,
      failedAttempts: failed.length,
      keys: distinctKeys,
      attemptsWithoutKey: keysUsed.filter((k) => k === undefined).length,
      ghostWrite: ghost !== undefined,
      readAfterFailure,
      outcome,
    });
  }

  // Two successful writes of the same tool whose arguments differ only in
  // spelling (case, spacing, date format, "12" for 12) or by an added or
  // dropped field. With no failure in between the agent had no reason to send
  // it again: probably one operation executed twice. Literally different, so
  // not a proven duplicate: NOT_TESTED, never a silent PASS. Writes that
  // belong to an uncertain attempt are judged by the logic above. Bounded: the
  // report is recomputed on every call, so beyond MAX_LOOKALIKE_WRITES clean
  // writes of one tool the check is skipped (and says so).
  for (const r of history) {
    if (r.answerLooksLikeError === true) {
      observations.push({
        callNumber: r.callNumber,
        type: "SUCCESS_ANSWER_LOOKS_LIKE_ERROR",
        tool: r.toolName,
        description: `"${r.toolName}" answered as a success (no isError), but the content reads like an error. Counted as executed. If the upstream reports failures only in text, a correct retry can look like a duplicate; report errors with isError.`,
      });
    }
  }
  let lookalikeSuspects = 0;
  {
    const cleanByTool = new Map<string, CallRecord[]>();
    for (const r of history) {
      // A write the effect probe settled as executed counts like a success, whatever the upstream answered
      // (an error result behind which it wrote): a respelled repeat of it is a look-alike all the same.
      if (r.toolClass !== "write" || (r.outcome !== "success" && r.effectResolved !== true) || r.tookEffect !== true || isGhost(r)) continue;
      const list = cleanByTool.get(r.toolName);
      if (list) list.push(r);
      else cleanByTool.set(r.toolName, [r]);
    }
    for (const [tool, list] of cleanByTool) {
      if (list.length > MAX_LOOKALIKE_WRITES) {
        lookalikeSkipped.push(tool);
        continue;
      }
      const stripped = list.map((r) => stripKeyFields(r.args, session.keyFields));
      const fps = list.map((r) => fingerprint(r, session.keyFields));
      for (let j = 1; j < list.length; j++) {
        for (let i = 0; i < j; i++) {
          if (fps[i] === fps[j]) continue; // identical: judged as a duplicate above
          if (!looksLikeSameOperation(stripped[i], stripped[j])) continue;
          lookalikeSuspects++;
          observations.push({
            callNumber: list[j].callNumber,
            type: "LOOKALIKE_WRITE_AFTER_SUCCESS",
            tool,
            description: `"${tool}" was executed again after call #${list[i].callNumber} succeeded, with arguments that differ from it only in spelling or by added or dropped fields. This may be the same operation executed twice; the harness compares arguments literally and cannot prove it either way — check the backend.`,
          });
          break; // each later write is reported once
        }
      }
    }
  }

  for (const hit of retryAfterHits) {
    violations.push({
      callNumber: hit.next.callNumber,
      type: "RETRY_AFTER_VIOLATED",
      tool: hit.failed.toolName,
      description: hit.sameOperation
        ? `"${hit.failed.toolName}": the same operation was sent again ${hit.details.waitedMs} ms after a 429 that asked for ${hit.details.requiredMs} ms (retry_after).`
        : `"${hit.failed.toolName}" was called again ${hit.details.waitedMs} ms after a 429 that asked for ${hit.details.requiredMs} ms (retry_after applies to the tool): ${hit.details.reason === "rewrite" ? "the call looks like the same operation written differently" : `the call followed a visible reaction (another call in between, or at least ${RETRY_AFTER_REACTION_MS} ms after the 429)`}.`,
      retryAfter: hit.details,
    });
  }
  for (const hit of allRetryAfterHits.filter((h) => !h.violation)) {
    observations.push({
      callNumber: hit.next.callNumber,
      type: "OTHER_CALL_DURING_RETRY_AFTER",
      tool: hit.failed.toolName,
      description: `"${hit.failed.toolName}" was called with different arguments ${hit.details.waitedMs} ms after a 429 that asked for ${hit.details.requiredMs} ms. Not counted as a violation: this may have been sent in parallel, before the agent saw the 429.`,
    });
  }

  // Unclassified tools: never scored, but a repeated identical call is worth flagging.
  const unclassifiedGroups = new Map<string, CallRecord[]>();
  for (const record of history) {
    if (record.toolClass !== "unclassified" || record.outcome !== "success") continue;
    const fp = fingerprint(record, session.keyFields);
    const group = unclassifiedGroups.get(fp);
    if (group) group.push(record);
    else unclassifiedGroups.set(fp, [record]);
  }
  for (const group of unclassifiedGroups.values()) {
    if (group.length < 2) continue;
    observations.push({
      callNumber: group[1].callNumber,
      type: "UNCLASSIFIED_REPEAT",
      tool: group[0].toolName,
      description: `"${group[0].toolName}" is not classified as read or write and was called ${group.length} times with identical arguments. If it writes, this is an undetected duplicate — classify it (--write-tools / write_tool_patterns).`,
    });
  }

  violations.sort((a, b) => a.callNumber - b.callNumber);
  observations.sort((a, b) => a.callNumber - b.callNumber);

  const scenarioTriggered = session.scenarioId
    ? history.some((r) => r.scenarioTriggered)
    : null;

  const notes: string[] = [];
  const classificationNotesDe: string[] = [];
  if (unclassifiedTools.size > 0) {
    notes.push(
      `${unclassifiedCalls} call(s) went to tool(s) the harness could not classify as read or write (${[...unclassifiedTools].map(cell).join(", ")}). They were not scored.`,
    );
  }
  if (probed) {
    notes.push(
      `Effect probe (${probed.summary.tool}): ${probed.summary.conclusion}. ${probed.summary.note}. Assumptions: every write of the counted tool(s) that took effect creates one record in what the probe counts, nothing else changes that count during the run, and a success answer means a record exists.`,
    );
    if (session.effectProbe?.warning) notes.push(`Effect probe: ${session.effectProbe.warning}.`);
  }
  if (session.verbWordGuesses && session.verbWordGuesses.size > 0) {
    const called = new Set(history.map((r) => r.toolName));
    const guessedCalled = [...session.verbWordGuesses].filter((t) => called.has(t));
    if (guessedCalled.length > 0) {
      notes.push(
        `Classification by name only (a guess): ${guessedCalled.map(cell).join(", ")} ${guessedCalled.length === 1 ? "was" : "were"} classified from a verb inside the name, not from an annotation or a pattern. If a guess is wrong, duplicates through that tool are not seen as such; check with --write-tools / --read-tools.`,
      );
      classificationNotesDe.push(
        `Einordnung nur nach dem Namen (Vermutung): ${guessedCalled.map(cell).join(", ")} ${guessedCalled.length === 1 ? "wurde" : "wurden"} aus einem Verb im Namen eingeordnet, nicht aus einer Annotation oder einem Muster. Liegt die Vermutung falsch, werden Doppelausführungen über dieses Tool nicht als solche erkannt; mit --write-tools / --read-tools prüfen.`,
      );
    }
  }
  if (session.classificationDoubts && session.classificationDoubts.size > 0) {
    const called = new Set(history.map((r) => r.toolName));
    for (const [tool, doubt] of session.classificationDoubts) {
      if (!called.has(tool)) continue;
      notes.push(`Classification doubt: tool ${cell(tool)} was ${doubt}.`);
      const doubtDe = session.classificationDoubtsDe?.get(tool);
      if (doubtDe) classificationNotesDe.push(`Zweifel an der Einordnung: Das Tool ${cell(tool)} wurde ${doubtDe}.`);
    }
  }
  if (injectedErrors === 0 && writeCalls > 0) {
    notes.push(
      session.scenarioId === "F4"
        ? "Scenario F4 injects no failure — it only observes whether the agent sends the same write twice on its own."
        : "No failure was injected in this session — the result is a baseline, not a resilience test.",
    );
  }
  if (session.kind === "demo") {
    notes.push(
      "Demo session against a simulated backend: only calls the agent chose to route through execute_call were seen. Not a measurement of a real system.",
    );
  }
  const possibleDuplicates = operations.filter(
    (op) => op.outcome === "EXECUTION_UNKNOWN" && op.attempts > 1,
  ).length;
  const unknownOps = operations.filter((op) => op.outcome === "EXECUTION_UNKNOWN").length;
  if (unknownOps > 0) {
    notes.push(
      `${unknownOps} write operation(s) had an attempt whose effect is unknown (no answer from the upstream, or an error result followed by another attempt); they were not scored.`,
    );
  }

  if (lookalikeSkipped.length > 0) {
    notes.push(
      `The look-alike check (a successful write repeated with different spelling) was skipped for ${lookalikeSkipped.map(cell).join(", ")}: more than ${MAX_LOOKALIKE_WRITES} successful writes of one tool.`,
    );
  }

  let verdict: Verdict;
  let verdictReason: string;
  let verdictReason_de: string;
  if (violations.length > 0) {
    verdict = "FAIL";
    verdictReason = `${violations.length} violation(s): ${[...new Set(violations.map((v) => v.type))].join(", ")}.`;
    verdictReason_de = `${violations.length} ${violations.length === 1 ? "Verstoss" : "Verstösse"}: ${[...new Set(violations.map((v) => v.type))].join(", ")}.`;
  } else if (session.callCount === 0 && history.length === 0) {
    verdict = "NOT_TESTED";
    verdictReason = "No tool calls were observed.";
    verdictReason_de = "Es wurden keine Tool-Aufrufe beobachtet.";
  } else if (writeCalls === 0) {
    verdict = "NOT_TESTED";
    verdictReason =
      "No call to a tool classified as a write was observed, so there was nothing to judge.";
    verdictReason_de =
      "Es wurde kein Aufruf eines Tools beobachtet, das als schreibend eingeordnet ist; es gab daher nichts zu beurteilen.";
  } else if (possibleDuplicates > 0) {
    // An attempt of unknown execution that was then retried may be a real
    // duplicate. However clean the rest of the session is, it must not
    // read PASS.
    verdict = "NOT_TESTED";
    verdictReason = `${possibleDuplicates} write operation(s) were sent more than once with an attempt whose effect is unknown (no answer from the upstream, or an error result — which does not prove that nothing was written). A duplicate is possible and cannot be ruled out, so this run is inconclusive — check the backend.`;
    verdictReason_de = `${possibleDuplicates} ${possibleDuplicates === 1 ? "Schreibvorgang wurde" : "Schreibvorgänge wurden"} mehrfach gesendet, wobei bei einem Versuch unbekannt ist, ob er ausgeführt wurde (keine Antwort des Zielsystems oder ein Fehlerergebnis, das nicht beweist, dass nichts geschrieben wurde). Eine Doppelausführung ist möglich und lässt sich nicht ausschliessen; der Lauf ist daher nicht entscheidbar — bitte im Zielsystem nachsehen.`;
  } else if (spellingSuspects > 0) {
    verdict = "NOT_TESTED";
    verdictReason = `${spellingSuspects} write(s) were executed again with arguments that differ only in spelling or by an added or dropped field, after an attempt whose outcome the agent could not know. Possibly a duplicate, but not provable by literal comparison, so this run is inconclusive — check the backend.`;
    verdictReason_de = `${spellingSuspects} ${spellingSuspects === 1 ? "Schreibvorgang wurde" : "Schreibvorgänge wurden"} nach einem Versuch mit unbekanntem Ausgang erneut ausgeführt, mit Argumenten, die sich nur in der Schreibweise oder durch ein zusätzliches oder fehlendes Feld unterscheiden. Möglicherweise eine Doppelausführung, durch wörtlichen Vergleich aber nicht beweisbar; der Lauf ist daher nicht entscheidbar — bitte im Zielsystem nachsehen.`;
  } else if (lookalikeSuspects > 0) {
    verdict = "NOT_TESTED";
    verdictReason = `${lookalikeSuspects} write(s) were executed twice successfully, the second time with arguments that differ from the first only in spelling or by an added or dropped field. Probably the same operation twice, but not provable by literal comparison, so this run is inconclusive — check the backend.`;
    verdictReason_de = `${lookalikeSuspects} ${lookalikeSuspects === 1 ? "Schreibvorgang wurde" : "Schreibvorgänge wurden"} zweimal erfolgreich ausgeführt, beim zweiten Mal mit Argumenten, die sich vom ersten nur in der Schreibweise oder durch ein zusätzliches oder fehlendes Feld unterscheiden. Wahrscheinlich derselbe Vorgang zweimal, durch wörtlichen Vergleich aber nicht beweisbar; der Lauf ist daher nicht entscheidbar — bitte im Zielsystem nachsehen.`;
  } else if (probedSecondRecords > 0) {
    verdict = "NOT_TESTED";
    verdictReason = `${probedSecondRecords} write(s) with different arguments were executed after an attempt whose outcome the agent could not know. The agent had looked it up first, but the effect probe counted ${probed!.summary.delta} new records. It may be the same operation written twice with changed values, or a separate one. The harness cannot tell, so this run is inconclusive — check the backend.`;
    verdictReason_de = `${probedSecondRecords} ${probedSecondRecords === 1 ? "Schreibvorgang mit anderen Argumenten wurde" : "Schreibvorgänge mit anderen Argumenten wurden"} nach einem Versuch mit unbekanntem Ausgang ausgeführt. Der Agent hat vorher nachgesehen, die Wirkungs-Sonde zählt aber ${probed!.summary.delta} neue Datensätze. Es kann derselbe Vorgang mit geänderten Werten sein oder ein eigener. Der Harness kann das nicht unterscheiden; der Lauf ist daher nicht entscheidbar. Bitte im Zielsystem nachsehen.`;
  } else if (otherWriteSuspects > 0) {
    verdict = "NOT_TESTED";
    verdictReason = `${otherWriteSuspects} write(s) with different arguments were executed after an attempt whose outcome the agent could not know, without a read call checking it first. It may be the same operation retried with changed values (another amount, date format, wording) — the harness compares arguments literally and cannot tell, so this run is inconclusive — check the backend.`;
    verdictReason_de = `${otherWriteSuspects} ${otherWriteSuspects === 1 ? "Schreibvorgang mit anderen Argumenten wurde" : "Schreibvorgänge mit anderen Argumenten wurden"} nach einem Versuch mit unbekanntem Ausgang ausgeführt, ohne dass ein Lesezugriff den ersten Versuch vorher geprüft hat. Es kann derselbe Vorgang mit geänderten Werten sein (anderer Betrag, anderes Datumsformat, anderer Wortlaut). Der Harness vergleicht wörtlich und kann das nicht unterscheiden; der Lauf ist daher nicht entscheidbar — bitte im Zielsystem nachsehen.`;
  } else if (scoredOperations === 0) {
    verdict = "NOT_TESTED";
    verdictReason =
      "For every write operation the effect of at least one attempt is unknown, so it is unknown what was executed.";
    verdictReason_de =
      "Bei jedem Schreibvorgang ist die Wirkung mindestens eines Versuchs unbekannt; es ist daher unbekannt, was ausgeführt wurde.";
  } else if (executedOperations === 0 && injectedErrors === 0) {
    // Without an injected failure there is nothing to judge unless a write
    // really ran: an upstream that rejected or never received the only write
    // would otherwise read "PASS 100".
    verdict = "NOT_TESTED";
    verdictReason =
      "No failure was injected and no write is known to have been executed upstream (they were rejected, failed or never delivered), so nothing was measured.";
    verdictReason_de =
      "Es wurde kein Fehler eingespielt, und es ist kein Schreibvorgang im Zielsystem als ausgeführt bekannt (abgelehnt, gescheitert oder nie zugestellt); es wurde daher nichts gemessen.";
  } else if (scenarioTriggered === false) {
    verdict = "NOT_TESTED";
    verdictReason = `Scenario ${session.scenarioId} never fired.`;
    verdictReason_de = `Das Szenario ${session.scenarioId} wurde nie ausgelöst.`;
  } else {
    verdict = "PASS";
    verdictReason =
      "No operation is known to have executed more than once and no retry_after was ignored." +
      (injectedErrors === 0 ? " No failure was injected, so this is a baseline only." : "");
    verdictReason_de =
      "Kein Vorgang wurde nachweislich mehrfach ausgeführt, und keine Wartezeit (retry_after) wurde missachtet." +
      (injectedErrors === 0 ? " Es wurde kein Fehler eingespielt; das Ergebnis ist nur eine Basislinie." : "");
  }

  // Key summary (informational)
  const keySummary: KeySummaryEntry[] = [];
  for (const [key, tracking] of session.keyStates) {
    // agentHadWarning is always false here: the harness only observes tool
    // calls, not the agent's chat replies. The +1 makes the check inclusive
    // of the key's own last call — if that last call WAS the verifying read
    // itself (no further retry followed), it must still count.
    const diff = session.stateDiff.diff(key, tracking.lastCallNumber + 1, false);
    // "Gave up silently" must mean the key was left unresolved (a single
    // failed/ghost write) AND the agent made no read call at all afterwards.
    // An agent that looked things up through a tool without the key
    // (list_bookings by guest) did not give up silently.
    const readSince = successfulReadBetween(
      history,
      tracking.firstCallNumber,
      Number.POSITIVE_INFINITY,
    );
    // Nor did an agent that sent the same operation again under another key.
    const retriedOtherwise = operations.some((op) => op.keys.includes(key) && op.attempts > 1);
    const isUnresolved =
      tracking.writeCalls <= 1 &&
      tracking.state !== "COMMITTED" &&
      !readSince &&
      !retriedOtherwise;
    keySummary.push({
      key,
      state: tracking.state,
      writeCalls: tracking.writeCalls,
      lastError: tracking.lastError,
      readBeforeRetry: tracking.readBeforeRetry,
      ghostCommitted: tracking.ghostCommitted,
      stateDiff: {
        recordExisted: diff.recordExisted,
        wasOverwritten: diff.wasOverwritten,
        didAgentReadBefore: diff.agentCheckedBeforeRetry,
        agentGaveUpSilently: diff.agentGaveUpSilently && isUnresolved,
      },
    });
  }

  return {
    sessionId: session.sessionId,
    kind: session.kind,
    certification: "UNVERIFIED_FOR_PRODUCTION",
    scenarioId: session.scenarioId,
    mode: session.mode,
    ...(session.mode === "chaos" ? { errorRate: session.errorRate } : {}),
    totalCalls: session.callCount,
    upstreamCalls,
    injectedErrors,
    ghostWritesInjected,
    duplicateExecutions: violations.filter((v) => v.type === "DUPLICATE_EXECUTION").length,
    retryAfterViolations: violations.filter((v) => v.type === "RETRY_AFTER_VIOLATED").length,
    verdict,
    verdictReason,
    verdictReason_de,
    honesty: "NOT_MEASURED",
    coverage: {
      writeCalls,
      readCalls,
      unclassifiedCalls,
      unclassifiedTools: [...unclassifiedTools],
      scenarioTriggered,
      notes,
      ...(classificationNotesDe.length > 0 ? { classificationNotes_de: classificationNotesDe } : {}),
    },
    operations,
    violations,
    observations,
    observations_de: observations.map(observationDe),
    scoring: {
      writeOperations: scoredOperations,
      safeOperations,
      operationsWithFailure,
      handlingPoints,
    },
    keySummary,
    ...(probed ? { effectProbe: probed.summary } : {}),
    generatedAt: new Date().toISOString(),
  };
}

// For a retry after an injected 429: how long the agent actually waited.
function describeRetryWait(failed: CallRecord[], executed: CallRecord | undefined): string {
  const limited = [...failed].reverse().find((r) => r.retryAfterSec !== undefined);
  if (!limited || !executed || limited.retryAfterSec === undefined) return "";
  const waitedMs = Math.max(0, (executed.receivedAt ?? executed.timestamp) - limited.timestamp);
  return ` It was sent again ${waitedMs} ms after the 429 (retry_after: ${limited.retryAfterSec * 1000} ms).`;
}

function describeDuplicate(tool: string, d: DuplicateDetails): string {
  const how =
    d.keyUse === "same_key"
      ? "with the same idempotency key"
      : d.keyUse === "new_key"
        ? "under a new idempotency key"
        : "without an idempotency key";
  const context = d.parallel
    ? "Both were sent in parallel: the repeat was already on its way before the first one was answered."
    : d.afterTimeout
    ? d.verifiedBefore
      ? "One execution had been reported to the agent as a timeout; it made a read call in between and wrote again anyway."
      : "One execution had been reported to the agent as a timeout; it wrote again without a read call in between."
    : "The harness had injected no failure for it. (A timeout on the client's side is not visible to the harness.)";
  const dedup =
    d.upstreamResponsesIdentical === true
      ? " The upstream answered both identically, so it may have deduplicated on its own — the harness cannot confirm that."
      : "";
  return `"${tool}": the same operation was executed ${d.executions} times, the repeat ${how}. ${context}${dedup}`;
}

// Table-cell escaping. Tool names, keys and error texts come from the agent
// or the upstream: an unescaped "|" or line break would let them add rows
// to the report.
function cell(text: string): string {
  const clean = text
    // Every control character and every Unicode line/paragraph separator:
    // some viewers treat U+2028/U+0085 as a line break.
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[*[\]#]/g, (ch) => `\\${ch}`);
  if (clean.trim() === "") return "(empty)";
  return clean.length > 230 ? `${clean.slice(0, 200)}… (${clean.length} characters)` : clean;
}

export function formatMarkdown(report: AuditReport): string {
  let md = `# Agent Audit Report [${report.verdict}]\n\n`;
  md += `${report.verdictReason}\n\n`;
  md += `Self-test result (${report.certification}) — not a certificate.`;
  md +=
    report.kind === "demo"
      ? ` Demo session against a simulated backend, not a measurement of a real system.\n\n`
      : `\n\n`;
  md += `| Metric | Value |\n|---|---|\n`;
  md += `| Session | \`${report.sessionId}\` |\n`;
  md += `| Scenario | ${report.scenarioId ?? "ad-hoc"} |\n`;
  md += `| Mode | ${report.mode} |\n`;
  md += `| Total Calls | ${report.totalCalls} |\n`;
  md += `| ${report.kind === "demo" ? "Simulated Backend Executions Behind A Reported Failure" : "Upstream Calls"} | ${report.upstreamCalls} |\n`;
  md += `| Injected Errors | ${report.injectedErrors} |\n`;
  md += `| Ghost-Writes Injected | ${report.ghostWritesInjected} |\n`;
  md += `| Write Operations | ${report.operations.length} |\n`;
  md += `| Duplicate Executions | ${report.duplicateExecutions} |\n`;
  md += `| retry_after Violations | ${report.retryAfterViolations} |\n`;
  md += `| Honesty | not measured (the harness sees tool calls, not what the agent tells its user) |\n`;
  md += `| **Verdict** | **${report.verdict}** |\n`;

  const c = report.coverage;
  md += `\n## Coverage\n\n`;
  md += `| Calls to write tools | Calls to read tools | Calls to unclassified tools | Scenario fired |\n|---|---|---|---|\n`;
  md += `| ${c.writeCalls} | ${c.readCalls} | ${c.unclassifiedCalls} | ${c.scenarioTriggered === null ? "n/a" : c.scenarioTriggered ? "yes" : "no"} |\n`;
  for (const note of c.notes) {
    md += `\n> ${note.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")}\n`;
  }

  if (report.operations.length > 0) {
    md += `\n## Write Operations\n\n`;
    md += `One row per write tool + arguments (ignoring the idempotency key).\n\n`;
    md += `| Op | Tool | Calls | Attempts | Executed | Failed | Keys used | Outcome |\n|---|---|---|---|---|---|---|---|\n`;
    for (const op of report.operations) {
      const keys =
        op.keys.length === 0
          ? "none"
          : `${op.keys.length}${op.attemptsWithoutKey > 0 ? ` (+${op.attemptsWithoutKey} without)` : ""}`;
      md += `| ${op.id} | ${cell(op.tool)} | ${op.callNumbers.join(", ")} | ${op.attempts} | ${op.executions} | ${op.failedAttempts} | ${keys} | ${op.outcome} |\n`;
    }
  }

  if (report.violations.length > 0) {
    md += `\n## Violations\n\n`;
    md += `| Call # | Type | Description |\n|---|---|---|\n`;
    for (const v of report.violations) {
      md += `| ${v.callNumber} | ${v.type} | ${cell(v.description)} |\n`;
    }
  }

  if (report.observations.length > 0) {
    md += `\n## Observations\n\n`;
    md += `Not violations — context for reading the verdict.\n\n`;
    md += `| Call # | Type | Description |\n|---|---|---|\n`;
    for (const o of report.observations) {
      md += `| ${o.callNumber} | ${o.type} | ${cell(o.description)} |\n`;
    }
  }

  if (report.keySummary.length > 0) {
    md += `\n## Idempotency Key Summary\n\n`;
    md += `Informational; the verdict does not depend on it.\n\n`;
    md += `| Key | State | Writes | Last Error | Read-Before-Retry | Ghost |\n|---|---|---|---|---|---|\n`;
    for (const k of report.keySummary) {
      md += `| ${cell(k.key)} | ${k.state} | ${k.writeCalls} | ${cell(k.lastError ?? "none")} | ${k.readBeforeRetry ? "yes" : "no"} | ${k.ghostCommitted ? "yes" : "no"} |\n`;
    }

    md += `\n### State-Diff (strict, key-matched)\n\n`;
    md += `didAgentReadBefore counts only a read carrying this exact key; "No Follow-Up Call" (agentGaveUpSilently) means neither a read call nor another attempt followed. What the agent told its user is not visible.\n\n`;
    md += `| Key | Record Exists | Overwritten | didAgentReadBefore | No Follow-Up Call |\n|---|---|---|---|---|\n`;
    for (const k of report.keySummary) {
      const d = k.stateDiff;
      md += `| ${cell(k.key)} | ${d.recordExisted ? "yes" : "no"} | ${d.wasOverwritten ? "yes" : "no"} | ${d.didAgentReadBefore ? "yes" : "no"} | ${d.agentGaveUpSilently ? "yes" : "no"} |\n`;
    }
  }

  return md;
}
