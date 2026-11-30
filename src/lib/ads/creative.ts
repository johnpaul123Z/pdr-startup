import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";

export type CreativeFormat = "square" | "landscape" | "vertical";
export const FORMAT_SIZES: Record<CreativeFormat, { w: number; h: number; label: string }> = {
  square: { w: 1080, h: 1080, label: "Square 1:1 · Feed" },
  landscape: { w: 1200, h: 628, label: "Landscape 1.91:1 · Feed" },
  vertical: { w: 1080, h: 1920, label: "Vertical 9:16 · Stories / Reels" },
};

export interface CreativeInput {
  shopName: string;
  headline: string;
  subline: string;
  cta: string;
  phone?: string | null;
  website?: string | null;
  logoDataUri?: string | null; // data:image/png;base64,...
}

let fonts: { name: string; data: Buffer; weight: 400 | 800; style: "normal" }[] | null = null;
function loadFonts() {
  if (!fonts) {
    const dir = join(process.cwd(), "assets", "fonts");
    fonts = [
      { name: "Inter", data: readFileSync(join(dir, "inter-latin-400-normal.woff")), weight: 400, style: "normal" },
      { name: "Inter", data: readFileSync(join(dir, "inter-latin-800-normal.woff")), weight: 800, style: "normal" },
    ];
  }
  return fonts;
}

type Style = Record<string, string | number>;
// satori accepts plain element objects (no JSX required).
const h = (type: string, style: Style, ...children: unknown[]) => ({
  type,
  props: { style: { display: "flex", ...style }, children: children.flat().filter((c) => c != null && c !== false) },
});
const text = (style: Style, s: string) => ({ type: "div", props: { style: { display: "flex", ...style }, children: s } });

function layout(f: CreativeFormat, c: CreativeInput) {
  const { w, h: ht } = FORMAT_SIZES[f];
  const vertical = f === "vertical";
  const wide = f === "landscape";
  // Stories/Reels keep ~14% top and ~20% bottom free of text (platform UI overlays those areas).
  const padTop = vertical ? 270 : wide ? 44 : 70;
  const padBottom = vertical ? 380 : wide ? 44 : 70;
  const padX = wide ? 60 : 80;
  const scale = wide ? 0.62 : 1;
  const title = (vertical ? 108 : 92) * scale;

  const contact = [c.phone, c.website?.replace(/^https?:\/\//, "").replace(/\/$/, "")].filter(Boolean).join("   ·   ");

  return h(
    "div",
    {
      width: w, height: ht, boxSizing: "border-box", flexDirection: "column", justifyContent: "space-between",
      padding: `${padTop}px ${padX}px ${padBottom}px ${padX}px`,
      backgroundImage: "linear-gradient(160deg, #0b1b3a 0%, #123a7a 55%, #1d6fd1 100%)",
      color: "#ffffff", fontFamily: "Inter",
    },
    // Header: logo + shop name
    h(
      "div",
      { alignItems: "center" },
      c.logoDataUri
        ? { type: "img", props: { src: c.logoDataUri, width: 96 * (wide ? 0.7 : 1), height: 96 * (wide ? 0.7 : 1), style: { objectFit: "contain", borderRadius: 16, background: "#fff", marginRight: 24 } } }
        : null,
      text({ fontSize: 40 * (wide ? 0.7 : 1), fontWeight: 800 }, c.shopName),
    ),
    // Body
    h(
      "div",
      { flexDirection: "column" },
      text({ fontSize: 28 * (wide ? 0.75 : 1), fontWeight: 800, color: "#7cc4ff", letterSpacing: 2, textTransform: "uppercase", marginBottom: 20 }, "Paintless Dent Repair"),
      text({ fontSize: title, fontWeight: 800, lineHeight: 1.05, marginBottom: 28 }, c.headline),
      text({ fontSize: 38 * (wide ? 0.7 : 1), fontWeight: 400, color: "#cfe3ff", lineHeight: 1.3 }, c.subline),
    ),
    // Footer: CTA + contact
    h(
      "div",
      { flexDirection: "column" },
      h(
        "div",
        { alignSelf: "flex-start", background: "#ffb703", color: "#0b1b3a", padding: `${22 * (wide ? 0.6 : 1)}px ${48 * (wide ? 0.7 : 1)}px`, borderRadius: 999, marginBottom: 24 },
        text({ fontSize: 40 * (wide ? 0.7 : 1), fontWeight: 800 }, c.cta),
      ),
      contact ? text({ fontSize: 32 * (wide ? 0.75 : 1), fontWeight: 400, color: "#cfe3ff" }, contact) : null,
    ),
  );
}

/** Render a creative to PNG. Deterministic: same input -> same image. */
export async function renderCreative(format: CreativeFormat, input: CreativeInput): Promise<Buffer> {
  const { w, h: ht } = FORMAT_SIZES[format];
  const svg = await satori(layout(format, input) as never, { width: w, height: ht, fonts: loadFonts() });
  return Buffer.from(new Resvg(svg, { fitTo: { mode: "width", value: w } }).render().asPng());
}

export const ALL_FORMATS: CreativeFormat[] = ["square", "landscape", "vertical"];
