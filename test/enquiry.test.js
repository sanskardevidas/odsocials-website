"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { createHandler, resolveRecipient, normaliseHost, OPTIONS } = require("../api/_lib/enquiry");

const ENV = {
  VERCEL_ENV: "production",
  RESEND_API_KEY: "key",
  ENQUIRY_FROM: "Site <site@example.com>",
  ENQUIRY_TO_COM: "contact@odsocials.com",
  ENQUIRY_TO_IN: "contact@odsocials.co.in",
  ENQUIRY_TO_TEST: "tester@example.com"
};
const homepage = { name: "Asha", email: "asha@example.com", service: "AI Automation", message: "Hello\nthere", business: "Cafe", budget: "£500–£1,000" };
const consultation = { name: "Ben", business: "Clinic", contact: "+91 98765 43210", link: "", help: "Advice", format: "Online" };

async function call(options = {}) {
  const { env = ENV, host = "www.odsocials.com", method = "POST", form = "homepage", fields = homepage, headers = {}, body, provider, extra = {} } = options;
  const sent = [];
  const logs = [];
  const handler = options.handler || createHandler({
    env,
    log: (m) => logs.push(m),
    fetchImpl: async (url, init) => {
      sent.push({ url, headers: init.headers, email: JSON.parse(init.body) });
      return provider ? provider() : { ok: true, status: 200, json: async () => ({ id: "abc" }) };
    }
  });
  const req = {
    method,
    headers: { host, origin: "https://" + host, "content-type": "application/json", "x-real-ip": "1.1.1.1", ...headers },
    body: body !== undefined ? body : { form, fields, id: "12345678-abcd", submittedAt: Date.now(), ...extra }
  };
  let payload = "";
  const res = { setHeader() {}, end(s) { payload = s; } };
  await handler(req, res);
  return { status: res.statusCode, data: JSON.parse(payload), sent, logs };
}

test("production routes each domain to its own recipient, for both forms", async () => {
  const cases = [["odsocials.com", "contact@odsocials.com"], ["www.odsocials.com", "contact@odsocials.com"], ["odsocials.co.in", "contact@odsocials.co.in"], ["WWW.ODSOCIALS.CO.IN.", "contact@odsocials.co.in"]];
  for (const [host, to] of cases) {
    for (const [form, fields] of [["homepage", homepage], ["consultation", consultation]]) {
      const r = await call({ host, form, fields, headers: { origin: "https://" + host.toLowerCase() } });
      assert.strictEqual(r.status, 200, host + " " + form);
      assert.deepStrictEqual(r.sent[0].email.to, [to]);
    }
  }
});

test("unknown production hosts are rejected and nothing is sent", async () => {
  for (const host of ["evilodsocials.com", "odsocials.com.evil.test", "odsocials-website.vercel.app", "localhost", "constructor"]) {
    const r = await call({ host });
    assert.strictEqual(r.status, 403, host);
    assert.strictEqual(r.sent.length, 0);
  }
});

test("preview and development only ever use the test recipient", async () => {
  for (const VERCEL_ENV of ["preview", "development"]) {
    const r = await call({ env: { ...ENV, VERCEL_ENV }, host: "www.odsocials.co.in" });
    assert.deepStrictEqual(r.sent[0].email.to, ["tester@example.com"]);
    assert.match(r.sent[0].email.subject, /^\[TEST\]/);
  }
  for (const ENQUIRY_TO_TEST of ["contact@odsocials.com", "CONTACT@ODSOCIALS.CO.IN", "other@odsocials.com", ""]) {
    const r = await call({ env: { ...ENV, VERCEL_ENV: "preview", ENQUIRY_TO_TEST } });
    assert.strictEqual(r.status, 503, ENQUIRY_TO_TEST);
    assert.strictEqual(r.sent.length, 0);
  }
  assert.strictEqual(resolveRecipient({ ...ENV, VERCEL_ENV: undefined }, "www.odsocials.com").status, 503);
});

test("browser-supplied host, recipient and environment values are ignored", async () => {
  const r = await call({
    headers: { "x-forwarded-host": "www.odsocials.co.in" },
    extra: { to: "attacker@example.com", host: "www.odsocials.co.in", env: "preview" },
    fields: { ...homepage, to: "attacker@example.com" }
  });
  assert.deepStrictEqual(r.sent[0].email.to, ["contact@odsocials.com"]);
  assert.ok(!r.sent[0].email.text.includes("attacker"));
});

test("cross-site and origin-less requests are refused", async () => {
  for (const origin of ["https://evil.example", "null", undefined]) {
    const r = await call({ headers: { origin } });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.sent.length, 0);
  }
});

