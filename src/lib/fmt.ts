export const money = (cents: number | null | undefined) =>
  cents == null ? "—" : (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
export const num = (n: number | null | undefined) => (n == null ? "—" : n.toLocaleString("en-US"));
export const pct = (x: number | null | undefined) => (x == null ? "—" : (x * 100).toFixed(2) + "%");
export const miles = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? "—" : n.toFixed(1) + " mi");
export const hail = (n: number | null | undefined) => (n == null ? "—" : `${Number(n).toFixed(2).replace(/\.?0+$/, "")}"`);

export function when(d: Date | string | null | undefined): string {
  if (!d) return "—";
  return new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

export function ago(d: Date | string | null | undefined): string {
  if (!d) return "never";
  const s = Math.max(0, (Date.now() - new Date(d).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export const STATUS_LABEL: Record<string, string> = {
  draft: "Draft", pending_approval: "Awaiting approval", approved: "Approved", publishing: "Publishing", in_review: "In Meta review",
  active: "Active", paused: "Paused", completed: "Completed", failed: "Failed", cancelled: "Cancelled",
  new: "New", launching: "Launching", launched: "Launched", dismissed: "Dismissed", skipped: "Skipped",
};
