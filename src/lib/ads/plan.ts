import type { Placements } from "../shops";

export type Platform = "facebook" | "instagram";
export type PlacementGroup = "feed" | "stories";

export interface AdSetPlan {
  platform: Platform;
  group: PlacementGroup;
  budget_cents: number;
  /** Meta publisher_platforms / position keys used in targeting. */
  publisher_platforms: Platform[];
  facebook_positions?: string[];
  instagram_positions?: string[];
}

const GROUP_WEIGHT: Record<PlacementGroup, number> = { feed: 0.7, stories: 0.3 };

/**
 * One ad set per (platform × placement group). Feed placements use square/landscape creatives,
 * Stories/Reels placements use vertical creatives, so a creative is never forced into a
 * placement it doesn't fit. Platform budget is split by `facebook_pct`; within a platform by group weight.
 */
export function buildAdSetPlans(opts: {
  lifetimeCents: number;
  facebookEnabled: boolean;
  instagramEnabled: boolean;
  facebookPct: number;
  placements: Placements;
}): AdSetPlan[] {
  const { placements: p } = opts;
  const fbGroups: { group: PlacementGroup; positions: string[] }[] = [];
  if (opts.facebookEnabled && p.fb_feed) fbGroups.push({ group: "feed", positions: ["feed"] });
  if (opts.facebookEnabled && p.fb_story) fbGroups.push({ group: "stories", positions: ["story"] });
  const igGroups: { group: PlacementGroup; positions: string[] }[] = [];
  if (opts.instagramEnabled && p.ig_feed) igGroups.push({ group: "feed", positions: ["stream"] });
  const igStory: string[] = [];
  if (opts.instagramEnabled && p.ig_story) igStory.push("story");
  if (opts.instagramEnabled && p.ig_reels) igStory.push("reels");
  if (igStory.length) igGroups.push({ group: "stories", positions: igStory });

  const hasFb = fbGroups.length > 0;
  const hasIg = igGroups.length > 0;
  if (!hasFb && !hasIg) return [];
  const fbShare = hasFb && hasIg ? opts.facebookPct / 100 : hasFb ? 1 : 0;
  const fbTotal = Math.round(opts.lifetimeCents * fbShare);
  const igTotal = opts.lifetimeCents - fbTotal;

  const out: AdSetPlan[] = [];
  const emit = (platform: Platform, total: number, groups: typeof fbGroups) => {
    const wSum = groups.reduce((a, g) => a + GROUP_WEIGHT[g.group], 0);
    let allocated = 0;
    groups.forEach((g, i) => {
      const cents = i === groups.length - 1 ? total - allocated : Math.round((total * GROUP_WEIGHT[g.group]) / wSum);
      allocated += cents;
      out.push({
        platform,
        group: g.group,
        budget_cents: cents,
        publisher_platforms: [platform],
        ...(platform === "facebook" ? { facebook_positions: g.positions } : { instagram_positions: g.positions }),
      });
    });
  };
  if (hasFb) emit("facebook", fbTotal, fbGroups);
  if (hasIg) emit("instagram", igTotal, igGroups);
  return out.filter((a) => a.budget_cents > 0);
}
