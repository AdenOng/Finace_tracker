import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import config from "../next.config.js";
import { contentSecurityPolicy } from "../src/lib/security-headers";
import { middleware } from "../src/middleware";

describe("security headers", () => {
  test("every page gets its own nonce, repeated on the request for Next.js to use", () => {
    const visit = () => middleware(new NextRequest("http://localhost/sign-in"));
    const policies = [visit(), visit()].map((r) => {
      const policy = r.headers.get("content-security-policy")!;
      expect(
        r.headers.get("x-middleware-request-content-security-policy"),
      ).toBe(policy);
      return policy;
    });
    expect(policies[0]).not.toBe(policies[1]);
    expect(policies[0]).toMatch(
      /script-src 'self' 'nonce-[A-Za-z0-9+/=]{20,}'/,
    );
  });

  test("production allows no inline scripts, eval, framing or other origins", () => {
    const policy = contentSecurityPolicy("abc", false);
    const scripts = /script-src ([^;]*)/.exec(policy)![1]!;
    expect(scripts).not.toContain("unsafe");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).not.toMatch(/https?:|ws:|\*/);
  });

  test("signed-out visitors are still sent to sign in", () => {
    const response = middleware(new NextRequest("http://localhost/spending"));
    expect(response.headers.get("location")).toBe(
      "http://localhost/sign-in?next=%2Fspending",
    );
  });

  test("the fixed headers cover every path", async () => {
    const [rule] = await config.headers!();
    expect(rule!.source).toBe("/:path*");
    expect(rule!.headers.map((h) => h.key)).toEqual([
      "Strict-Transport-Security",
      "X-Content-Type-Options",
      "X-Frame-Options",
      "Referrer-Policy",
      "Permissions-Policy",
    ]);
    expect(config.poweredByHeader).toBe(false);
  });
});
