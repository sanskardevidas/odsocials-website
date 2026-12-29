"use strict";
/* Regression tests for the browser side: honeypot, autofill, client states, conversation. */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHandler } = require("../api/_lib/enquiry");

const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");

function client(fetchImpl) {
  const window = { crypto: require("node:crypto").webcrypto };
  vm.runInNewContext(read("od-forms.js"), { window, fetch: fetchImpl, crypto: window.crypto, AbortController, setTimeout, clearTimeout });
  return window.ODForms;
}

/* The real browser sender wired to the real server handler. */
function connected() {
  const sent = [];
  const logs = [];
  const handler = createHandler({
    env: { VERCEL_ENV: "development", RESEND_API_KEY: "secret-key", ENQUIRY_FROM: "a@example.com", ENQUIRY_TO_TEST: "t@example.com" },
    log: (m) => logs.push(m),
    fetchImpl: async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ id: "re-1" }) }; }
  });
  const forms = client(async (url, init) => {
    let out;
    const res = { setHeader() {}, end(s) { out = s; } };
    await handler({ method: "POST", headers: { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" }, body: JSON.parse(init.body) }, res);
    return { ok: res.statusCode < 300, json: async () => JSON.parse(out) };
  });
  return { forms, sent, logs };
}

const consultation = { name: "Test Person", business: "Cafe", contact: "person@example.com", link: "", help: "Advice", format: "Online" };

test("honeypot cannot be filled by autofill or password managers", () => {
  for (const file of ["index.html", "consultation.html"]) {
    const html = read(file);
    const trap = html.match(/<input [^>]*name="od_check"[^>]*>/g);
    assert.strictEqual(trap.length, 1, file);
    for (const part of ['readonly="readonly"', 'style="display: none;"', 'autocomplete="off"', 'tabindex="-1"', "data-1p-ignore", "data-lpignore", "data-bwignore"]) {
      assert.ok(trap[0].includes(part), file + " " + part);
    }
    assert.ok(!/name="website"/.test(html), file);
  }
});

test("real fields declare what autofill should put in them", () => {
  const home = read("index.html");
  for (const [name, auto] of [["name", "name"], ["email", "email"], ["business", "organization"]]) {
    assert.match(home, new RegExp('<input name="' + name + '" autocomplete="' + auto + '"'));
  }
  const page = read("consultation.html");
  for (const [key, auto] of [["name", "name"], ["business", "organization"], ["contact", "email"], ["link", "url"]]) {
    assert.ok(page.includes('data-cn-field="' + key + '" name="' + key + '" autocomplete="' + auto + '"'), key);
  }
});

test("autofilled or typed contact details, numbers and links are accepted", async () => {
  const cases = [
    consultation,
    { ...consultation, contact: "+44 7393 121595" },
    { ...consultation, contact: "(0091) 98765-43210" },
    { ...consultation, link: "https://www.instagram.com/example_page/" },
    { ...consultation, link: "person@example.com" },
    { ...consultation, link: "" }
  ];
  for (const fields of cases) {
    const c = connected();
    assert.deepStrictEqual({ ...(await c.forms.send("consultation", fields, "")) }, { ok: true });
    assert.strictEqual(c.sent.length, 1);
  }
  const c = connected();
  const home = { name: "A", email: "a@example.com", service: "AI Automation", message: "Hi", business: "", budget: "" };
  assert.strictEqual((await c.forms.send("homepage", home, "")).ok, true);
});

test("the request that failed before is accepted: a website value is not the honeypot", async () => {
  const sent = [];
  const handler = createHandler({
    env: { VERCEL_ENV: "development", RESEND_API_KEY: "k", ENQUIRY_FROM: "a@example.com", ENQUIRY_TO_TEST: "t@example.com" },
    log() {},
    fetchImpl: async () => { sent.push(1); return { ok: true, status: 200, json: async () => ({ id: "x" }) }; }
  });
  const res = { setHeader() {}, end() {} };
  await handler({ method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: { form: "consultation", fields: consultation, website: "person@example.com" } }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(sent.length, 1);
});

test("a filled honeypot is still rejected, logged safely and not explained", async () => {
  for (const form of ["consultation", "homepage"]) {
    const c = connected();
    const result = await c.forms.send(form, consultation, "bot@spam.example");
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.field, "");
    assert.ok(!/honeypot|spam/i.test(result.error));
    assert.strictEqual(c.sent.length, 0);
    assert.deepStrictEqual(c.logs, ["enquiry rejected: reason=honeypot status=400 host=localhost form=" + form]);
  }
});

test("validation errors name the field, and logs hold no customer data or key", async () => {
  const c = connected();
  const result = await c.forms.send("consultation", { ...consultation, contact: "private words" }, "");
  assert.strictEqual(result.field, "contact");
  assert.match(result.error, /email address or WhatsApp number/);
  await c.forms.send("consultation", consultation, "");
  const logs = c.logs.join("\n");
  assert.match(logs, /reason=bad-contact field=contact/);
  assert.match(logs, /accepted by email service: id=re-1/);
  for (const secret of ["private words", "person@example.com", "Test Person", "Advice", "secret-key"]) assert.ok(!logs.includes(secret), secret);
});

test("a double submission makes one request", async () => {
  const c = connected();
  const [a, b] = await Promise.all([c.forms.send("consultation", consultation, ""), c.forms.send("consultation", consultation, "")]);
  assert.strictEqual(a, b);
  assert.strictEqual(c.sent.length, 1);
});

test("network and server failures resolve to an error, never success", async () => {
  const offline = client(async () => { throw new Error("offline"); });
  assert.strictEqual((await offline.send("homepage", {}, "")).ok, false);
  const html = client(async () => ({ ok: true, json: async () => { throw new Error("not json"); } }));
  assert.strictEqual((await html.send("homepage", {}, "")).ok, false);
});

test("conversation format answers are only accepted when clear", () => {
  const { consultationFormat } = client(async () => {});
  const person = "In person, subject to availability";
  for (const a of ["Online", "online please", "over Zoom", "remotely", "video call"]) assert.strictEqual(consultationFormat(a), "Online", a);
  for (const a of ["In person", "in-person please", "face to face", "at your office"]) assert.strictEqual(consultationFormat(a), person, a);
  for (const a of ["", "either", "yes", "not sure", "online or in person", "not online", "I don't want video", "meet", "whatever suits"]) {
    assert.strictEqual(consultationFormat(a), "", a);
  }
});
