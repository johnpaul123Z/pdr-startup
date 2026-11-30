export type CtaType = "GET_QUOTE" | "LEARN_MORE" | "CONTACT_US" | "SIGN_UP";
export const CTA_LABELS: Record<CtaType, string> = {
  GET_QUOTE: "Get quote",
  LEARN_MORE: "Learn more",
  CONTACT_US: "Contact us",
  SIGN_UP: "Sign up",
};

export interface CampaignCopy {
  captions: string[]; // exactly 4 primary-text variants
  headline: string;
  description: string;
  cta: CtaType;
  /** Short line printed on the image creatives. */
  imageHeadline: string;
  imageSubline: string;
}

export interface CopyContext {
  shopName: string;
  area: string | null; // city/region name, if known
  stormDate: Date | null;
  confirmed: boolean; // true = hail was actually reported; false = radar-indicated only
}

const fmtDate = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/**
 * Four caption variants focused on hail-damage inspection / paintless dent repair.
 * Statements are limited to facts we hold: hail is only described as "reported" when a ground
 * report exists; otherwise wording stays generic. No guarantees, price claims, urgency or insurance promises.
 */
export function generateCopy(ctx: CopyContext): CampaignCopy {
  const shop = ctx.shopName;
  const area = ctx.area || "your area";
  const stormLine =
    ctx.confirmed && ctx.stormDate
      ? `Hail was reported near ${area} on ${fmtDate(ctx.stormDate)}. ${shop} offers paintless dent repair. Request a hail damage inspection and we'll follow up.`
      : `Severe storms with hail potential moved through ${area}. Hail can leave dents that are easy to miss. Request an inspection from ${shop}.`;
  return {
    captions: [
      `Did hail hit your vehicle? Get a professional hail damage inspection from our local team at ${shop}.`,
      `Recent hail in ${area}? We specialize in paintless dent repair. Schedule your inspection with ${shop} today.`,
      `Don't let hail damage affect your vehicle's value. Book your hail damage inspection with ${shop}.`,
      stormLine,
    ],
    headline: "Hail damage inspection",
    description: `Paintless dent repair by ${shop}`,
    cta: "GET_QUOTE",
    imageHeadline: "Hail damage on your vehicle?",
    imageSubline: ctx.confirmed ? `Hail reported near ${area}` : `Storms with hail near ${area}`,
  };
}

const FORBIDDEN: [RegExp, string][] = [
  [/guarant/i, "guarantees"],
  [/\bfree\b/i, "\"free\" offers (not verifiable)"],
  [/act now|last chance|limited time|hurry|today only|don't wait|dont wait/i, "false-urgency wording"],
  [/insurance\s+(will|covers?|pays?|approved)/i, "insurance promises"],
  [/(no|zero|\$0)\s+deductible|we (pay|cover|waive)[^.]*deductible/i, "deductible promises"],
  [/100\s*%/i, "absolute percentage claims"],
  [/best (price|in)|cheapest|lowest price/i, "unsupported superlatives"],
];

/** Returns a list of problems; empty = acceptable. */
export function validateCopy(c: Pick<CampaignCopy, "captions" | "headline" | "description">): string[] {
  const problems: string[] = [];
  if (c.captions.length !== 4) problems.push("Exactly four caption variants are required.");
  c.captions.forEach((t, i) => {
    if (!t.trim()) problems.push(`Caption ${i + 1} is empty.`);
    if (t.length > 500) problems.push(`Caption ${i + 1} is longer than 500 characters.`);
  });
  if (!c.headline.trim() || c.headline.length > 40) problems.push("Headline must be 1–40 characters.");
  if (c.description.length > 90) problems.push("Description must be 90 characters or fewer.");
  const all = [...c.captions, c.headline, c.description].join("\n");
  for (const [re, label] of FORBIDDEN) if (re.test(all)) problems.push(`Copy contains ${label}, which isn't allowed.`);
  return problems;
}