test("email contains every field, reply-to and source details", async () => {
  const { email } = (await call({})).sent[0];
  for (const part of ["Asha", "asha@example.com", "AI Automation", "Hello\nthere", "Cafe", "£500–£1,000", "Source domain: www.odsocials.com", "Form: Homepage", "Submitted: "]) {
    assert.ok(email.text.includes(part), part);
  }
  assert.strictEqual(email.reply_to, "asha@example.com");
  assert.strictEqual(email.from, ENV.ENQUIRY_FROM);
  assert.match(email.subject, /homepage enquiry from www\.odsocials\.com/);
});

test("consultation reply-to is set only when the contact is an email", async () => {
  const phone = (await call({ form: "consultation", fields: consultation })).sent[0].email;
  assert.strictEqual(phone.reply_to, undefined);
  assert.ok(phone.text.includes("+91 98765 43210"));
  const mail = (await call({ form: "consultation", fields: { ...consultation, contact: "ben@example.com" } })).sent[0].email;
  assert.strictEqual(mail.reply_to, "ben@example.com");
});

test("invalid input is rejected before sending", async () => {
  const bad = [
    { fields: { ...homepage, name: "   " } },
    { fields: { ...homepage, email: "not-an-email" } },
    { fields: { ...homepage, email: "a@b.com, c@d.com" } },
    { fields: { ...homepage, service: "Something else" } },
    { fields: { ...homepage, message: "x".repeat(4001) } },
    { fields: { ...homepage, name: ["a"] } },
    { fields: null },
    { form: "consultation", fields: { ...consultation, contact: "call me" } },
    { form: "other" },
    { form: "__proto__" },
    { extra: { website: "http://spam.example" } }
  ];
  for (const options of bad) {
    const r = await call(options);
    assert.strictEqual(r.status, 400, JSON.stringify(options).slice(0, 80));
    assert.strictEqual(r.data.ok, false);
    assert.strictEqual(r.sent.length, 0);
  }
});

test("line breaks cannot be injected into the subject", async () => {
  const { email } = (await call({ fields: { ...homepage, name: "A\r\nBcc: x@y.com" } })).sent[0];
  assert.ok(!/[\r\n]/.test(email.subject));
});

test("wrong method, content type and oversized bodies are refused", async () => {
  assert.strictEqual((await call({ method: "GET" })).status, 405);
  assert.strictEqual((await call({ headers: { "content-type": "text/plain" } })).status, 415);
  assert.strictEqual((await call({ headers: { "content-length": "999999" } })).status, 413);
  assert.strictEqual((await call({ body: { junk: "x".repeat(20000) } })).status, 413);
});

test("provider failures never report success or leak details", async () => {
  const providers = [
    () => ({ ok: false, status: 403, json: async () => ({ name: "validation_error", message: "secret detail" }) }),
    () => ({ ok: true, status: 200, json: async () => ({}) }),
    () => { throw new Error("network secret detail"); }
  ];
  for (const provider of providers) {
    const r = await call({ provider });
    assert.strictEqual(r.status, 502);
    assert.strictEqual(r.data.ok, false);
    assert.ok(!JSON.stringify(r.data).includes("secret"));
    assert.ok(!r.logs.join().includes("asha@example.com"));
  }
});

test("missing configuration fails safely", async () => {
  for (const key of ["RESEND_API_KEY", "ENQUIRY_FROM", "ENQUIRY_TO_COM"]) {
    const r = await call({ env: { ...ENV, [key]: "" } });
    assert.strictEqual(r.status, 503, key);
    assert.strictEqual(r.sent.length, 0);
  }
});

test("an identical retry reuses the idempotency key", async () => {
  const at = Date.now();
  const one = await call({ extra: { submittedAt: at } });
  const two = await call({ extra: { submittedAt: at } });
  const other = await call({ extra: { submittedAt: at }, fields: { ...homepage, name: "Else" } });
  assert.strictEqual(one.sent[0].headers["Idempotency-Key"], two.sent[0].headers["Idempotency-Key"]);
  assert.notStrictEqual(one.sent[0].headers["Idempotency-Key"], other.sent[0].headers["Idempotency-Key"]);
});

test("repeated attempts from one address are rate limited", async () => {
  const handler = createHandler({ env: ENV, log() {}, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ id: "a" }) }) });
  const statuses = [];
  for (let i = 0; i < 10; i++) statuses.push((await call({ handler })).status);
  assert.deepStrictEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200, 429, 429]);
});

test("hostnames are normalised strictly", () => {
  assert.strictEqual(normaliseHost("WWW.OdSocials.com:443"), "www.odsocials.com");
  for (const bad of ["a b", "odsocials.com/x", "user@odsocials.com", "", undefined]) assert.strictEqual(normaliseHost(bad), "");
});

test("server dropdown values match the HTML", () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8").replace(/&amp;/g, "&");
  const all = read("index.html") + read("consultation.html");
  const inHtml = [...all.matchAll(/<option(?![^>]*value="")[^>]*>([^<]+)<\/option>/g)].map((m) => m[1]).sort();
  assert.deepStrictEqual(inHtml, [...OPTIONS.service, ...OPTIONS.budget, ...OPTIONS.format].sort());
});
