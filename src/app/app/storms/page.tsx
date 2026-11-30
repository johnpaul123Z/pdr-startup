import StormMap from "@/components/StormMap";
import { requireSession } from "@/lib/auth";

export default async function Storms() {
  const { shop } = await requireSession();
  return (
    <>
      <div className="pagehead"><div><h1>Storm map</h1>
        <div className="muted">Real hail reports from NOAA&apos;s Storm Prediction Center and National Weather Service. Solid markers are ground-confirmed reports; faded markers are radar-indicated warnings.</div></div></div>
      <StormMap initialCenter={shop.lat != null && shop.lon != null ? { lat: shop.lat, lon: shop.lon } : null} />
    </>
  );
}
