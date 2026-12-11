import type { NextConfig } from "next";

const config: NextConfig = {
  // Native / WASM packages must stay external to the bundler.
  serverExternalPackages: ["@electric-sql/pglite", "pg", "@resvg/resvg-js", "satori", "stripe"],
  // Ad-creative rendering reads the Inter font files at runtime; make sure serverless bundles include them.
  outputFileTracingIncludes: { "/**": ["./assets/fonts/**"] },
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default config;
