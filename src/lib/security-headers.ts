/**
 * Content-Security-Policy for pages, built per request because every script needs a fresh nonce.
 * Next.js reads the nonce from the policy on the *request* headers and stamps its own scripts.
 *
 * Styles allow inline because React `style` attributes (chart bars, category colours) cannot carry
 * a nonce. Development additionally needs eval and a websocket for hot reloading.
 */
export function contentSecurityPolicy(nonce: string, development: boolean) {
  return [
    ["default-src", "'self'"],
    [
      "script-src",
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      development && "'unsafe-eval'",
    ],
    ["style-src", "'self'", "'unsafe-inline'"],
    ["img-src", "'self'", "data:", "blob:"],
    ["font-src", "'self'", "data:"],
    ["connect-src", "'self'", development && "ws:"],
    ["object-src", "'none'"],
    ["base-uri", "'self'"],
    ["form-action", "'self'"],
    ["frame-ancestors", "'none'"],
  ]
    .map((directive) => directive.filter(Boolean).join(" "))
    .join("; ");
}
