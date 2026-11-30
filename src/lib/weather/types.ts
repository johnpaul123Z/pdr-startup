export type Classification = "confirmed" | "radar_indicated";

/** Provider-neutral hail report, ready to be upserted. */
export interface NormalizedReport {
  dedupeKey: string;
  source: "spc" | "nws_warning";
  classification: Classification;
  sizeIn: number;
  lat: number;
  lon: number;
  city: string | null;
  state: string | null;
  county: string | null;
  occurredAt: Date;
  impactRadiusMi: number;
  polygon: string | null; // GeoJSON geometry (NWS warning polygon)
  externalId: string | null;
  comments: string | null;
  expiresAt: Date | null;
}

/**
 * Point reports describe where hail was observed, not the size of the swath. Impact radius is an
 * ESTIMATE (documented heuristic) that grows with stone size; it is always shown as "estimated".
 */
export function estimateImpactRadiusMi(sizeIn: number): number {
  if (sizeIn < 0.75) return 1.5;
  if (sizeIn < 1) return 2;
  if (sizeIn < 1.5) return 3;
  if (sizeIn < 2) return 4;
  if (sizeIn < 2.75) return 5;
  return 6;
}

/** Common-object size names (NWS convention) for display. */
export function hailSizeLabel(sizeIn: number): string {
  const table: [number, string][] = [
    [0.25, "pea"], [0.5, "marble"], [0.75, "penny"], [0.88, "nickel"], [1, "quarter"], [1.25, "half dollar"],
    [1.5, "ping pong ball"], [1.75, "golf ball"], [2, "hen egg"], [2.5, "tennis ball"], [2.75, "baseball"],
    [3, "tea cup"], [4, "grapefruit"], [4.5, "softball"],
  ];
  let label = table[0][1];
  for (const [s, l] of table) if (sizeIn >= s - 0.01) label = l;
  return label;
}
