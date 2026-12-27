/**
 * Run `build` or `dev` with `SKIP_ENV_VALIDATION` to skip env validation. This is especially useful
 * for Docker builds.
 */
import "./src/env.js";

/**
 * Sent with every response. The page Content-Security-Policy needs a per-request nonce, so it is
 * set in src/middleware.ts. HSTS covers this host only: other subdomains may not use HTTPS.
 */
const securityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  },
];

/** @type {import("next").NextConfig} */
const config = {
  output: "standalone",
  poweredByHeader: false,
  headers: async () => [{ source: "/:path*", headers: securityHeaders }],
  // Native canvas binding used to rasterise scanned PDFs; must not be bundled.
  serverExternalPackages: ["@napi-rs/canvas"],
  // Migrations are read from disk at boot (src/server/db/bootstrap.ts).
  outputFileTracingIncludes: {
    "/*": [
      "./drizzle/**/*",
      "./src/server/modules/extraction/pdf-worker.mjs",
      "./node_modules/unpdf/**/*",
      "./node_modules/@napi-rs/canvas/**/*",
      "./node_modules/@napi-rs/canvas-*/**/*",
    ],
  },
  experimental: {
    serverActions: { bodySizeLimit: "20mb" },
  },
};

export default config;
