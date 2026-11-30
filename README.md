# Stormroute — hail detection & advertising for PDR shops

Stormroute watches real hail data, works out which ZIP codes were hit, matches that to each Paintless Dent
Repair (PDR) shop's territory, drafts Facebook/Instagram lead-ad campaigns, and — only when a shop has
explicitly allowed it — launches them through the Meta Marketing API, then collects the leads.

```
DETECT HAIL → MAP IMPACT → FIND ZIPs → MATCH SHOPS → GENERATE ADS → APPROVE / AUTO-LAUNCH (Meta) → VERIFY → COLLECT LEADS
```

There is no mock storm data, no simulated campaign and no placeholder button in the application code.
Where something needs credentials or an external service that isn't available, the app says so
(see **Honest limitations**). Test data exists only under `tests/` and `scripts/seed-demo.ts`, and is labelled.

## Quick start (local)

```bash
npm install
cp .env.example .env.local      # optional for local use; every value has a dev default
npm run dev                     # http://localhost:3000  (embedded database in ./.data/pglite)
```

On first start the worker bootstraps itself: it imports the ZIP dataset (≈41k US ZIP codes, GeoNames + Census gazetteer;
about a minute), backfills the last 30 days of SPC history (`STORMROUTE_BACKFILL_DAYS`), and begins polling the live feeds.
To run the ZIP import by hand:

```bash
npm run import:zips
```

Then sign up at `/signup`. The shop address is verified with the US Census geocoder and becomes the center of
the shop's territory. Review **Settings & automation**, connect Meta on **Integrations**, and watch **Storm map**.

Useful commands: `npm test` (vitest), `npm run typecheck`, `npm run build`, `npm run worker` (stand-alone worker,
needs `DATABASE_URL`), `npm run tick` (run one scheduler pass), `npx tsx scripts/render-sample.ts` (preview ad creatives).

## Data sources (all real)

| Purpose | Source | Notes |
|---|---|---|
| Confirmed hail | NOAA SPC storm reports (`today_hail.csv`, `yesterday_hail.csv`, archive `YYMMDD_rpts_hail.csv`) | Ground reports. Convective day = 12Z→12Z; sizes are hundredths of an inch. |
| Radar-indicated hail | NWS `api.weather.gov` Severe Thunderstorm Warnings with `maxHailSize` / `hailThreat` | Uses the warning's real polygon. Used for campaigns only if the shop enables it. Always labelled radar-indicated. |
| ZIP centroids / names | GeoNames `US.zip` (CC-BY) | |
| ZIP areas | Census 2023 gazetteer (ZCTA land area) | ZIPs with no ZCTA (PO-box/organization ZIPs) have no geography and are never targeted. |
| ZIP boundaries | Census TIGERweb ZCTA polygons | Cached. If unavailable, an equal-area circle is used and **labelled** `centroid_area_approx`. |
| Population / housing units | Census 2020 DHC | Loaded when the API is reachable; shown as "unavailable" otherwise. Never estimated. |
| Address geocoding | US Census one-line geocoder | |

Hail reports are clustered into **storm events** (25 mi / ±4 h), de-duplicated by stable keys, and stored
permanently (history). The *impact radius* drawn around a point report is a documented heuristic by hail size
(1.5–6 mi) and is shown as an estimate, not a measurement. Storms older than 48 h are historical: searchable,
never advertised.

Provider freshness, last success/error and consecutive failures are tracked in `provider_status` and shown on
**Integrations** and `/api/health`.

## Architecture

* **Next.js 16** (App Router, server actions) + TypeScript. UI is server-rendered; the map is Leaflet.
* **Postgres** via `DATABASE_URL` (Neon/Supabase/RDS…). With no `DATABASE_URL` it uses embedded PGlite for local development.
  Migrations (`src/lib/db/schema.ts`) run automatically under an advisory lock.
* **Jobs** live in the database: unique `dedupe_key`s, `FOR UPDATE SKIP LOCKED` claiming, lock expiry (a crashed worker's job is
  re-claimed), exponential backoff with jitter, `dead` state with a notification. Scheduled work uses window-based dedupe keys, so
  concurrent schedulers can't double-enqueue. Three ways to run the worker: in-process (default for local), `npm run worker`,
  or an external scheduler calling `GET /api/cron/tick` with `Authorization: Bearer $CRON_SECRET`
  (`.github/workflows/tick.yml` does this every 5 minutes).
