// Known changes ("annotations") and known "before" numbers ("baselines") drawn on the trend charts,
// so a fix shows up as a drop right where it landed. They are per-deployment DATA, not code: the
// deploy's fleet config (scripts/build-lambda.mjs, `timingNotes`) packages them as timing-notes.json
// and the AWS entry point loads them at cold start with setTimingNotes(). With none, the charts
// simply carry no notes. No imports.

export interface Annotation {
  date: string; // YYYY-MM-DD (UTC)
  label: string;
  /** Show only on series of this pool (exact). Omit for fleet-wide. */
  pool?: string;
  /** Show only on series whose job or step name contains this text (case-insensitive). */
  text?: string;
}

export interface Baseline {
  kind: "job" | "step";
  repo: string;
  /** Job name equals (kind job) or step name contains (kind step), case-insensitive. */
  name: string;
  seconds: number;
  label: string;
}

export interface TimingNotes {
  annotations: Annotation[];
  baselines: Baseline[];
}

let notes: TimingNotes = { annotations: [], baselines: [] };

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/**
 * Validates untrusted JSON (the packaged timing-notes.json) and returns it as TimingNotes. Throws
 * naming the first bad entry, so a broken deploy config fails at cold start instead of drawing
 * nonsense.
 */
export function parseTimingNotes(raw: unknown): TimingNotes {
  if (raw === undefined || raw === null) return { annotations: [], baselines: [] };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("timing notes: expected an object");
  const { annotations = [], baselines = [] } = raw as Record<string, unknown>;
  if (!Array.isArray(annotations) || !Array.isArray(baselines)) throw new Error("timing notes: annotations and baselines must be arrays");
  annotations.forEach((a: Record<string, unknown>, i) => {
    if (!a || !isStr(a.label) || !isStr(a.date) || !/^\d{4}-\d{2}-\d{2}$/.test(a.date as string)) {
      throw new Error(`timing notes: annotations[${i}] needs date (YYYY-MM-DD) and label`);
    }
    if (a.pool !== undefined && !isStr(a.pool)) throw new Error(`timing notes: annotations[${i}].pool must be a string`);
    if (a.text !== undefined && !isStr(a.text)) throw new Error(`timing notes: annotations[${i}].text must be a string`);
  });
  baselines.forEach((b: Record<string, unknown>, i) => {
    if (!b || (b.kind !== "job" && b.kind !== "step") || !isStr(b.repo) || !isStr(b.name) || !isStr(b.label) || typeof b.seconds !== "number" || !(b.seconds >= 0)) {
      throw new Error(`timing notes: baselines[${i}] needs kind (job|step), repo, name, seconds and label`);
    }
  });
  return { annotations: annotations as Annotation[], baselines: baselines as Baseline[] };
}

export function setTimingNotes(value: TimingNotes) {
  notes = value;
}

export function timingAnnotations(): Annotation[] {
  return notes.annotations;
}

/** Key layout: [repo, workflow, job, pool] for jobs, [repo, workflow, job, pool, step] for steps. */
export function baselineFor(kind: "job" | "step", key: readonly string[]): Baseline | undefined {
  const [repo = "", , job = "", , step = ""] = key;
  return notes.baselines.find((b) => {
    if (b.kind !== kind || b.repo.toLowerCase() !== repo.toLowerCase()) return false;
    return kind === "job"
      ? job.toLowerCase() === b.name.toLowerCase()
      : step.toLowerCase().includes(b.name.toLowerCase()) && job.length > 0;
  });
}

export function annotationsFor(kind: "job" | "step" | "pool", key: readonly string[]): Annotation[] {
  const pool = kind === "pool" ? (key[0] ?? "") : (key[3] ?? "");
  const hay = (kind === "pool" ? "" : kind === "job" ? (key[2] ?? "") : `${key[2] ?? ""} ${key[4] ?? ""}`).toLowerCase();
  return notes.annotations.filter((a) => {
    if (a.pool && a.pool !== pool) return false;
    if (a.text && !hay.includes(a.text.toLowerCase())) return false;
    return true;
  });
}
