/* Sends the enquiry forms to /api/enquiry. Resolves to { ok, error }; never rejects. */
(function () {
  "use strict";
  var FAILED = "Sorry, your message could not be sent. Please try again, or use the WhatsApp or email links on this page.";
  var UNSURE = "We could not confirm your message was sent. Please check your connection and try again.";
  var last = {};
  var pending = {};

  function newId() {
    return window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  }

  function send(form, fields, website) {
    if (pending[form]) return pending[form];
    /* A retry of unchanged content keeps its id, so the same email is not sent twice. */
    var signature = JSON.stringify(fields);
    var previous = last[form];
    if (!previous || previous.signature !== signature || Date.now() - previous.at > 10 * 60 * 1000) {
      previous = last[form] = { signature: signature, id: newId(), at: Date.now() };
    }
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 20000);

    pending[form] = fetch("/api/enquiry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ form: form, fields: fields, website: website || "", id: previous.id, submittedAt: previous.at }),
      signal: controller.signal
    }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (data) {
        if (response.ok && data && data.ok === true) {
          delete last[form];
          return { ok: true };
        }
        return { ok: false, error: (data && data.error) || FAILED };
      });
    }).catch(function () {
      return { ok: false, error: UNSURE };
    }).then(function (result) {
      clearTimeout(timer);
      pending[form] = null;
      return result;
    });
    return pending[form];
  }

  window.ODForms = { send: send, failed: FAILED };
}());
