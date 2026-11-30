import type { Queryable } from "../db";
import type { ShopSettings } from "../shops";

export const LIVE_STATUSES = ["publishing", "in_review", "active"] as const;
/** Statuses that hold budget (reserve their lifetime budget even if not yet spent). */
export const RESERVING_STATUSES = ["approved", "publishing", "in_review", "active", "paused"] as const;
export const MIN_CENTS_PER_ADSET_PER_DAY = 100; // $1/day/ad set: below this Meta rejects or never delivers

export interface BudgetCampaign {
  id: string;
  status: string;
  lifetime_budget_cents: number;
  daily_equiv_cents: number;
  spend_cents: number;
  reference_at: Date | string; // published_at, falling back to created_at
}

export interface BudgetCheck {
  ok: boolean;
  reasons: string[];
  usage: { activeCount: number; dailyCommittedCents: number; monthReservedCents: number };
}

export const monthKey = (d: Date | string) => {
  const x = new Date(d);
  return `${x.getUTCFullYear()}-${x.getUTCMonth()}`;
};

/**
 * What a campaign counts against the monthly cap: real spend once it can no longer spend,
 * otherwise the larger of spend-so-far and its full lifetime budget (worst case).
 */
export function reservedCents(c: BudgetCampaign): number {
  if (["completed", "cancelled", "failed"].includes(c.status)) return c.spend_cents;
  if ((RESERVING_STATUSES as readonly string[]).includes(c.status)) return Math.max(c.spend_cents, c.lifetime_budget_cents);
  return 0; // draft / pending_approval hold nothing until approved
}

/**
 * Pure budget gate. Never allows a launch that could push the shop past:
 *  - max concurrent live campaigns
 *  - daily budget (sum of daily-equivalents of live campaigns + this one)
 *  - monthly budget (worst-case reserved spend of this month's campaigns + this one)
 *  - per-storm budget (this campaign's lifetime budget)
 */
export function checkBudget(
  s: Pick<ShopSettings, "daily_budget_cents" | "per_storm_budget_cents" | "monthly_budget_cents" | "max_active_campaigns">,
  existing: BudgetCampaign[],
  proposed: { lifetime_budget_cents: number; daily_equiv_cents: number; adSetCount: number; durationDays: number },
  now = new Date(),
): BudgetCheck {
  const reasons: string[] = [];
  const live = existing.filter((c) => (LIVE_STATUSES as readonly string[]).includes(c.status) || c.status === "paused");
  const liveRunning = existing.filter((c) => (LIVE_STATUSES as readonly string[]).includes(c.status));
  const dailyCommitted = liveRunning.reduce((a, c) => a + c.daily_equiv_cents, 0);
  const thisMonth = monthKey(now);
  const monthReserved = existing.filter((c) => monthKey(c.reference_at) === thisMonth).reduce((a, c) => a + reservedCents(c), 0);

  if (proposed.lifetime_budget_cents <= 0) reasons.push("Campaign budget must be greater than $0.");
  if (proposed.lifetime_budget_cents > s.per_storm_budget_cents)
    reasons.push(`Campaign budget exceeds the per-storm limit of $${(s.per_storm_budget_cents / 100).toFixed(2)}.`);
  if (liveRunning.length >= s.max_active_campaigns)
    reasons.push(`Already at the maximum of ${s.max_active_campaigns} active campaign(s).`);
  if (dailyCommitted + proposed.daily_equiv_cents > s.daily_budget_cents + 1)
    reasons.push(
      `Daily budget limit reached: $${((dailyCommitted + proposed.daily_equiv_cents) / 100).toFixed(2)}/day would exceed $${(s.daily_budget_cents / 100).toFixed(2)}/day.`,
    );
  if (monthReserved + proposed.lifetime_budget_cents > s.monthly_budget_cents)
    reasons.push(
      `Monthly budget limit reached: $${((monthReserved + proposed.lifetime_budget_cents) / 100).toFixed(2)} would exceed $${(s.monthly_budget_cents / 100).toFixed(2)}.`,
    );
  if (proposed.adSetCount > 0 && proposed.lifetime_budget_cents / proposed.durationDays / proposed.adSetCount < MIN_CENTS_PER_ADSET_PER_DAY)
    reasons.push(`Budget is too small to split across ${proposed.adSetCount} ad set(s) for ${proposed.durationDays} day(s) (minimum $1/day per ad set). Reduce placements/platforms or raise the budget.`);
  void live;
  return {
    ok: reasons.length === 0,
    reasons,
    usage: { activeCount: liveRunning.length, dailyCommittedCents: dailyCommitted, monthReservedCents: monthReserved },
  };
}

/** Lifetime budget is the hard cap we hand to Meta: min(per-storm limit, daily budget × days). */
export function planBudget(s: Pick<ShopSettings, "daily_budget_cents" | "per_storm_budget_cents">, durationDays: number, dailyShareCents?: number) {
  const dailyBase = Math.min(s.daily_budget_cents, dailyShareCents ?? s.daily_budget_cents);
  const lifetime = Math.max(0, Math.min(s.per_storm_budget_cents, dailyBase * durationDays));
  return { lifetime_budget_cents: lifetime, daily_equiv_cents: Math.round(lifetime / durationDays) };
}

export async function loadBudgetCampaigns(q: Queryable, shopId: string): Promise<BudgetCampaign[]> {
  return q.query<BudgetCampaign>(
    `SELECT c.id, c.status, c.lifetime_budget_cents, c.daily_equiv_cents,
            COALESCE((SELECT sum(spend_cents) FROM campaign_insights i WHERE i.campaign_id = c.id), 0)::int AS spend_cents,
            COALESCE(c.published_at, c.created_at) AS reference_at
     FROM campaigns c WHERE c.shop_id = $1`,
    [shopId],
  );
}
