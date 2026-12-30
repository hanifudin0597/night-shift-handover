import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { createHandoverApp } from "./app.js";

function loadLocalEnv(): void {
  const envFile = path.resolve(process.cwd(), ".env");
  if (!existsSync(envFile)) return;
  for (const rawLine of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sep = line.indexOf("=");
    if (sep <= 0) continue;
    const k = line.slice(0, sep).trim();
    const v = line.slice(sep + 1).trim().replace(/^['"]|['"]$/g, "");
    if (!process.env[k]) process.env[k] = v;
  }
}

loadLocalEnv();

const rootApp = new Hono();
rootApp.route("/", createHandoverApp());

const builtUiDir = path.resolve(process.cwd(), "dist/web");
if (existsSync(builtUiDir)) {
  rootApp.use("/*", serveStatic({ root: "./dist/web" }));
} else {
  rootApp.use("/sample-data/*", serveStatic({ root: "./public" }));
  rootApp.get("/", (c) =>
    c.text("Night-Shift Handover API active. Build the frontend (`npm run build`) or run `npm run dev:web`."),
  );
}

const listenPort = Number(process.env.PORT ?? 3001);
serve({ fetch: rootApp.fetch, port: listenPort }, (addr) => {
  process.stdout.write(
    `${JSON.stringify({ timestamp: new Date().toISOString(), severity: "info", event: "server.started", port: addr.port })}\n`,
  );
});
