/**
 * Daily prep (Phase 4, item 2): one entry per local day, in the order of the BTC Prep template. Each section is a
 * free-text bullet list stored as plain text, one point per line. No DB imports: shared by the schema, server and page.
 */

export const PREP_STATUSES = ["not_started", "in_progress", "done"] as const;
export type PrepStatus = (typeof PREP_STATUSES)[number];
export const PREP_STATUS_LABEL: Record<PrepStatus, string> = {
  not_started: "Not started",
  in_progress: "In progress",
  done: "Done",
};

export const PREP_SECTIONS = [
  { key: "htfVwap", label: "HTF VWAP", group: "BTC" },
  { key: "mtfVwap", label: "MTF VWAP", group: "BTC" },
  { key: "htfRange", label: "HTF Range Levels", group: "BTC" },
  { key: "flow", label: "Flow", group: "BTC" },
  { key: "aTierSetups", label: "A Tier Setups", group: "BTC" },
  { key: "alts", label: "Alts / TradFi Spaghetti", group: null },
  { key: "onChain", label: "On Chain", group: null },
] as const;
export type PrepSectionKey = (typeof PREP_SECTIONS)[number]["key"];
export const PREP_KEYS = PREP_SECTIONS.map((s) => s.key) as PrepSectionKey[];
export const ALERTS_LABEL = "Set Alerts + Journal if you haven't yet";
export const MAX_SECTION_CHARS = 10_000;

/** One A Tier Setup as a row. The older free-text section (aTierSetups) stays as typed beside these. */
export type SetupRow = { id: string; level: string; direction: "long" | "short" | null; notes: string };
export const MAX_SETUPS = 30;
export const MAX_LEVEL_CHARS = 120;
export const MAX_SETUP_NOTES_CHARS = 2_000;

export const isBlankSetup = (r: Pick<SetupRow, "level" | "direction" | "notes">) =>
  !r.level.trim() && !r.direction && !r.notes.trim();

/** "98k reclaim, long"; without a level, its first note or just the direction. */
export function setupLabel(r: Pick<SetupRow, "level" | "direction" | "notes">): string {
  const head = r.level.trim() || (bullets(r.notes)[0] ?? "").slice(0, MAX_LEVEL_CHARS);
  if (!head) return r.direction === "long" ? "Long" : r.direction === "short" ? "Short" : "";
  return r.direction ? `${head}, ${r.direction}` : head;
}

/** A day's setups to pick from on a trade: the rows, then the lines of the older text (no id). */
export type SetupOption = { id: string | null; label: string };
export const setupOptions = (rows: SetupRow[], text: string | null | undefined): SetupOption[] => [
  ...rows.filter((r) => !isBlankSetup(r)).map((r) => ({ id: r.id, label: setupLabel(r) })),
  ...bullets(text).map((label) => ({ id: null, label })),
];

export type PrepContent = Record<PrepSectionKey, string> & { alertsDone: boolean; setups: SetupRow[] };
export type PrepDraft = PrepContent & { status: PrepStatus };

export const emptyPrep = (): PrepDraft => ({
  ...(Object.fromEntries(PREP_KEYS.map((k) => [k, ""])) as Record<PrepSectionKey, string>),
  alertsDone: false,
  setups: [],
  status: "not_started",
});

/** Has anything been written or ticked? */
export const hasContent = (p: PrepContent) =>
  p.alertsDone || PREP_KEYS.some((k) => p[k].trim() !== "") || p.setups.some((r) => !isBlankSetup(r));

/** The bullets of one section: non-blank lines, leading "-", "*" or "•" dropped. */
export const bullets = (text: string | null | undefined) =>
  (text ?? "")
    .split("\n")
    .map((l) => l.replace(/^\s*[-*•]\s?/, "").trim())
    .filter(Boolean);

/** Start a day from an earlier entry: its sections and setups (as new rows, so the earlier day keeps its own), with the
 *  alerts tick cleared and status back to in progress. Setups already written as text on the day (`keepText`) stay: they
 *  only ever change when you edit that box. */
export function copyFrom(prev: PrepContent, newId: () => string, keepText = ""): PrepDraft {
  return {
    ...(Object.fromEntries(PREP_KEYS.map((k) => [k, prev[k]])) as Record<PrepSectionKey, string>),
    ...(keepText.trim() ? { aTierSetups: keepText } : {}),
    setups: prev.setups.filter((r) => !isBlankSetup(r)).map((r) => ({ ...r, id: newId() })),
    alertsDone: false,
    status: "in_progress",
  };
}

/** "YYYY-MM-DD" ± n days (calendar arithmetic, no time zone involved). */
export function shiftDate(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isDate(s: unknown): s is string {
  if (typeof s !== "string" || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
