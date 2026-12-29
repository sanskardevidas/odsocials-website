"use strict";
/* Local preview with the form endpoint. Usage:
     node scripts/dev-server.js --mock          no email is sent
     node scripts/dev-server.js --mock --fail   simulates an email service failure
     node scripts/dev-server.js                 real send, test recipient only (.env.local) */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { createHandler } = require("../api/_lib/enquiry");

const root = path.join(__dirname, "..");
const mock = process.argv.includes("--mock");
const mockFail = process.argv.includes("--fail");
const port = Number(process.env.PORT || 3000);

const env = { ...process.env };
const envFile = path.join(root, ".env.local");
if (!mock && fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/.exec(line);
    if (m) env[m[1]] = m[2];
  }
}
env.VERCEL_ENV = "development"; /* this server can never use production recipients */
if (mock) Object.assign(env, { RESEND_API_KEY: "mock", ENQUIRY_FROM: "Mock <mock@example.com>", ENQUIRY_TO_TEST: "test@example.com" });

async function mockFetch(url, options) {
  const email = JSON.parse(options.body);
  await new Promise((r) => setTimeout(r, 700));
  console.log("MOCK send (nothing leaves this computer): " + email.subject + (mockFail ? " -> simulated failure" : ""));
  return mockFail
    ? { ok: false, status: 500, json: async () => ({ name: "mock_failure" }) }
    : { ok: true, status: 200, json: async () => ({ id: "mock-id" }) };
}

const api = createHandler({ env, fetchImpl: mock ? mockFetch : (...a) => fetch(...a) });
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml" };

http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/api/enquiry") return void api(req, res);
  let file;
  try { file = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname).slice(1); } catch (e) { file = ""; }
  /* Only public site files: pages, root scripts and images. */
  const allowed = /^([\w-]+\.(html|js|css)|images\/[\w-]+\.(png|jpg|svg))$/.test(file);
  const full = path.join(root, file);
  if (!allowed || !fs.existsSync(full)) { res.statusCode = 404; return void res.end("Not found"); }
  res.setHeader("Content-Type", TYPES[path.extname(full)]);
  res.setHeader("Cache-Control", "no-store");
  fs.createReadStream(full).pipe(res);
}).listen(port, "127.0.0.1", () => console.log("http://localhost:" + port + (mock ? " (mock email)" : " (real email to test recipient)")));