* **Tenancy**: every table carries `shop_id`; the tenant is derived only from the server-side session, never from client input; all
  queries are scoped by it (see `tests/meta.test.ts › tenant isolation`).

### Campaign pipeline

1. `weather.poll` ingests SPC + NWS → `hail_reports` → clustered `storm_events` → `storm.process` job (idempotent per event state).
2. For each shop with monitoring on: hail-size, distance and confidence rules → `opportunities` (unique per shop × storm).
3. ZIP matching: polygon ∩ ZIP boundary; territory = service radius + the shop's include/exclude overrides + per-opportunity overrides + cooldown (ZIPs already targeted within *N* hours are held back).
4. `campaign.draft`: budget plan, ad sets (feed vs. stories/reels, Facebook vs. Instagram split), four caption variants, three creatives (1080² / 1200×628 / 1080×1920, Stories safe-zones respected). Copy is validated against a deny-list (guarantees, "free", false urgency, insurance/deductible promises, superlatives).
5. Approval screen (edit copy/image text, change ZIPs, see previews) — or auto-launch **only if** the shop ticked the explicit authorization of its budget limits and nothing has been raised since.
6. `campaign.publish`: budget gate under a row lock → ZIP keys resolved via Meta's `adgeolocation` search (unsupported ZIPs are dropped and reported, **never** widened) → lead form → campaign (created `PAUSED`, find-before-create by `SR-<id>` marker) → images → ad sets (`lifetime_budget` = hard cap, `location_types: ["home"]`, Advantage audience off) → creatives/ads → activate (ads → ad sets → campaign). Every Meta ID is persisted immediately, so a crash or retry never duplicates anything.
7. `campaign.verify` reads Meta's `effective_status` back; "Live" is shown only when Meta says ads are `ACTIVE`; disapprovals are surfaced.
8. `insights.sync` (spend, impressions, reach, clicks, leads by day/platform), `leads.sync` + signed webhook for leads, `budget.monitor` pauses on **actual** spend vs. daily/monthly caps and resumes daily-cap pauses the next UTC day.

### Budget controls

