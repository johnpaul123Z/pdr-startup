import type { ReactNode } from "react";
import { STATUS_LABEL } from "@/lib/fmt";

export type SP = Promise<Record<string, string | string[] | undefined>>;
export const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export async function Flash({ sp }: { sp: SP }) {
  const p = await sp;
  const ok = first(p.ok);
  const err = first(p.err);
  return (
    <>
      {ok && <div className="flash ok">{ok}</div>}
      {err && <div className="flash err">{err}</div>}
    </>
  );
}

export function Badge({ tone, children }: { tone?: "ok" | "warn" | "bad" | "info"; children: ReactNode }) {
  return <span className={`badge ${tone ?? ""}`}>{children}</span>;
}

const TONE: Record<string, "ok" | "warn" | "bad" | "info" | undefined> = {
  active: "ok", completed: "info", launched: "ok", failed: "bad", cancelled: undefined, paused: "warn", pending_approval: "warn",
  in_review: "info", publishing: "info", approved: "info", new: "warn", launching: "info", dismissed: undefined, skipped: undefined, draft: undefined,
};
export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={TONE[status]}>{STATUS_LABEL[status] ?? status}</Badge>;
}

export function ClassBadge({ c }: { c: string }) {
  return c === "confirmed" ? <Badge tone="ok">Confirmed report</Badge> : <Badge tone="info">Radar-indicated</Badge>;
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="card stat">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {sub && <div className="sub">{sub}</div>}
    </div>
  );
}
