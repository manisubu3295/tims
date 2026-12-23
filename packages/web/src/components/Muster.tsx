import { Link } from "react-router";

export type MarkKind = "present" | "late" | "absent" | "leave" | "off" | "problem" | "waiting";
export interface MusterPart { kind: MarkKind; n: number }

/** Shares out the marks: one per person up to `most`, then in proportion, never hiding a group that has someone in it. */
export function marksFor(parts: MusterPart[], most = 160): MusterPart[] {
  const used = parts.filter((p) => p.n > 0), total = used.reduce((s, p) => s + p.n, 0);
  if (total <= most) return used;
  const out = used.map((p) => ({ kind: p.kind, n: Math.max(1, Math.floor((p.n * most) / total)) }));
  const big = out.reduce((a, b) => (b.n > a.n ? b : a));
  big.n += most - out.reduce((s, p) => s + p.n, 0);
  return out;
}

export function dayParts(c: Partial<Record<string, number>>): MusterPart[] {
  const n = (k: string) => c[k] ?? 0, here = n("present") + n("half_day"), late = Math.min(n("late"), here);
  return [{ kind: "present", n: here - late }, { kind: "late", n: late }, { kind: "problem", n: n("exception") }, { kind: "leave", n: n("leave") },
    { kind: "absent", n: n("absent") }, { kind: "off", n: n("weekly_off") + n("holiday") }, { kind: "waiting", n: n("waiting") }];
}

/** The day's roll call: one upright mark per person. The same numbers are always given as text beside it, so screen readers skip it. */
export function Muster({ parts }: { parts: MusterPart[] }) {
  const marks = marksFor(parts);
  if (!marks.length) return null;
  return <div className="muster" aria-hidden="true">{marks.flatMap((p) => Array.from({ length: p.n }, (_, i) => <i key={p.kind + i} className={`tick k-${p.kind}`} />))}</div>;
}

/** A figure with the mark it stands for. */
export function Figure({ kind, label, value, to }: { kind: MarkKind; label: string; value: string; to?: string }) {
  return <div><dt><i className={`tick k-${kind}`} aria-hidden="true" />{label}</dt><dd>{to ? <Link to={to}>{value}</Link> : value}</dd></div>;
}
