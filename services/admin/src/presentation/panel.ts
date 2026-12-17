import { readFileSync } from "node:fs";

import type { FastifyInstance } from "fastify";

const PANEL_DIR = new URL("./panel/", import.meta.url);
const FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/ui.js": ["ui.js", "text/javascript; charset=utf-8"],
  "/views.js": ["views.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
} as const;

/** Only this origin and the Clerk instance; Clerk injects inline styles and its bot check runs in a Cloudflare frame. */
function contentSecurityPolicy(clerkOrigin: string | null): string {
  const clerk = clerkOrigin ? ` ${clerkOrigin}` : "";
  return [
    "default-src 'none'",
    `script-src 'self'${clerk} https://challenges.cloudflare.com`,
    "style-src 'self' 'unsafe-inline'",
    `connect-src 'self'${clerk}`,
    "img-src 'self' data: https://img.clerk.com",
    "worker-src 'self' blob:",
    "frame-src https://challenges.cloudflare.com",
    "font-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function registerPanel(app: FastifyInstance, clerkOrigin: string | null) {
  const policy = contentSecurityPolicy(clerkOrigin);
  for (const [path, [file, type]] of Object.entries(FILES)) {
    const content = readFileSync(new URL(file, PANEL_DIR));
    app.get(path, async (_request, reply) => {
      reply.headers({ "content-type": type, "content-security-policy": policy, "cache-control": "no-cache" });
      return content;
    });
  }
}
