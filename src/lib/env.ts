/** Central, validated access to configuration. Never import this from client components. */
const isProd = process.env.NODE_ENV === "production";

export const env = {
  get isProd() {
    return isProd;
  },
  get appUrl() {
    return (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
  },
  get databaseUrl() {
    return process.env.DATABASE_URL || "";
  },
  get cronSecret() {
    return process.env.CRON_SECRET || "";
  },
  get nwsUserAgent() {
    return process.env.NWS_USER_AGENT || "Stormroute (set NWS_USER_AGENT with a contact email)";
  },
  get metaAppId() {
    return process.env.META_APP_ID || "";
  },
  get metaAppSecret() {
    return process.env.META_APP_SECRET || "";
  },
  get metaApiVersion() {
    return process.env.META_API_VERSION || "v23.0";
  },
  get metaWebhookVerifyToken() {
    return process.env.META_WEBHOOK_VERIFY_TOKEN || "";
  },
  get metaConfigured() {
    return Boolean(process.env.META_APP_ID && process.env.META_APP_SECRET);
  },
  get stripeSecretKey() {
    return process.env.STRIPE_SECRET_KEY || "";
  },
  get stripeWebhookSecret() {
    return process.env.STRIPE_WEBHOOK_SECRET || "";
  },
  get stripeConfigured() {
    return Boolean(process.env.STRIPE_SECRET_KEY);
  },
  get resendKey() {
    return process.env.RESEND_API_KEY || "";
  },
  get emailFrom() {
    return process.env.EMAIL_FROM || "Stormroute <alerts@localhost>";
  },
  /** In-process worker: explicit setting wins; otherwise only for the embedded dev database. */
  get inProcessWorker() {
    const v = process.env.STORMROUTE_INPROCESS_WORKER;
    if (v === "1" || v === "true") return true;
    if (v === "0" || v === "false") return false;
    if (process.env.VERCEL) return false;
    return !process.env.DATABASE_URL;
  },
};

/** Required Meta permissions (scopes) requested during OAuth. */
export const META_SCOPES = [
  "ads_management",
  "ads_read",
  "business_management",
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_ads",
  "pages_manage_metadata",
  "leads_retrieval",
  "instagram_basic",
  "instagram_content_publish",
] as const;
