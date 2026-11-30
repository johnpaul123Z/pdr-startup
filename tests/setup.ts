import { randomBytes } from "node:crypto";

// TEST-ONLY configuration. Nothing here is used outside the test run.
process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.META_APP_ID = "test_app_id";
process.env.META_APP_SECRET = "test_app_secret";
process.env.META_API_VERSION = "v23.0";
process.env.META_WEBHOOK_VERIFY_TOKEN = "test_verify_token";
process.env.APP_URL = "https://stormroute.test";
delete process.env.DATABASE_URL;
