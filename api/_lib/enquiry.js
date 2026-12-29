"use strict";
/* Enquiry form handling. Recipients are decided here, never by the browser. */
const crypto = require("node:crypto");

const MAX_BODY_BYTES = 16 * 1024;
const SEND_TIMEOUT_MS = 10000;
const RATE_LIMIT = { max: 8, windowMs: 10 * 60 * 1000 };
const CLOCK_SKEW_MS = 15 * 60 * 1000;

const PRODUCTION_HOSTS = {
  "odsocials.com": "ENQUIRY_TO_COM",
  "www.odsocials.com": "ENQUIRY_TO_COM",
  "odsocials.co.in": "ENQUIRY_TO_IN",
  "www.odsocials.co.in": "ENQUIRY_TO_IN"
};
const PRODUCTION_MAIL_DOMAINS = ["odsocials.com", "odsocials.co.in"];

/* Allowed dropdown values. A test checks these against the HTML. */
const OPTIONS = {
  service: ["Social Media Management", "Content Creation", "Paid Advertising", "Website Design & Development", "AI Automation", "Branding & Creative Strategy", "Multiple Services"],
  budget: ["Below £500", "£500–£1,000", "£1,000–£2,500", "£2,500–£5,000", "£5,000+", "Not sure yet"],
  format: ["Online", "In person, subject to availability"]
};

const FORMS = {
  homepage: {
    label: "Homepage",
    fields: [
      { key: "name", label: "Name", required: true, max: 100 },
      { key: "email", label: "Email address", required: true, max: 254, type: "email" },
      { key: "service", label: "Selected service", required: true, options: OPTIONS.service },
      { key: "message", label: "Project details", required: true, max: 4000, multiline: true },
      { key: "business", label: "Business / brand", max: 150 },
      { key: "budget", label: "Monthly budget (GBP)", options: OPTIONS.budget }
    ]
  },
  consultation: {
    label: "Consultation",
    fields: [
      { key: "name", label: "Name", required: true, max: 100 },
      { key: "business", label: "Business name and what they do", required: true, max: 300 },
      { key: "contact", label: "Email or WhatsApp number", required: true, max: 254, type: "contact" },
      { key: "link", label: "Website or social link", max: 300 },
      { key: "help", label: "What they would like help with", required: true, max: 4000, multiline: true },
      { key: "format", label: "Preferred format", options: OPTIONS.format }
    ]
  }
};

const EMAIL_RE = /^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[^\s@<>()",;:\\]{2,}$/;

function isEmail(value) {
  return value.length <= 254 && EMAIL_RE.test(value);
}

function isPhone(value) {
  const digits = value.replace(/\D/g, "");
  return /^\+?[\d\s().-]+$/.test(value) && digits.length >= 7 && digits.length <= 15;
}

function normaliseHost(value) {
  if (typeof value !== "string") return "";
  const match = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*)\.?(?::\d{1,5})?$/.exec(value.trim().toLowerCase());
  return match ? match[1] : "";
}

/* Strips control characters; single-line values also lose line breaks. */
function clean(value, multiline) {
  let text = String(value).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "");
  if (!multiline) text = text.replace(/[\n\t\u2028\u2029]+/g, " ");
  return text.trim();
}

/* key and reason come from our own tables, so they are safe to log. */
function invalid(field, reason, error) {
  return { error, field: field.key, reason };
}

function validate(formType, input) {
  const form = Object.prototype.hasOwnProperty.call(FORMS, formType) ? FORMS[formType] : null;
  if (!form) return { error: "This form could not be recognised.", reason: "unknown-form" };
  const fields = input && typeof input === "object" ? input : {};
  const values = {};
  for (const field of form.fields) {
    const raw = fields[field.key];
    if (raw !== undefined && typeof raw !== "string") return invalid(field, "wrong-type", "Please check: " + field.label + ".");
    const value = clean(raw || "", field.multiline);
    if (!value) {
      if (field.required) return invalid(field, "missing", "Please fill in: " + field.label + ".");
      values[field.key] = "";
      continue;
    }
    if (field.max && value.length > field.max) return invalid(field, "too-long", field.label + " is too long (" + field.max + " characters maximum).");
    if (field.options && !field.options.includes(value)) return invalid(field, "not-an-option", "Please choose an option for: " + field.label + ".");
    if (field.type === "email" && !isEmail(value)) return invalid(field, "bad-email", "Please enter a valid email address.");
    if (field.type === "contact" && !(value.includes("@") ? isEmail(value) : isPhone(value))) {
      return invalid(field, "bad-contact", "Please enter a valid email address or WhatsApp number.");
    }
    values[field.key] = value;
  }
  return { form, values };
}

/* Returns the recipient, or why sending is not allowed. */
function resolveRecipient(env, host) {
  const stage = env.VERCEL_ENV;
  if (stage === "production") {
    if (!Object.prototype.hasOwnProperty.call(PRODUCTION_HOSTS, host)) return { status: 403, reason: "unknown-host" };
    const to = env[PRODUCTION_HOSTS[host]];
    return to && isEmail(to) ? { to } : { status: 503, reason: "recipient-not-configured" };
  }
  if (stage === "preview" || stage === "development") {
    const to = env.ENQUIRY_TO_TEST;
    if (!to || !isEmail(to)) return { status: 503, reason: "recipient-not-configured" };
    const production = [env.ENQUIRY_TO_COM, env.ENQUIRY_TO_IN].map((a) => String(a || "").toLowerCase());
    const address = to.toLowerCase();
    if (production.includes(address) || PRODUCTION_MAIL_DOMAINS.includes(address.split("@")[1])) {
      return { status: 503, reason: "test-recipient-is-production" };
    }
    return { to, test: true };
  }
  return { status: 503, reason: "unknown-environment" };
}