Daily, per-storm, monthly, max concurrent campaigns, duration. A campaign's lifetime budget (the number given to Meta as a hard cap)
is `min(per-storm, daily × days)`. A launch is refused if it would break the active-campaign cap, the sum of daily-equivalents,
the worst-case monthly reservation (lifetime budgets of this month's campaigns), or the $1/day-per-ad-set delivery minimum.
The check runs at draft time **and again at publish time under a lock**; the monitor is the last line of defence.

### Security

Meta tokens are AES-256-GCM encrypted at rest and never sent to the browser · scrypt password hashing · opaque session ids stored
hashed, httpOnly + SameSite=Lax cookie · server actions use Next's origin-checked CSRF protection · OAuth `state` is single-use,
user-bound and expires in 10 min · DB-backed rate limiting (login/signup/public lead form) · webhook bodies verified with
HMAC-SHA256 (`X-Hub-Signature-256`) against the raw bytes · honeypot on the public lead form · `appsecret_proof` on Graph calls ·
audit log of sensitive actions · outbound API call log · security headers.

## Configuration

See `.env.example`. Minimum for production: `DATABASE_URL`, `TOKEN_ENCRYPTION_KEY`, `APP_URL`, `CRON_SECRET` (if using an external scheduler),
`NWS_USER_AGENT` (NWS asks for a contact), and the Meta variables below.

### Meta developer setup (once, by the operator)

1. Create an app at <https://developers.facebook.com/apps> (type **Business**); add **Facebook Login** and **Marketing API**.
2. Valid OAuth redirect URI: `${APP_URL}/api/meta/callback`.
3. Set `META_APP_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`.
4. Webhooks → **Page** → callback `${APP_URL}/api/meta/webhook`, verify token as above, subscribe to `leadgen`.
5. Permissions Stormroute requests: `ads_management`, `ads_read`, `business_management`, `pages_show_list`, `pages_read_engagement`, `pages_manage_ads`,
   `pages_manage_metadata`, `leads_retrieval`, `instagram_basic`, `instagram_content_publish`. Outside of your own/test users these need **Meta App Review**
   (Advanced Access) and Business Verification — plan for that before onboarding other shops.
6. Each shop connects with a Facebook user that can manage an ad account (with a payment method) and a Page. Instagram ads require an
   Instagram professional account linked to that Page; if there isn't one, Stormroute refuses to publish Instagram placements.

## Deployment

* **Long-running Node host** (Railway, Fly, Render, a VM): `npm run build && npm start` with `DATABASE_URL` set; run `npm run worker` as a second process (or leave the in-process worker on).
* **Vercel**: set the env vars, use a hosted Postgres, and let `.github/workflows/tick.yml` (or any scheduler) call `/api/cron/tick`.
  Vercel Cron on the Hobby plan is limited to daily runs, which is too coarse for storm polling.
* Run `npm run import:zips` once against the production database (or let the `zips.import` job do it — it is enqueued automatically on first start).

## Testing

`npm test` runs 100+ tests in an in-memory Postgres (PGlite): report parsing (SPC/NWS), ingestion/dedupe/clustering, radius and ZIP-intersection math,
territory matching, storm → opportunity → draft pipeline (including duplicate/cooldown/historical rules), budget validation, auto-launch authorization,
copy rules, creative rendering, job queue (locking, crash re-claim, backoff, dead), auth/sessions/rate limit, OAuth state validation, Meta publishing against a
**simulated Graph API** (idempotent resume, ZIP drop, error classes, token expiry, budget race), status mapping, insights sync, budget pause/resume,
lead ingestion and attribution, webhook signature checks, and tenant isolation. Test data is generated in `tests/helpers.ts` and never leaves the test process.

> The Meta tests prove Stormroute's logic against a *simulated* API that mirrors Meta's documented behaviour. They cannot prove that Meta will accept a
> particular app, ad account or ad. See below.

`scripts/seed-demo.ts` can populate a **throwaway** database with one `[TEST DATA]` shop and one synthetic report so the approval screens can be explored;
it refuses to run against `DATABASE_URL` or production.

## Honest limitations

* **Meta publishing, insights and lead retrieval are implemented against the documented Marketing API but have not been exercised against live Meta**
  (no app credentials were available during development). Expect to iterate on real-account edge cases (ad-account restrictions, special ad categories,
  App Review scopes, Instagram account linking).
* Meta does **not** report spend by ZIP code; ZIP-level analytics show which campaigns targeted a ZIP and leads captured for it. Reach is the sum of daily reach (over-counts repeat reach).
* Phone-call tracking is manual (log a call as a lead); there is no call-tracking number integration.
* MRMS/radar-derived hail swaths are not integrated; "radar-indicated" means an NWS warning that carries a hail threat, not an independent swath.
* Census population/housing counts load when the Census API is reachable; until then the UI says "unavailable" — household numbers are never invented.
* The impact radius around a point report is an estimate by hail size; the NWS warning polygon is used when available.
* Hail data is near-real-time at best (SPC publishes continuously; reports lag the storm by minutes to hours).
* Facebook/Instagram policies (e.g. Housing/Employment/Credit categories) don't apply to auto-repair ads; ad review is still Meta's decision.

## Project layout

```
src/lib/weather      SPC + NWS fetch/parse, ingestion, clustering
src/lib/zip          ZIP import, boundaries, intersection, territory eligibility
src/lib/pipeline     opportunity qualification, campaign drafting
src/lib/ads          copy rules, budget math, ad-set planning, creative rendering
src/lib/meta         OAuth/connection, Graph client, publish, verify, sync (insights, leads, budget monitor)
src/lib/jobs         queue, handlers, worker
src/lib/db           schema/migrations, PGlite/pg adapter
src/app              pages, server actions, API routes
tests/               vitest suites (+ simulated Graph API)
scripts/             worker, tick, import-zips, verify-real, seed-demo, render-sample
```
