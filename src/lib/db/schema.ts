/** Ordered, append-only migrations. Never edit a shipped migration; add a new one. */
export const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: "001_core",
    sql: `
CREATE TABLE shops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  address text, city text, state text, zip text,
  lat double precision, lon double precision,
  phone text, website text, privacy_url text,
  logo_asset_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'owner',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_shop_idx ON users(shop_id);

CREATE TABLE sessions (
  id text PRIMARY KEY,                -- sha256 of the cookie token
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

CREATE TABLE shop_settings (
  shop_id uuid PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  monitoring_enabled boolean NOT NULL DEFAULT true,
  min_hail_in double precision NOT NULL DEFAULT 1.0,
  max_distance_mi integer NOT NULL DEFAULT 25,
  service_radius_mi integer NOT NULL DEFAULT 25,
  allow_radar_indicated boolean NOT NULL DEFAULT false,
  daily_budget_cents integer NOT NULL DEFAULT 5000,
  per_storm_budget_cents integer NOT NULL DEFAULT 20000,
  monthly_budget_cents integer NOT NULL DEFAULT 100000,
  max_active_campaigns integer NOT NULL DEFAULT 3,
  campaign_duration_days integer NOT NULL DEFAULT 7,
  facebook_enabled boolean NOT NULL DEFAULT true,
  instagram_enabled boolean NOT NULL DEFAULT true,
  facebook_pct integer NOT NULL DEFAULT 50,
  placements jsonb NOT NULL DEFAULT '{"fb_feed":true,"fb_story":true,"ig_feed":true,"ig_story":true,"ig_reels":true}',
  auto_launch boolean NOT NULL DEFAULT false,
  require_approval boolean NOT NULL DEFAULT true,
  auto_launch_authorized_at timestamptz,
  auto_launch_authorized_by uuid,
  auto_launch_limits jsonb,
  cooldown_hours integer NOT NULL DEFAULT 72,
  pause_on_budget_limit boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE shop_zip_overrides (
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  zip text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('include','exclude')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (shop_id, zip)
);

CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  kind text NOT NULL,
  mime text NOT NULL,
  data_b64 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX assets_shop_idx ON assets(shop_id);

CREATE TABLE zip_codes (
  zip text PRIMARY KEY,
  city text, state text,
  lat double precision NOT NULL, lon double precision NOT NULL,
  land_sqmi double precision,
  population integer,
  housing_units integer
);
CREATE INDEX zip_codes_geo_idx ON zip_codes(lat, lon);
CREATE INDEX zip_codes_city_idx ON zip_codes(lower(city), state);

CREATE TABLE zip_boundaries (
  zip text PRIMARY KEY,
  geojson text NOT NULL,
  source text NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE storm_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  first_report_at timestamptz NOT NULL,
  last_report_at timestamptz NOT NULL,
  centroid_lat double precision NOT NULL,
  centroid_lon double precision NOT NULL,
  max_hail_in double precision NOT NULL,
  report_count integer NOT NULL DEFAULT 0,
  confirmed_count integer NOT NULL DEFAULT 0,
  city text, state text,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX storm_events_time_idx ON storm_events(last_report_at DESC);
CREATE INDEX storm_events_geo_idx ON storm_events(centroid_lat, centroid_lon);

CREATE TABLE hail_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dedupe_key text NOT NULL UNIQUE,
  source text NOT NULL,                       -- spc | nws_warning
  classification text NOT NULL CHECK (classification IN ('confirmed','radar_indicated')),
  size_in double precision NOT NULL,
  lat double precision NOT NULL, lon double precision NOT NULL,
  city text, state text, zip text, county text,
  occurred_at timestamptz NOT NULL,
  impact_radius_mi double precision NOT NULL,
  polygon text,                               -- GeoJSON geometry for NWS warning polygons
  storm_event_id uuid REFERENCES storm_events(id) ON DELETE SET NULL,
  external_id text,
  comments text,
  expires_at timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hail_reports_geo_idx ON hail_reports(lat, lon);
CREATE INDEX hail_reports_time_idx ON hail_reports(occurred_at DESC);
CREATE INDEX hail_reports_event_idx ON hail_reports(storm_event_id);
CREATE INDEX hail_reports_zip_idx ON hail_reports(zip);

CREATE TABLE provider_status (
  provider text PRIMARY KEY,
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  last_error_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0,
  last_report_count integer
);
`,
  },
  {
    id: "002_ads",
    sql: `
CREATE TABLE meta_oauth_states (
  state text PRIMARY KEY,
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE meta_connections (
  shop_id uuid PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  meta_user_id text,
  meta_user_name text,
  user_token_enc text NOT NULL,
  token_expires_at timestamptz,
  granted_permissions text[] NOT NULL DEFAULT '{}',
  declined_permissions text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'connected',     -- connected | needs_reauth | error
  ad_account_id text, ad_account_name text, ad_account_currency text,
  page_id text, page_name text, page_token_enc text,
  ig_user_id text, ig_username text,
  webhook_subscribed boolean NOT NULL DEFAULT false,
  last_checked_at timestamptz,
  last_error text,
  connected_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  storm_event_id uuid NOT NULL REFERENCES storm_events(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'new',
  skip_reason text,
  distance_mi double precision,
  max_hail_in double precision,
  confidence text,
  zip_count integer NOT NULL DEFAULT 0,
  est_housing_units integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shop_id, storm_event_id)
);
CREATE INDEX opportunities_shop_idx ON opportunities(shop_id, created_at DESC);

CREATE TABLE opportunity_zips (
  opportunity_id uuid NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  zip text NOT NULL,
  city text, state text,
  hail_in double precision NOT NULL,
  storm_date timestamptz,
  distance_mi double precision,
  population integer,
  housing_units integer,
  eligible boolean NOT NULL,
  ineligible_reason text,
  user_override text CHECK (user_override IN ('include','exclude')),
  boundary_source text NOT NULL,
  meta_key text,
  meta_supported boolean,
  PRIMARY KEY (opportunity_id, zip)
);
CREATE INDEX opportunity_zips_shop_zip_idx ON opportunity_zips(shop_id, zip);

CREATE TABLE campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  opportunity_id uuid REFERENCES opportunities(id) ON DELETE SET NULL,
  storm_event_id uuid REFERENCES storm_events(id) ON DELETE SET NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  meta_status text, meta_effective_status text,
  lifetime_budget_cents integer NOT NULL,
  daily_equiv_cents integer NOT NULL,
  duration_days integer NOT NULL,
  start_at timestamptz, end_at timestamptz,
  facebook_pct integer NOT NULL DEFAULT 50,
  placements jsonb NOT NULL,
  zips text[] NOT NULL DEFAULT '{}',
  excluded_zips jsonb NOT NULL DEFAULT '[]',
  copy jsonb NOT NULL,
  meta_campaign_id text,
  lead_form_id text,
  publish_step text,
  last_error text,
  auto_launched boolean NOT NULL DEFAULT false,
  approved_by uuid, approved_at timestamptz,
  published_at timestamptz, verified_at timestamptz,
  paused_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX campaigns_shop_idx ON campaigns(shop_id, created_at DESC);
CREATE INDEX campaigns_status_idx ON campaigns(status);
CREATE UNIQUE INDEX campaigns_one_per_opportunity ON campaigns(opportunity_id) WHERE status NOT IN ('cancelled','failed') AND opportunity_id IS NOT NULL;

CREATE TABLE creatives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  format text NOT NULL CHECK (format IN ('square','landscape','vertical')),
  asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  meta_image_hash text,
  UNIQUE (campaign_id, format)
);

CREATE TABLE ad_sets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  platform text NOT NULL,                    -- facebook | instagram
  placement_group text NOT NULL,             -- feed | stories
  budget_cents integer NOT NULL,
  targeting jsonb NOT NULL,
  meta_adset_id text,
  meta_status text, meta_effective_status text,
  UNIQUE (campaign_id, platform, placement_group)
);

CREATE TABLE ads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ad_set_id uuid NOT NULL REFERENCES ad_sets(id) ON DELETE CASCADE,
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  variant integer NOT NULL,
  format text NOT NULL,
  meta_creative_id text,
  meta_ad_id text,
  meta_status text, meta_effective_status text,
  UNIQUE (ad_set_id, variant, format)
);

CREATE TABLE campaign_insights (
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  day date NOT NULL,
  platform text NOT NULL,
  spend_cents integer NOT NULL DEFAULT 0,
  impressions integer NOT NULL DEFAULT 0,
  reach integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  leads integer NOT NULL DEFAULT 0,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (campaign_id, day, platform)
);
CREATE INDEX campaign_insights_shop_idx ON campaign_insights(shop_id, day);

CREATE TABLE leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL,
  storm_event_id uuid REFERENCES storm_events(id) ON DELETE SET NULL,
  zip text,
  platform text,
  source text NOT NULL CHECK (source IN ('meta_lead_ad','website','phone','manual')),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','appointment_scheduled','completed','lost')),
  name text, phone text, email text, vehicle text, notes text,
  meta_lead_id text UNIQUE,
  raw jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX leads_shop_idx ON leads(shop_id, created_at DESC);
CREATE INDEX leads_campaign_idx ON leads(campaign_id);
`,
  },
  {
    id: "003_ops",
    sql: `
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  dedupe_key text UNIQUE,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','dead')),
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 6,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  locked_until timestamptz,
  last_error text,
  shop_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX jobs_claim_idx ON jobs(status, run_at);

CREATE TABLE schedules (
  name text PRIMARY KEY,
  job_type text NOT NULL,
  interval_sec integer NOT NULL,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  last_run_at timestamptz
);

CREATE TABLE rate_limits (
  key text NOT NULL,
  window_start timestamptz NOT NULL,
  count integer NOT NULL DEFAULT 1,
  PRIMARY KEY (key, window_start)
);

CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid, user_id uuid,
  action text NOT NULL,
  entity text, entity_id text,
  detail jsonb,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_shop_idx ON audit_log(shop_id, created_at DESC);

CREATE TABLE api_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  method text, endpoint text,
  status integer,
  ok boolean NOT NULL,
  duration_ms integer,
  error text,
  shop_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_logs_idx ON api_logs(provider, created_at DESC);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  body text,
  link text,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_shop_idx ON notifications(shop_id, created_at DESC);

CREATE TABLE webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source text NOT NULL,
  signature_valid boolean NOT NULL,
  payload jsonb,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    id: "004_billing",
    sql: `
ALTER TABLE shops ADD COLUMN stripe_customer_id text;
ALTER TABLE shops ADD COLUMN stripe_subscription_id text;
ALTER TABLE shops ADD COLUMN subscription_status text NOT NULL DEFAULT 'none';
ALTER TABLE shops ADD COLUMN subscription_current_period_end timestamptz;
CREATE UNIQUE INDEX shops_stripe_customer_idx ON shops (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;

CREATE TABLE stripe_events (
  id text PRIMARY KEY,
  type text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    id: "005_payments",
    sql: `
CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  stripe_invoice_id text UNIQUE,
  stripe_checkout_session_id text UNIQUE,
  amount_cents integer NOT NULL,
  currency text NOT NULL DEFAULT 'usd',
  status text NOT NULL DEFAULT 'paid',
  paid_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_shop_idx ON payments (shop_id, paid_at DESC);
`,
  },
];