function buildEmail({ form, values, host, to, from, test, submittedAt }) {
  const lines = form.fields.map((f) =>
    f.multiline ? f.label + ":\n" + (values[f.key] || "Not provided") + "\n" : f.label + ": " + (values[f.key] || "Not provided")
  );
  const email = {
    from,
    to: [to],
    subject: (test ? "[TEST] " : "") + "OD Socials " + form.label.toLowerCase() + " enquiry from " + host + ": " + values.name,
    text: [
      "New " + form.label.toLowerCase() + " form enquiry",
      "",
      ...lines,
      "",
      "Source domain: " + host,
      "Form: " + form.label,
      "Submitted: " + new Date(submittedAt).toISOString() + " (UTC)"
    ].join("\n")
  };
  const reply = values.email || values.contact;
  if (reply && isEmail(reply)) email.reply_to = reply;
  return email;
}

function createRateLimiter(now) {
  const hits = new Map();
  return function limited(key) {
    const cutoff = now() - RATE_LIMIT.windowMs;
    const recent = (hits.get(key) || []).filter((t) => t > cutoff);
    recent.push(now());
    hits.set(key, recent);
    if (hits.size > 5000) hits.delete(hits.keys().next().value);
    return recent.length > RATE_LIMIT.max;
  };
}

async function readBody(req) {
  if (req.body !== undefined) return req.body; /* Vercel parses JSON; the getter throws if invalid. */
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("too large"), { status: 413 });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function createHandler({ env, fetchImpl, now = Date.now, log = console.error }) {
  const limited = createRateLimiter(now);

  return async function handler(req, res) {
    const reply = (status, body) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(body));
    };
    let context = "";
    const fail = (status, error, reason, field) => {
      log("enquiry rejected: reason=" + reason + " status=" + status + context);
      return reply(status, field ? { ok: false, error, field } : { ok: false, error });
    };
    const unavailable = "Sorry, your message could not be sent. Please try again, or use the WhatsApp or email links on this page.";

    try {
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        return fail(405, "Method not allowed.", "method");
      }
      if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) return fail(415, unavailable, "content-type");
      if (Number(req.headers["content-length"] || 0) > MAX_BODY_BYTES) return fail(413, "Your message is too long. Please shorten it.", "too-large");

      /* Host is what the platform routed on. Forwarded-host and body values are ignored. */
      const host = normaliseHost(req.headers.host);
      let origin = "";
      try { origin = normaliseHost(new URL(req.headers.origin).hostname); } catch (e) {}
      if (host) context = " host=" + host;
      if (!host || origin !== host) return fail(403, unavailable, "origin-mismatch");

      const ip = req.headers["x-real-ip"] || (req.socket && req.socket.remoteAddress) || "unknown";
      if (limited(ip)) return fail(429, "Too many attempts. Please wait a few minutes and try again.", "rate-limit");

      let body;
      try {
        body = await readBody(req);
        if (Buffer.byteLength(JSON.stringify(body) || "") > MAX_BODY_BYTES) throw Object.assign(new Error("too large"), { status: 413 });
      } catch (e) {
        return e.status === 413 ? fail(413, "Your message is too long. Please shorten it.", "too-large") : fail(400, unavailable, "bad-json");
      }
      if (!body || typeof body !== "object") return fail(400, unavailable, "bad-body");
      if (Object.prototype.hasOwnProperty.call(FORMS, body.form)) context += " form=" + body.form;
      if (body.check) return fail(400, unavailable, "honeypot");

      const checked = validate(body.form, body.fields);
      if (checked.error) return fail(400, checked.error, checked.reason + (checked.field ? " field=" + checked.field : ""), checked.field);

      const target = resolveRecipient(env, host);
      if (!target.to) {
        return fail(target.status, unavailable, target.reason);
      }
      if (!env.RESEND_API_KEY || !env.ENQUIRY_FROM) {
        return fail(503, unavailable, "email-service-not-configured");
      }

      const claimed = Number(body.submittedAt);
      const submittedAt = Math.abs(now() - claimed) <= CLOCK_SKEW_MS ? claimed : now();
      const email = buildEmail({ ...checked, host, to: target.to, from: env.ENQUIRY_FROM, test: target.test, submittedAt });

      const headers = { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" };
      if (typeof body.id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(body.id)) {
        headers["Idempotency-Key"] = crypto.createHash("sha256").update(body.id + JSON.stringify(email)).digest("hex");
      }

      let response, result;
      try {
        response = await fetchImpl("https://api.resend.com/emails", {
          method: "POST",
          headers,
          body: JSON.stringify(email),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
        });
        result = await response.json().catch(() => null);
      } catch (e) {
        return fail(502, unavailable, "provider-network-" + (e && e.name));
      }
      if (!response.ok || !result || !result.id) {
        const type = String((result && result.name) || "unknown").replace(/[^a-z_]/gi, "").slice(0, 40);
        return fail(502, unavailable, "provider-" + response.status + "-" + type);
      }
      log("enquiry accepted by email service: id=" + String(result.id).replace(/[^\w-]/g, "") + context);
      return reply(200, { ok: true });
    } catch (e) {
      return fail(500, unavailable, "exception-" + (e && e.name));
    }
  };
}

module.exports = { createHandler, validate, resolveRecipient, buildEmail, normaliseHost, OPTIONS, MAX_BODY_BYTES };
